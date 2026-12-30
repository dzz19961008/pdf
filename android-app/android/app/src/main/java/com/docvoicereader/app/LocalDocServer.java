package com.docvoicereader.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 极轻量本地回环 HTTP Range 流式文件服务器（127.0.0.1 随机空闲端口）
 *
 * 彻底解决安卓打开大 PDF / Word / TXT / MD 闪退问题：
 * - 不再把整份文档一次性读进 Java 内存并转成 Base64 跨 Capacitor 桥传输（此前会造成 6~8 倍内存膨胀直接 OOM）
 * - 支持 HTTP 206 Partial Content（Range 随机定位）与 64KB 分块流式读取
 * - PDF.js 配合 disableAutoFetch=true 可按当前阅读页按需拉取 256KB 分片，几百 MB 的大 PDF 也能秒开且 Java 堆占用 < 1MB
 */
public class LocalDocServer {
    private static final int CHUNK_SIZE = 65536;

    private final Context appContext;
    private final Map<String, Uri> tokenToUri = new ConcurrentHashMap<>();
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private ServerSocket serverSocket;
    private volatile boolean running = false;
    private int port = 0;

    public LocalDocServer(Context context) {
        this.appContext = context.getApplicationContext();
    }

    public synchronized void ensureStarted() throws IOException {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            return;
        }
        serverSocket = new ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"));
        port = serverSocket.getLocalPort();
        running = true;

        Thread acceptThread = new Thread(() -> {
            while (running && serverSocket != null && !serverSocket.isClosed()) {
                try {
                    Socket client = serverSocket.accept();
                    executor.execute(() -> handleClient(client));
                } catch (IOException ignored) {
                    if (!running) break;
                }
            }
        }, "LocalDocServer-Accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public String registerUri(Uri uri) throws IOException {
        ensureStarted();
        // Keep map bounded so stale tokens never accumulate
        if (tokenToUri.size() > 64) {
            tokenToUri.clear();
        }
        String token = UUID.randomUUID().toString().replace("-", "");
        tokenToUri.put(token, uri);
        return "http://127.0.0.1:" + port + "/doc/" + token;
    }

    public long resolveLength(Uri uri) {
        if (uri == null) return -1L;
        if ("file".equals(uri.getScheme()) && uri.getPath() != null) {
            File f = new File(uri.getPath());
            return f.exists() ? f.length() : -1L;
        }
        ContentResolver cr = appContext.getContentResolver();
        try (ParcelFileDescriptor pfd = cr.openFileDescriptor(uri, "r")) {
            if (pfd != null) {
                long statSize = pfd.getStatSize();
                if (statSize >= 0) return statSize;
            }
        } catch (Exception ignored) {}

        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.SIZE);
                if (idx >= 0 && !c.isNull(idx)) {
                    return c.getLong(idx);
                }
            }
        } catch (Exception ignored) {}
        return -1L;
    }

    public synchronized void stop() {
        running = false;
        tokenToUri.clear();
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
            serverSocket = null;
        }
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(30000);
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII)
            );
            OutputStream out = s.getOutputStream();

            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.US);
            String path = parts[1];
            int qIdx = path.indexOf('?');
            if (qIdx >= 0) path = path.substring(0, qIdx);

            String rangeHeader = null;
            String headerLine;
            while ((headerLine = reader.readLine()) != null && !headerLine.isEmpty()) {
                int colon = headerLine.indexOf(':');
                if (colon > 0) {
                    String k = headerLine.substring(0, colon).trim().toLowerCase(Locale.US);
                    if ("range".equals(k)) {
                        rangeHeader = headerLine.substring(colon + 1).trim();
                    }
                }
            }

            if ("OPTIONS".equals(method)) {
                writeHeaders(out, "204 No Content", "application/octet-stream", 0, -1, -1, -1, true);
                return;
            }

            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeSimpleStatus(out, "405 Method Not Allowed");
                return;
            }

            if (!path.startsWith("/doc/")) {
                writeSimpleStatus(out, "404 Not Found");
                return;
            }

            String token = path.substring("/doc/".length());
            Uri uri = tokenToUri.get(token);
            if (uri == null) {
                writeSimpleStatus(out, "404 Not Found");
                return;
            }

            long totalLen = resolveLength(uri);
            boolean isHead = "HEAD".equals(method);

            if (rangeHeader != null && totalLen > 0 && rangeHeader.toLowerCase(Locale.US).startsWith("bytes=")) {
                long[] range = parseRange(rangeHeader, totalLen);
                if (range == null) {
                    String resp = "HTTP/1.1 416 Range Not Satisfiable\r\n"
                        + "Content-Range: bytes */" + totalLen + "\r\n"
                        + "Access-Control-Allow-Origin: *\r\n"
                        + "Connection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    return;
                }
                long start = range[0];
                long end = range[1];
                long length = end - start + 1;
                writeHeaders(out, "206 Partial Content", "application/octet-stream", length, start, end, totalLen, true);
                if (!isHead) {
                    streamSlice(uri, start, length, out);
                }
                return;
            }

            writeHeaders(out, "200 OK", "application/octet-stream", totalLen, -1, -1, totalLen, totalLen > 0);
            if (!isHead) {
                streamWhole(uri, out);
            }
        } catch (Exception ignored) {
            // Client aborted range request (normal during PDF page navigation)
        }
    }

    private long[] parseRange(String header, long totalLen) {
        try {
            String spec = header.substring(6).trim();
            int comma = spec.indexOf(',');
            if (comma >= 0) spec = spec.substring(0, comma).trim();
            int dash = spec.indexOf('-');
            if (dash < 0) return null;

            String startStr = spec.substring(0, dash).trim();
            String endStr = spec.substring(dash + 1).trim();
            long start;
            long end;
            if (startStr.isEmpty()) {
                long suffix = Long.parseLong(endStr);
                if (suffix <= 0) return null;
                start = Math.max(0, totalLen - suffix);
                end = totalLen - 1;
            } else {
                start = Long.parseLong(startStr);
                end = endStr.isEmpty() ? (totalLen - 1) : Math.min(totalLen - 1, Long.parseLong(endStr));
            }
            if (start < 0 || start >= totalLen || end < start) return null;
            return new long[]{start, end};
        } catch (Exception e) {
            return null;
        }
    }

    private void streamSlice(Uri uri, long start, long length, OutputStream out) throws IOException {
        if ("file".equals(uri.getScheme()) && uri.getPath() != null) {
            try (FileInputStream fis = new FileInputStream(new File(uri.getPath()))) {
                fis.getChannel().position(start);
                copyExact(fis, out, length);
            }
            return;
        }

        ContentResolver cr = appContext.getContentResolver();
        ParcelFileDescriptor pfd = null;
        try {
            pfd = cr.openFileDescriptor(uri, "r");
            if (pfd != null) {
                try (FileInputStream fis = new FileInputStream(pfd.getFileDescriptor())) {
                    fis.getChannel().position(start);
                    copyExact(fis, out, length);
                    return;
                } catch (IOException seekNotSupported) {
                    // Fallback to InputStream.skip below for non-seekable providers
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (pfd != null) {
                try { pfd.close(); } catch (Exception ignored) {}
            }
        }

        try (InputStream raw = cr.openInputStream(uri)) {
            if (raw == null) return;
            BufferedInputStream bis = new BufferedInputStream(raw, CHUNK_SIZE);
            long remainingSkip = start;
            while (remainingSkip > 0) {
                long skipped = bis.skip(remainingSkip);
                if (skipped <= 0) {
                    if (bis.read() == -1) return;
                    remainingSkip--;
                } else {
                    remainingSkip -= skipped;
                }
            }
            copyExact(bis, out, length);
        }
    }

    private void streamWhole(Uri uri, OutputStream out) throws IOException {
        InputStream raw = ("file".equals(uri.getScheme()) && uri.getPath() != null)
            ? new FileInputStream(new File(uri.getPath()))
            : appContext.getContentResolver().openInputStream(uri);
        if (raw == null) return;
        try (InputStream in = raw) {
            byte[] buf = new byte[CHUNK_SIZE];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            out.flush();
        }
    }

    private void copyExact(InputStream in, OutputStream out, long length) throws IOException {
        byte[] buf = new byte[CHUNK_SIZE];
        long remaining = length;
        while (remaining > 0) {
            int toRead = (int) Math.min(buf.length, remaining);
            int n = in.read(buf, 0, toRead);
            if (n <= 0) break;
            out.write(buf, 0, n);
            remaining -= n;
        }
        out.flush();
    }

    private void writeHeaders(
        OutputStream out,
        String status,
        String contentType,
        long contentLength,
        long rangeStart,
        long rangeEnd,
        long totalLen,
        boolean acceptRanges
    ) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(status).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        if (contentLength >= 0) {
            sb.append("Content-Length: ").append(contentLength).append("\r\n");
        }
        if (acceptRanges) {
            sb.append("Accept-Ranges: bytes\r\n");
        }
        if (rangeStart >= 0 && rangeEnd >= 0 && totalLen > 0) {
            sb.append("Content-Range: bytes ").append(rangeStart).append('-').append(rangeEnd)
                .append('/').append(totalLen).append("\r\n");
        }
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        sb.append("Access-Control-Allow-Headers: Range, Content-Type\r\n");
        sb.append("Access-Control-Expose-Headers: Accept-Ranges, Content-Length, Content-Range\r\n");
        sb.append("Cache-Control: no-store\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private void writeSimpleStatus(OutputStream out, String status) throws IOException {
        String resp = "HTTP/1.1 " + status + "\r\n"
            + "Content-Length: 0\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Connection: close\r\n\r\n";
        out.write(resp.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }
}
