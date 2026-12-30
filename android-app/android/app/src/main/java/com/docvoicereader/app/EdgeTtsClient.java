package com.docvoicereader.app;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * 原生 Android 微软 Edge 神经语音合成客户端（OkHttp WebSocket）
 * 支持最新 Sec-MS-GEC 签名与时钟偏移自动校正，可在后台服务中直接合成 96kbps MP3
 */
public class EdgeTtsClient {
    private static final String TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
    private static final String WSS_URL = "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1";
    private static final String VERSION_MS_GEC = "1-159.0.4402.55";
    private static final String USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0";
    private static final String OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

    private static volatile long clockSkewMs = 0L;
    private static final SecureRandom RANDOM = new SecureRandom();

    private final OkHttpClient client;

    public EdgeTtsClient() {
        this.client = new OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(12, TimeUnit.SECONDS)
            .build();
    }

    public byte[] synthesize(String text, String voice, double speed) throws Exception {
        try {
            return synthesizeOnce(text, voice, speed);
        } catch (ClockSkewRetryException retry) {
            return synthesizeOnce(text, voice, speed);
        }
    }

    private byte[] synthesizeOnce(String text, String voice, double speed) throws Exception {
        String cleanVoice = (voice == null || voice.trim().isEmpty()) ? "zh-CN-XiaoxiaoNeural" : voice.trim();
        double clampedSpeed = Math.max(0.5, Math.min(3.0, speed));
        int pct = (int) Math.round((clampedSpeed - 1.0) * 100.0);
        String rateStr = pct >= 0 ? ("+" + pct + "%") : (pct + "%");

        long nowMs = System.currentTimeMillis() + clockSkewMs;
        String secMsGec = generateSecMsGec(nowMs);
        String connectionId = UUID.randomUUID().toString().replace("-", "");
        String requestId = UUID.randomUUID().toString().replace("-", "");
        String url = WSS_URL
            + "?Ocp-Apim-Subscription-Key=" + TRUSTED_CLIENT_TOKEN
            + "&Sec-MS-GEC=" + secMsGec
            + "&Sec-MS-GEC-Version=" + VERSION_MS_GEC
            + "&ConnectionId=" + connectionId;

        Request req = new Request.Builder()
            .url(url)
            .header("Pragma", "no-cache")
            .header("Cache-Control", "no-cache")
            .header("Origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold")
            .header("User-Agent", USER_AGENT)
            .header("Accept-Language", "en-US,en;q=0.9")
            .header("Cookie", "MUID=" + randomHex32())
            .build();

        ByteArrayOutputStream audioOut = new ByteArrayOutputStream();
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<Exception> errorRef = new AtomicReference<>();

        String timestamp = formatRfcDate(nowMs);
        String configMsg =
            "X-Timestamp:" + timestamp + "\r\n" +
            "Content-Type:application/json; charset=utf-8\r\n" +
            "Path:speech.config\r\n\r\n" +
            "{\"context\":{\"synthesis\":{\"audio\":{\"metadataoptions\":{\"sentenceBoundaryEnabled\":false,\"wordBoundaryEnabled\":false},\"outputFormat\":\"" + OUTPUT_FORMAT + "\"}}}}";

        String ssml =
            "<speak version=\"1.0\" xmlns=\"http://www.w3.org/2001/10/synthesis\" xml:lang=\"zh-CN\">" +
            "<voice name=\"" + escapeXml(cleanVoice) + "\">" +
            "<prosody pitch=\"+0Hz\" rate=\"" + rateStr + "\" volume=\"+0%\">" +
            escapeXml(text) +
            "</prosody></voice></speak>";

        String ssmlMsg =
            "X-RequestId:" + requestId + "\r\n" +
            "Content-Type:application/ssml+xml\r\n" +
            "X-Timestamp:" + timestamp + "\r\n" +
            "Path:ssml\r\n\r\n" + ssml;

        WebSocket ws = client.newWebSocket(req, new WebSocketListener() {
            @Override
            public void onOpen(WebSocket webSocket, Response response) {
                webSocket.send(configMsg);
                webSocket.send(ssmlMsg);
            }

            @Override
            public void onMessage(WebSocket webSocket, String textMsg) {
                if (textMsg != null && textMsg.contains("Path:turn.end")) {
                    webSocket.close(1000, "done");
                    latch.countDown();
                }
            }

            @Override
            public void onMessage(WebSocket webSocket, ByteString bytes) {
                byte[] raw = bytes.toByteArray();
                if (raw.length < 2) return;
                int headerLen = ((raw[0] & 0xFF) << 8) | (raw[1] & 0xFF);
                int bodyStart = 2 + headerLen;
                if (bodyStart >= raw.length) return;
                String header = new String(raw, 2, Math.min(headerLen, raw.length - 2), StandardCharsets.UTF_8);
                if (header.contains("Path:audio")) {
                    synchronized (audioOut) {
                        audioOut.write(raw, bodyStart, raw.length - bodyStart);
                    }
                }
            }

            @Override
            public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                if (response != null && response.code() == 403) {
                    String dateHeader = response.header("Date");
                    if (dateHeader != null && adjustClockFromServerDate(dateHeader)) {
                        errorRef.set(new ClockSkewRetryException());
                        latch.countDown();
                        return;
                    }
                }
                errorRef.set(new Exception("Edge TTS 连接失败: " + (t != null ? t.getMessage() : "unknown")));
                latch.countDown();
            }

            @Override
            public void onClosed(WebSocket webSocket, int code, String reason) {
                latch.countDown();
            }
        });

        boolean completed = latch.await(22, TimeUnit.SECONDS);
        if (!completed) {
            ws.cancel();
            throw new Exception("Edge TTS 合成超时");
        }
        if (errorRef.get() != null) {
            throw errorRef.get();
        }
        return audioOut.toByteArray();
    }

    private static boolean adjustClockFromServerDate(String dateHeader) {
        try {
            SimpleDateFormat fmt = new SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US);
            fmt.setTimeZone(TimeZone.getTimeZone("GMT"));
            Date serverDate = fmt.parse(dateHeader);
            if (serverDate == null) return false;
            long delta = serverDate.getTime() - (System.currentTimeMillis() + clockSkewMs);
            if (Math.abs(delta) >= 2000) {
                clockSkewMs += delta;
                return true;
            }
        } catch (Exception ignored) {}
        return false;
    }

    private static String generateSecMsGec(long nowMs) throws Exception {
        long ticks = (nowMs / 1000L) + 11644473600L;
        long rounded = ticks - (ticks % 300L);
        long winTicks = rounded * 10_000_000L;
        String input = winTicks + TRUSTED_CLIENT_TOKEN;
        MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
        byte[] digest = sha256.digest(input.getBytes(StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format(Locale.US, "%02X", b & 0xFF));
        }
        return sb.toString();
    }

    private static String randomHex32() {
        byte[] bytes = new byte[16];
        RANDOM.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(32);
        for (byte b : bytes) sb.append(String.format(Locale.US, "%02X", b & 0xFF));
        return sb.toString();
    }

    private static String formatRfcDate(long ms) {
        SimpleDateFormat fmt = new SimpleDateFormat("EEE MMM dd yyyy HH:mm:ss 'GMT+0000 (Coordinated Universal Time)'", Locale.US);
        fmt.setTimeZone(TimeZone.getTimeZone("UTC"));
        return fmt.format(new Date(ms));
    }

    private static String escapeXml(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&apos;");
    }

    private static class ClockSkewRetryException extends Exception {}
}
