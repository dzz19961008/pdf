package com.docvoicereader.app;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import androidx.documentfile.provider.DocumentFile;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 极轻量本地回环 HTTP Range + HTML 目录沙箱资源服务器（127.0.0.1 随机空闲端口）
 *
 * 1. 大 PDF 按需分片流式加载（HTTP 206 Partial Content，Java 堆 < 1MB，彻底杜绝 OOM）
 * 2. HTML 交互看板/流程图完整支持：
 *    - 自动返回准确的 Web MIME 类型（text/html、application/javascript、text/css、image/svg+xml 等）
 *    - 自动剔除破坏相对路径的残留 <base href="file:///..."> 标签
 *    - 若文档来自「导入文件夹」（带 SAF treeUri）或本地目录，自动解析 ./子图谱.html、./图片.png、../兄弟资源
 */
public class LocalDocServer {
    private static final int CHUNK_SIZE = 65536;

    public static class DocEntry {
        public final Uri uri;
        public final String fileName;
        public final Uri treeUri;
        public final String relDir;

        public DocEntry(Uri uri, String fileName, Uri treeUri, String relDir) {
            this.uri = uri;
            this.fileName = fileName != null ? fileName : "document";
            this.treeUri = treeUri;
            this.relDir = relDir != null ? relDir : "";
        }
    }

    private final Context appContext;
    private final Map<String, DocEntry> tokenToEntry = new ConcurrentHashMap<>();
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
        return registerDocument(uri, "document", null, "");
    }

    public String registerDocument(Uri uri, String fileName, Uri treeUri, String relDir) throws IOException {
        ensureStarted();
        if (tokenToEntry.size() > 64) {
            tokenToEntry.clear();
        }
        String token = UUID.randomUUID().toString().replace("-", "");
        tokenToEntry.put(token, new DocEntry(uri, fileName, treeUri, relDir));
        String lower = (fileName != null ? fileName : "").toLowerCase(Locale.US);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) {
            return "http://127.0.0.1:" + port + "/doc/" + token + "/__dir__/" + Uri.encode(fileName);
        }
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
        tokenToEntry.clear();
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
            serverSocket = null;
        }
    }

    private static String guessMimeType(String name) {
        if (name == null) return "application/octet-stream";
        String l = name.toLowerCase(Locale.US);
        if (l.endsWith(".html") || l.endsWith(".htm")) return "text/html; charset=utf-8";
        if (l.endsWith(".css")) return "text/css; charset=utf-8";
        if (l.endsWith(".js") || l.endsWith(".mjs") || l.endsWith(".cjs")) return "application/javascript; charset=utf-8";
        if (l.endsWith(".json") || l.endsWith(".map")) return "application/json; charset=utf-8";
        if (l.endsWith(".svg")) return "image/svg+xml";
        if (l.endsWith(".png")) return "image/png";
        if (l.endsWith(".jpg") || l.endsWith(".jpeg")) return "image/jpeg";
        if (l.endsWith(".gif")) return "image/gif";
        if (l.endsWith(".webp")) return "image/webp";
        if (l.endsWith(".ico")) return "image/x-icon";
        if (l.endsWith(".woff2")) return "font/woff2";
        if (l.endsWith(".woff")) return "font/woff";
        if (l.endsWith(".ttf")) return "font/ttf";
        if (l.endsWith(".wasm")) return "application/wasm";
        if (l.endsWith(".pdf")) return "application/pdf";
        if (l.endsWith(".txt") || l.endsWith(".md")) return "text/plain; charset=utf-8";
        return "application/octet-stream";
    }

    private Uri resolveTargetUri(DocEntry entry, String subPath) {
        if (subPath == null || subPath.isEmpty()) return entry.uri;
        if (subPath.equals("__dir__/" + entry.fileName) || subPath.equals("__dir__")) {
            return entry.uri;
        }

        // Combine entry.relDir with requested subPath and normalize ".."
        String baseRel = subPath.startsWith("__dir__/")
            ? (entry.relDir.isEmpty() ? subPath.substring("__dir__/".length()) : entry.relDir + "/" + subPath.substring("__dir__/".length()))
            : subPath;

        String[] rawSegs = baseRel.split("/");
        List<String> cleanSegs = new ArrayList<>();
        for (String seg : rawSegs) {
            if (seg == null || seg.isEmpty() || ".".equals(seg)) continue;
            if ("..".equals(seg)) {
                if (cleanSegs.isEmpty()) return null; // Prevent escaping authorized folder
                cleanSegs.remove(cleanSegs.size() - 1);
            } else {
                cleanSegs.add(seg);
            }
        }
        if (cleanSegs.isEmpty()) return null;

        // 1. If imported via SAF folder (treeUri present), walk DocumentFile tree
        if (entry.treeUri != null) {
            try {
                DocumentFile cur = DocumentFile.fromTreeUri(appContext, entry.treeUri);
                for (String seg : cleanSegs) {
                    if (cur == null) return null;
                    cur = cur.findFile(seg);
                }
                if (cur != null && cur.isFile()) return cur.getUri();
            } catch (Exception ignored) {}
        }

        // 2. If file:// URI inside app-private imported_docs directory, allow within same directory
        if ("file".equals(entry.uri.getScheme()) && entry.uri.getPath() != null && subPath.startsWith("__dir__/")) {
            try {
                File baseDir = new File(entry.uri.getPath()).getParentFile();
                if (baseDir != null) {
                    File target = new File(baseDir, subPath.substring("__dir__/".length())).getCanonicalFile();
                    String baseCanon = baseDir.getCanonicalPath();
                    if (target.getPath().startsWith(baseCanon + File.separator) && target.isFile()) {
                        return Uri.fromFile(target);
                    }
                }
            } catch (Exception ignored) {}
        }
        return null;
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
            String reqPath = parts[1];
            int qIdx = reqPath.indexOf('?');
            if (qIdx >= 0) reqPath = reqPath.substring(0, qIdx);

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

            if (!reqPath.startsWith("/doc/")) {
                writeSimpleStatus(out, "404 Not Found");
                return;
            }

            String rest = reqPath.substring("/doc/".length());
            int slashIdx = rest.indexOf('/');
            String token = slashIdx >= 0 ? rest.substring(0, slashIdx) : rest;
            String subRaw = slashIdx >= 0 ? URLDecoder.decode(rest.substring(slashIdx + 1), "UTF-8") : "";

            DocEntry entry = tokenToEntry.get(token);
            if (entry == null) {
                writeSimpleStatus(out, "404 Not Found");
                return;
            }

            Uri targetUri = resolveTargetUri(entry, subRaw);
            if (targetUri == null) {
                writeSimpleStatus(out, "404 Not Found");
                return;
            }

            String effectiveName = subRaw.isEmpty() ? entry.fileName : subRaw;
            String mimeType = guessMimeType(effectiveName);
            boolean isHtml = mimeType.startsWith("text/html");
            boolean isHead = "HEAD".equals(method);

            // For HTML files (typically <= a few MB), sanitize stale <base href="file:///..."> tags on the fly
            long rawLen = resolveLength(targetUri);
            if (isHtml && rawLen > 0 && rawLen <= 12 * 1024 * 1024 && rangeHeader == null) {
                byte[] htmlBytes = readAllBytes(targetUri);
                String htmlText = new String(htmlBytes, StandardCharsets.UTF_8)
                    .replaceAll("(?i)<base\\b[^>]*\\bhref\\s*=\\s*[\"']file:///[^\"']*[\"'][^>]*>", "");
                byte[] cleanBytes = htmlText.getBytes(StandardCharsets.UTF_8);
                writeHeaders(out, "200 OK", mimeType, cleanBytes.length, -1, -1, cleanBytes.length, false);
                if (!isHead) {
                    out.write(cleanBytes);
                    out.flush();
                }
                return;
            }

            long totalLen = rawLen;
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
                writeHeaders(out, "206 Partial Content", mimeType, length, start, end, totalLen, true);
                if (!isHead) {
                    streamSlice(targetUri, start, length, out);
                }
                return;
            }

            writeHeaders(out, "200 OK", mimeType, totalLen, -1, -1, totalLen, totalLen > 0);
            if (!isHead) {
                streamWhole(targetUri, out);
            }
        } catch (Exception ignored) {
        }
    }

    private byte[] readAllBytes(Uri uri) throws IOException {
        InputStream raw = ("file".equals(uri.getScheme()) && uri.getPath() != null)
            ? new FileInputStream(new File(uri.getPath()))
            : appContext.getContentResolver().openInputStream(uri);
        if (raw == null) return new byte[0];
        try (InputStream in = raw; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[CHUNK_SIZE];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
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
                } catch (IOException ignored) {}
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
