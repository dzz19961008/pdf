package com.docvoicereader.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import android.speech.tts.Voice;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;
import androidx.documentfile.provider.DocumentFile;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Capacitor 原生桥接插件：
 * 1. SAF 持久化选取手机/平板文档（含 Markdown .md、PDF、Word .docx、TXT）与递归扫描文件夹
 * 2. 接收微信/QQ/文件管理器「用其他应用打开」的外部文档并自动拷贝至私有目录确保持久续听
 * 3. 调度 ReaderForegroundService 实现真正息屏/切后台持续朗读
 * 4. 跨设备进度 JSON 导出与导入
 */
@CapacitorPlugin(name = "BackgroundReader")
public class BackgroundReaderPlugin extends Plugin {
    private static volatile JSObject pendingExternalDoc = null;
    private static volatile BackgroundReaderPlugin activePlugin = null;

    private TextToSpeech voiceProbeTts;
    private String pendingBackupContent = "";
    private LocalDocServer localDocServer;

    public static void handleExternalIntent(Activity activity, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(action)) {
            uri = intent.getData();
        } else if (Intent.ACTION_SEND.equals(action)) {
            uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        }
        if (uri == null) return;

        final Uri finalUri = uri;
        final android.content.Context appCtx = activity.getApplicationContext();
        // Copy incoming large files off the main UI thread to avoid ANR
        new Thread(() -> {
            try {
                FileMeta meta = queryUriMeta(appCtx.getContentResolver(), finalUri);
                if (!isSupportedDocName(meta.name)) return;

                File dir = new File(appCtx.getFilesDir(), "imported_docs");
                if (!dir.exists()) dir.mkdirs();
                String safeName = meta.name.replaceAll("[\\\\/:*?\"<>|]", "_");
                File dest = new File(dir, System.currentTimeMillis() + "_" + safeName);

                try (InputStream in = appCtx.getContentResolver().openInputStream(finalUri);
                     FileOutputStream out = new FileOutputStream(dest)) {
                    if (in == null) return;
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                }

                JSObject payload = new JSObject();
                payload.put("uri", Uri.fromFile(dest).toString());
                payload.put("fileName", meta.name);
                payload.put("fileSize", dest.length());
                payload.put("mtimeMs", System.currentTimeMillis());

                pendingExternalDoc = payload;
                BackgroundReaderPlugin plugin = activePlugin;
                if (plugin != null) {
                    plugin.notifyListeners("externalDocument", payload);
                }
            } catch (Exception ignored) {}
        }, "ExternalDocCopy").start();
    }

    @Override
    public void load() {
        super.load();
        activePlugin = this;

        ReaderForegroundService.setCallback(new ReaderForegroundService.Callback() {
            @Override
            public void onStateChanged(int sentenceId, boolean isPlaying, boolean isPaused, boolean isLoading) {
                JSObject data = new JSObject();
                data.put("sentenceId", sentenceId);
                data.put("isPlaying", isPlaying);
                data.put("isPaused", isPaused);
                data.put("isLoading", isLoading);
                notifyListeners("stateChanged", data);
            }

            @Override
            public void onPageCompleted(int pageNum) {
                JSObject data = new JSObject();
                data.put("pageNum", pageNum);
                notifyListeners("pageCompleted", data);
            }

            @Override
            public void onError(String message, boolean fallbackToOffline) {
                JSObject data = new JSObject();
                data.put("message", message);
                data.put("fallbackToOffline", fallbackToOffline);
                notifyListeners("error", data);
            }

            @Override
            public void onSubtitleClosed() {
                JSObject data = new JSObject();
                data.put("enabled", false);
                notifyListeners("subtitleChanged", data);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        activePlugin = null;
        if (localDocServer != null) {
            localDocServer.stop();
            localDocServer = null;
        }
        if (voiceProbeTts != null) {
            try { voiceProbeTts.shutdown(); } catch (Exception ignored) {}
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void consumePendingExternalFile(PluginCall call) {
        JSObject ret = new JSObject();
        if (pendingExternalDoc != null) {
            ret.put("hasFile", true);
            ret.put("file", pendingExternalDoc);
            pendingExternalDoc = null;
        } else {
            ret.put("hasFile", false);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void pickDocument(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        // Use */* so Android file managers never grey out .md / .markdown files!
        intent.setType("*/*");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "onPickDocumentResult");
    }

    @ActivityCallback
    private void onPickDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        Uri uri = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) {}

        FileMeta meta = queryUriMeta(getContext().getContentResolver(), uri);
        ret.put("cancelled", false);
        ret.put("uri", uri.toString());
        ret.put("fileName", meta.name);
        ret.put("fileSize", meta.size);
        ret.put("mtimeMs", System.currentTimeMillis());
        call.resolve(ret);
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "onPickFolderResult");
    }

    @ActivityCallback
    private void onPickFolderResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }

        Uri treeUri = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (Exception ignored) {}

        new Thread(() -> {
            try {
                DocumentFile root = DocumentFile.fromTreeUri(getContext(), treeUri);
                String rootName = (root != null && root.getName() != null) ? root.getName() : "导入文件夹";
                JSArray filesArr = new JSArray();
                Map<String, Integer> groupCounts = new LinkedHashMap<>();

                if (root != null) {
                    walkDocTree(root, rootName, 0, filesArr, groupCounts);
                }

                JSArray groupsArr = new JSArray();
                for (Map.Entry<String, Integer> entry : groupCounts.entrySet()) {
                    JSObject g = new JSObject();
                    g.put("name", entry.getKey());
                    g.put("count", entry.getValue());
                    groupsArr.put(g);
                }

                ret.put("cancelled", false);
                ret.put("folderName", rootName);
                ret.put("treeUri", treeUri.toString());
                ret.put("files", filesArr);
                ret.put("groups", groupsArr);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("扫描文件夹失败: " + e.getMessage());
            }
        }).start();
    }

    private void walkDocTree(DocumentFile dir, String groupName, int depth, JSArray outFiles, Map<String, Integer> groups) {
        if (depth > 6 || outFiles.length() >= 800) return;
        DocumentFile[] children = dir.listFiles();
        if (children == null) return;
        for (DocumentFile child : children) {
            if (outFiles.length() >= 800) break;
            String name = child.getName();
            if (name == null || name.startsWith(".")) continue;
            if (child.isDirectory()) {
                walkDocTree(child, name, depth + 1, outFiles, groups);
            } else if (child.isFile() && isSupportedDocName(name)) {
                JSObject f = new JSObject();
                f.put("uri", child.getUri().toString());
                f.put("fileName", name);
                f.put("fileSize", child.length());
                f.put("mtimeMs", child.lastModified());
                f.put("folderGroupName", groupName);
                outFiles.put(f);
                groups.put(groupName, (groups.containsKey(groupName) ? groups.get(groupName) : 0) + 1);
            }
        }
    }

    @PluginMethod
    public void prepareDocumentUrl(PluginCall call) {
        String uriStr = call.getString("uri", "");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("缺少 uri 参数");
            return;
        }
        new Thread(() -> {
            try {
                Uri uri = Uri.parse(uriStr);
                // Verify URI is readable before issuing a streaming URL
                if ("file".equals(uri.getScheme())) {
                    File f = new File(uri.getPath() != null ? uri.getPath() : "");
                    if (!f.exists() || !f.canRead()) {
                        call.reject("文件不存在或无读取权限");
                        return;
                    }
                } else {
                    try (InputStream testIn = getContext().getContentResolver().openInputStream(uri)) {
                        if (testIn == null) {
                            call.reject("无法打开文件流");
                            return;
                        }
                    }
                }

                if (localDocServer == null) {
                    localDocServer = new LocalDocServer(getContext());
                }
                String url = localDocServer.registerUri(uri);
                long size = localDocServer.resolveLength(uri);

                JSObject ret = new JSObject();
                ret.put("url", url);
                ret.put("size", Math.max(0L, size));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("准备文档流式地址失败: " + e.getMessage());
            }
        }, "PrepareDocUrl").start();
    }

    @PluginMethod
    public void readUriAsBase64(PluginCall call) {
        String uriStr = call.getString("uri", "");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("缺少 uri 参数");
            return;
        }
        new Thread(() -> {
            try {
                Uri uri = Uri.parse(uriStr);
                InputStream in = "file".equals(uri.getScheme())
                    ? new FileInputStream(new File(uri.getPath()))
                    : getContext().getContentResolver().openInputStream(uri);
                if (in == null) {
                    call.reject("无法打开文件流");
                    return;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[32768];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                in.close();
                JSObject ret = new JSObject();
                ret.put("base64", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("读取文件失败: " + e.getMessage());
            }
        }).start();
    }

    @PluginMethod
    public void exportBackupJson(PluginCall call) {
        pendingBackupContent = call.getString("content", "{}");
        String fileName = call.getString("fileName", "文档朗读进度备份.json");
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, fileName);
        startActivityForResult(call, intent, "onExportBackupResult");
    }

    @ActivityCallback
    private void onExportBackupResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        try (OutputStream out = getContext().getContentResolver().openOutputStream(result.getData().getData())) {
            if (out != null) {
                out.write(pendingBackupContent.getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
            ret.put("cancelled", false);
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("导出备份失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void importBackupJson(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        startActivityForResult(call, intent, "onImportBackupResult");
    }

    @ActivityCallback
    private void onImportBackupResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            ret.put("cancelled", true);
            call.resolve(ret);
            return;
        }
        try (InputStream in = getContext().getContentResolver().openInputStream(result.getData().getData())) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while (in != null && (n = in.read(buf)) > 0) bos.write(buf, 0, n);
            ret.put("cancelled", false);
            ret.put("content", new String(bos.toByteArray(), StandardCharsets.UTF_8));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("导入备份失败: " + e.getMessage());
        }
    }

    @PluginMethod
    public void getOfflineVoices(PluginCall call) {
        voiceProbeTts = new TextToSpeech(getContext(), status -> {
            JSArray arr = new JSArray();
            JSObject def = new JSObject();
            def.put("shortName", "");
            def.put("label", "系统默认中文离线语音");
            arr.put(def);

            if (status == TextToSpeech.SUCCESS && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                try {
                    int idx = 1;
                    for (Voice v : voiceProbeTts.getVoices()) {
                        if (v.isNetworkConnectionRequired()) continue;
                        Locale loc = v.getLocale();
                        if (loc == null) continue;
                        String lang = loc.getLanguage().toLowerCase(Locale.US);
                        if (!lang.equals("zh") && !lang.equals("en")) continue;
                        JSObject obj = new JSObject();
                        obj.put("shortName", v.getName());
                        String langLabel = lang.equals("zh") ? "中文离线" : "英语离线";
                        obj.put("label", langLabel + "音色 " + (idx++) + " (" + loc.toLanguageTag() + ")");
                        arr.put(obj);
                        if (arr.length() >= 12) break;
                    }
                } catch (Exception ignored) {}
            }
            JSObject ret = new JSObject();
            ret.put("voices", arr);
            call.resolve(ret);
            try { voiceProbeTts.shutdown(); } catch (Exception ignored) {}
            voiceProbeTts = null;
        });
    }

    @PluginMethod
    public void startReading(PluginCall call) {
        String title = call.getString("title", "文档语音朗读");
        int pageNum = call.getInt("pageNum", 1);
        int totalPages = call.getInt("totalPages", 1);
        String engine = call.getString("engine", "edge");
        String voice = call.getString("voice", "zh-CN-XiaoxiaoNeural");
        double speed = call.getDouble("speed", 1.0);
        int startIndex = call.getInt("startIndex", 0);
        JSArray itemsArr = call.getArray("items");

        List<ReaderForegroundService.QueueItem> list = new ArrayList<>();
        if (itemsArr != null) {
            for (int i = 0; i < itemsArr.length(); i++) {
                try {
                    JSONObject o = itemsArr.getJSONObject(i);
                    list.add(new ReaderForegroundService.QueueItem(o.getInt("id"), o.getString("text")));
                } catch (Exception ignored) {}
            }
        }

        Intent svcIntent = new Intent(getContext(), ReaderForegroundService.class);
        ContextCompat.startForegroundService(getContext(), svcIntent);

        // Wait briefly for service instance if starting cold
        getActivity().runOnUiThread(() -> waitAndDispatchStart(title, pageNum, totalPages, engine, voice, speed, startIndex, list, 0));
        call.resolve();
    }

    private void waitAndDispatchStart(
        String title, int pageNum, int totalPages, String engine, String voice,
        double speed, int startIndex, List<ReaderForegroundService.QueueItem> list, int attempt
    ) {
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) {
            svc.startQueue(title, pageNum, totalPages, engine, voice, speed, startIndex, list);
        } else if (attempt < 25) {
            getBridge().getActivity().getWindow().getDecorView().postDelayed(
                () -> waitAndDispatchStart(title, pageNum, totalPages, engine, voice, speed, startIndex, list, attempt + 1),
                40
            );
        }
    }

    @PluginMethod
    public void pauseReading(PluginCall call) {
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) svc.pause();
        call.resolve();
    }

    @PluginMethod
    public void resumeReading(PluginCall call) {
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) svc.resume();
        call.resolve();
    }

    @PluginMethod
    public void stopReading(PluginCall call) {
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) svc.stop();
        call.resolve();
    }

    @PluginMethod
    public void setSpeed(PluginCall call) {
        double speed = call.getDouble("speed", 1.0);
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) svc.updateSpeed(speed);
        call.resolve();
    }

    @PluginMethod
    public void setFloatingSubtitle(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        String fallbackText = call.getString("currentText", "");

        if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(getContext())) {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + getContext().getPackageName())
            );
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("granted", false);
            ret.put("needsPermission", true);
            ret.put("enabled", false);
            call.resolve(ret);
            return;
        }

        if (enabled && ReaderForegroundService.getInstance() == null) {
            Intent svcIntent = new Intent(getContext(), ReaderForegroundService.class);
            getContext().startService(svcIntent);
        }

        getActivity().runOnUiThread(() -> applyFloatingSubtitle(enabled, fallbackText, 0));
        JSObject ret = new JSObject();
        ret.put("granted", true);
        ret.put("needsPermission", false);
        ret.put("enabled", enabled);
        call.resolve(ret);
    }

    private void applyFloatingSubtitle(boolean enabled, String fallbackText, int attempt) {
        ReaderForegroundService svc = ReaderForegroundService.getInstance();
        if (svc != null) {
            svc.setFloatingSubtitleEnabled(enabled, fallbackText);
        } else if (enabled && attempt < 20) {
            getBridge().getActivity().getWindow().getDecorView().postDelayed(
                () -> applyFloatingSubtitle(enabled, fallbackText, attempt + 1),
                40
            );
        }
    }

    private static boolean isSupportedDocName(String name) {
        if (name == null) return false;
        String lower = name.toLowerCase(Locale.US);
        return lower.endsWith(".pdf") || lower.endsWith(".docx") ||
            lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".txt");
    }

    private static class FileMeta {
        String name = "document.pdf";
        long size = 0;
    }

    private static FileMeta queryUriMeta(ContentResolver cr, Uri uri) {
        FileMeta meta = new FileMeta();
        try (Cursor c = cr.query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int sizeIdx = c.getColumnIndex(OpenableColumns.SIZE);
                if (nameIdx >= 0 && c.getString(nameIdx) != null) meta.name = c.getString(nameIdx);
                if (sizeIdx >= 0 && !c.isNull(sizeIdx)) meta.size = c.getLong(sizeIdx);
            }
        } catch (Exception ignored) {}
        return meta;
    }
}
