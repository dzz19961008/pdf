package com.docvoicereader.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.media.app.NotificationCompat.MediaStyle;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Android 原生前台媒体朗读服务（真·后台 & 息屏持续朗读核心）
 * - 支持 Edge 在线神经语音（原生 OkHttp + MediaPlayer + 预加载下句 + 0.5x~5.0x 保音高倍速）
 * - 支持 Android 系统原生离线 TTS（华为/小米/三星/讯飞/MultiTTS）
 * - 集成 MediaSessionCompat 锁屏/通知栏播放器控制、蓝牙耳机线控、来电 AudioFocus 自动暂停恢复与 WakeLock
 */
public class ReaderForegroundService extends Service {
    public static final String CHANNEL_ID = "doc_voice_reader_playback";
    public static final int NOTIFICATION_ID = 1001;

    public static final String ACTION_PLAY_PAUSE = "com.docvoicereader.action.PLAY_PAUSE";
    public static final String ACTION_PREV = "com.docvoicereader.action.PREV";
    public static final String ACTION_NEXT = "com.docvoicereader.action.NEXT";
    public static final String ACTION_STOP = "com.docvoicereader.action.STOP";

    public static class QueueItem {
        public final int id;
        public final String text;
        public final String displayText;
        public QueueItem(int id, String text, String displayText) {
            this.id = id;
            this.text = text;
            this.displayText = (displayText != null && !displayText.isEmpty()) ? displayText : text;
        }
    }

    public interface Callback {
        void onStateChanged(int sentenceId, boolean isPlaying, boolean isPaused, boolean isLoading);
        void onPageCompleted(int pageNum);
        void onError(String message, boolean fallbackToOffline);
        void onSubtitleClosed();
    }

    private static volatile ReaderForegroundService instance;
    private static volatile Callback callback;

    public static void setCallback(Callback cb) {
        callback = cb;
    }

    public static ReaderForegroundService getInstance() {
        return instance;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService bgExecutor = Executors.newFixedThreadPool(4);
    private final EdgeTtsClient edgeClient = new EdgeTtsClient();
    private final AtomicInteger playToken = new AtomicInteger(0);
    private final Map<String, File> audioFileCache = new ConcurrentHashMap<>();
    private final Map<String, CompletableFuture<File>> inFlightSyntheses = new ConcurrentHashMap<>();

    private MediaSessionCompat mediaSession;
    private AudioManager audioManager;
    private AudioFocusRequest audioFocusRequest;
    private PowerManager.WakeLock wakeLock;
    private MediaPlayer mediaPlayer;
    private TextToSpeech systemTts;
    private volatile boolean systemTtsReady = false;
    private FloatingSubtitleOverlay floatingOverlay;
    private boolean floatingSubtitleEnabled = false;

    // Active playback state
    private String bookTitle = "文档语音朗读";
    private int currentPageNum = 1;
    private int totalPages = 1;
    private String engine = "edge"; // "edge" | "offline"
    private String voiceName = "zh-CN-XiaoxiaoNeural";
    private double targetSpeed = 1.0;
    private double currentSynthSpeed = 1.0;
    private List<QueueItem> queue = new ArrayList<>();
    private int queueIndex = -1;
    private volatile boolean isPlaying = false;
    private volatile boolean isPaused = false;
    private volatile boolean isLoading = false;
    private boolean pausedByAudioFocus = false;

    // Background Single-Sentence / A-B Range Loop config
    private String loopMode = "off"; // "off" | "single" | "ab"
    private int loopStartId = -1;
    private int loopEndId = -1;
    private int loopTargetCount = 0; // 0 = infinite
    private int loopDoneCount = 0;

    private final AudioManager.OnAudioFocusChangeListener focusListener = focusChange -> {
        if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
            focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
            if (isPlaying && !isPaused) {
                pausedByAudioFocus = true;
                pauseInternal();
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS) {
            if (isPlaying && !isPaused) {
                pausedByAudioFocus = false;
                pauseInternal();
            }
        } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
            if (pausedByAudioFocus && isPaused) {
                pausedByAudioFocus = false;
                resumeInternal();
            }
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createNotificationChannel();
        initMediaSession();
        initWakeLock();
        initSystemTts();
        floatingOverlay = new FloatingSubtitleOverlay(this, new FloatingSubtitleOverlay.ControlsListener() {
            @Override
            public void onPrev() { mainHandler.post(() -> stepSentence(-1)); }
            @Override
            public void onPlayPause() {
                mainHandler.post(() -> {
                    if (isPlaying && !isPaused) pauseInternal();
                    else if (isPaused) resumeInternal();
                    else if (!queue.isEmpty()) playQueueIndex(Math.max(0, queueIndex));
                });
            }
            @Override
            public void onNext() { mainHandler.post(() -> stepSentence(1)); }
            @Override
            public void onClosedByUser() {
                floatingSubtitleEnabled = false;
                if (callback != null) callback.onSubtitleClosed();
            }
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) {
            switch (intent.getAction()) {
                case ACTION_PLAY_PAUSE:
                    if (isPlaying && !isPaused) pauseInternal();
                    else if (isPaused) resumeInternal();
                    else if (!queue.isEmpty()) playQueueIndex(Math.max(0, queueIndex));
                    break;
                case ACTION_PREV:
                    stepSentence(-1);
                    break;
                case ACTION_NEXT:
                    stepSentence(1);
                    break;
                case ACTION_STOP:
                    stopInternal();
                    stopForeground(STOP_FOREGROUND_REMOVE);
                    stopSelf();
                    break;
            }
        }
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (floatingOverlay != null) floatingOverlay.hide();
        stopInternal();
        if (systemTts != null) {
            try { systemTts.shutdown(); } catch (Exception ignored) {}
        }
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
        }
        releaseWakeLock();
        bgExecutor.shutdownNow();
        instance = null;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "文档语音朗读播放",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("后台持续朗读与锁屏媒体控制");
            ch.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private void initMediaSession() {
        mediaSession = new MediaSessionCompat(this, "DocVoiceReaderSession");
        mediaSession.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() { resumeInternal(); }
            @Override
            public void onPause() { pauseInternal(); }
            @Override
            public void onSkipToNext() { stepSentence(1); }
            @Override
            public void onSkipToPrevious() { stepSentence(-1); }
            @Override
            public void onStop() { stopInternal(); }
        });
        mediaSession.setActive(true);
    }

    private void initWakeLock() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DocVoiceReader::PlaybackWakeLock");
            wakeLock.setReferenceCounted(false);
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(4 * 60 * 60 * 1000L);
            }
        } catch (Exception ignored) {}
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {}
    }

    private void initSystemTts() {
        systemTts = new TextToSpeech(this, status -> {
            if (status == TextToSpeech.SUCCESS) {
                systemTtsReady = true;
                systemTts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                systemTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override
                    public void onStart(String utteranceId) {}

                    @Override
                    public void onDone(String utteranceId) {
                        int expected = playToken.get();
                        if (!utteranceId.equals("tok_" + expected)) return;
                        mainHandler.post(() -> advanceNext(expected));
                    }

                    @Override
                    public void onError(String utteranceId) {
                        int expected = playToken.get();
                        if (!utteranceId.equals("tok_" + expected)) return;
                        mainHandler.post(() -> advanceNext(expected));
                    }
                });
            }
        });
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build())
                .setOnAudioFocusChangeListener(focusListener)
                .build();
            audioManager.requestAudioFocus(audioFocusRequest);
        } else {
            audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
    }

    // ================= Public Controls invoked by Plugin =================
    public void startQueue(
        String title,
        int pageNum,
        int totalPages,
        String engine,
        String voice,
        double speed,
        int startIdx,
        List<QueueItem> items
    ) {
        mainHandler.post(() -> {
            this.bookTitle = (title != null && !title.isEmpty()) ? title : "文档语音朗读";
            this.currentPageNum = pageNum;
            this.totalPages = Math.max(1, totalPages);
            this.engine = (engine != null) ? engine : "edge";
            this.voiceName = (voice != null) ? voice : "";
            this.targetSpeed = Math.max(0.5, Math.min(5.0, speed));
            this.queue = new ArrayList<>(items);
            this.queueIndex = Math.max(0, Math.min(startIdx, Math.max(0, items.size() - 1)));

            requestAudioFocus();
            acquireWakeLock();
            startForeground(NOTIFICATION_ID, buildNotification());
            playQueueIndex(this.queueIndex);
        });
    }

    public void pause() {
        mainHandler.post(this::pauseInternal);
    }

    public void resume() {
        mainHandler.post(this::resumeInternal);
    }

    public void stop() {
        mainHandler.post(() -> {
            stopInternal();
            stopForeground(STOP_FOREGROUND_REMOVE);
        });
    }

    public void setFloatingSubtitleEnabled(boolean enabled, String fallbackText) {
        mainHandler.post(() -> {
            this.floatingSubtitleEnabled = enabled;
            if (floatingOverlay == null) return;
            if (enabled) {
                String cur = getCurrentSentenceText();
                if (cur.isEmpty()) cur = (fallbackText != null && !fallbackText.isEmpty()) ? fallbackText : "开始朗读后，将在此实时滚动显示字幕";
                floatingOverlay.show(cur, getNextSentenceText(), isPlaying && !isPaused);
            } else {
                floatingOverlay.hide();
            }
        });
    }

    public void setLoopConfig(String mode, int startId, int endId, int targetCount) {
        mainHandler.post(() -> {
            this.loopMode = mode != null ? mode : "off";
            this.loopStartId = startId;
            this.loopEndId = endId;
            this.loopTargetCount = Math.max(0, targetCount);
            this.loopDoneCount = 0;
        });
    }

    private String getCurrentSentenceText() {
        if (queueIndex >= 0 && queueIndex < queue.size()) {
            String t = queue.get(queueIndex).displayText;
            return t != null ? t : "";
        }
        return "";
    }

    private String getNextSentenceText() {
        if (queueIndex + 1 >= 0 && queueIndex + 1 < queue.size()) {
            String t = queue.get(queueIndex + 1).displayText;
            return t != null ? t : "";
        }
        return "";
    }

    public void updateSpeed(double speed) {
        mainHandler.post(() -> {
            this.targetSpeed = Math.max(0.5, Math.min(5.0, speed));
            if ("edge".equals(this.engine)) {
                if (mediaPlayer != null && mediaPlayer.isPlaying() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    try {
                        float ratio = (float) Math.max(0.5, Math.min(4.0, targetSpeed / Math.max(0.5, currentSynthSpeed)));
                        PlaybackParams pp = mediaPlayer.getPlaybackParams();
                        pp.setSpeed(ratio);
                        pp.setPitch(1.0f);
                        mediaPlayer.setPlaybackParams(pp);
                    } catch (Exception ignored) {}
                }
            } else if (isPlaying && !isPaused && queueIndex >= 0) {
                playQueueIndex(queueIndex);
            }
        });
    }

    private void stepSentence(int delta) {
        if (queue.isEmpty()) return;
        int next = Math.max(0, Math.min(queue.size() - 1, queueIndex + delta));
        playQueueIndex(next);
    }

    private void pauseInternal() {
        isPaused = true;
        if ("edge".equals(engine) && mediaPlayer != null) {
            try { if (mediaPlayer.isPlaying()) mediaPlayer.pause(); } catch (Exception ignored) {}
        } else if (systemTts != null) {
            try { systemTts.stop(); } catch (Exception ignored) {}
        }
        updateNotificationAndSession();
        notifyState();
    }

    private void resumeInternal() {
        if (queue.isEmpty()) return;
        requestAudioFocus();
        acquireWakeLock();
        isPlaying = true;
        isPaused = false;
        if ("edge".equals(engine) && mediaPlayer != null) {
            try {
                mediaPlayer.start();
                updateNotificationAndSession();
                notifyState();
                return;
            } catch (Exception ignored) {}
        }
        playQueueIndex(Math.max(0, queueIndex));
    }

    private void stopInternal() {
        playToken.incrementAndGet();
        isPlaying = false;
        isPaused = false;
        isLoading = false;
        releaseMediaPlayer();
        if (systemTts != null) {
            try { systemTts.stop(); } catch (Exception ignored) {}
        }
        abandonAudioFocus();
        releaseWakeLock();
        updateNotificationAndSession();
        notifyState();
    }

    private void releaseMediaPlayer() {
        if (mediaPlayer != null) {
            try { mediaPlayer.stop(); } catch (Exception ignored) {}
            try { mediaPlayer.release(); } catch (Exception ignored) {}
            mediaPlayer = null;
        }
    }

    private void advanceNext(int token) {
        if (token != playToken.get() || isPaused) return;

        // Background single-sentence loop
        if ("single".equals(loopMode) && queueIndex >= 0 && queueIndex < queue.size()) {
            loopDoneCount += 1;
            if (loopTargetCount == 0 || loopDoneCount < loopTargetCount) {
                playQueueIndex(queueIndex);
                return;
            }
            loopDoneCount = 0;
        }

        // Background A-B range loop (matches original sentence id)
        if ("ab".equals(loopMode) && loopStartId >= 0 && loopEndId >= loopStartId && queueIndex >= 0 && queueIndex < queue.size()) {
            int curSentenceId = queue.get(queueIndex).id;
            if (curSentenceId >= loopEndId) {
                loopDoneCount += 1;
                if (loopTargetCount == 0 || loopDoneCount < loopTargetCount) {
                    int targetQueueIdx = -1;
                    for (int i = 0; i < queue.size(); i++) {
                        if (queue.get(i).id >= loopStartId) {
                            targetQueueIdx = i;
                            break;
                        }
                    }
                    if (targetQueueIdx >= 0) {
                        playQueueIndex(targetQueueIdx);
                        return;
                    }
                }
                loopDoneCount = 0;
                loopMode = "off";
            }
        }

        int nextIdx = queueIndex + 1;
        if (nextIdx < queue.size()) {
            playQueueIndex(nextIdx);
        } else {
            isPlaying = false;
            isLoading = false;
            updateNotificationAndSession();
            notifyState();
            if (callback != null) callback.onPageCompleted(currentPageNum);
        }
    }

    private void playQueueIndex(int idx) {
        if (idx < 0 || idx >= queue.size()) return;
        int token = playToken.incrementAndGet();
        releaseMediaPlayer();
        if (systemTts != null) {
            try { systemTts.stop(); } catch (Exception ignored) {}
        }

        queueIndex = idx;
        isPlaying = true;
        isPaused = false;
        QueueItem item = queue.get(idx);

        if ("edge".equals(engine)) {
            isLoading = true;
            updateNotificationAndSession();
            notifyState();
            playWithEdgeAsync(item, idx, token);
        } else {
            isLoading = false;
            updateNotificationAndSession();
            notifyState();
            playWithSystemTts(item, token);
        }
    }

    private String makeAudioKey(String text, String voice, double synthSpeed) {
        return voice + "|" + String.format(Locale.US, "%.2f", synthSpeed) + "|" + text.hashCode() + "_" + text.length();
    }

    /**
     * 带并发去重的语音合成与缓存：
     * 若后台预加载线程已在合成同一句，主播放线程直接复用同一个 CompletableFuture，不重复握手！
     */
    private CompletableFuture<File> getOrSynthesizeEdgeAudioAsync(String text, String voice, double synthSpeed) {
        String key = makeAudioKey(text, voice, synthSpeed);
        File cached = audioFileCache.get(key);
        if (cached != null && cached.exists() && cached.length() > 0) {
            return CompletableFuture.completedFuture(cached);
        }

        return inFlightSyntheses.computeIfAbsent(key, k -> CompletableFuture.supplyAsync(() -> {
            try {
                byte[] mp3 = edgeClient.synthesize(text, voice, synthSpeed);
                if (mp3 == null || mp3.length == 0) return null;

                File dir = new File(getCacheDir(), "tts_audio");
                if (!dir.exists()) dir.mkdirs();
                File[] existing = dir.listFiles();
                if (existing != null && existing.length > 90) {
                    for (int i = 0; i < 25 && i < existing.length; i++) existing[i].delete();
                }
                File out = new File(dir, "seg_" + Math.abs(k.hashCode()) + "_" + System.nanoTime() + ".mp3");
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(mp3);
                }
                audioFileCache.put(k, out);
                return out;
            } catch (Exception e) {
                throw new RuntimeException(e);
            } finally {
                inFlightSyntheses.remove(k);
            }
        }, bgExecutor));
    }

    /**
     * 滚动水位线预合成：始终保持当前句前方至少预合成 >= 600 字（最少 5 句、最多 25 句），
     * 每播完一句自动向前滚动补满水位，彻底告别“读一句卡一会”
     */
    private void prefetchNextEdge(int curIdx, String voice, double synthSpeed) {
        int aheadChars = 0;
        int aheadCount = 0;
        for (int i = curIdx + 1; i < queue.size(); i++) {
            if (aheadCount >= 25) break;
            if (aheadChars >= 600 && aheadCount >= 5) break;
            QueueItem next = queue.get(i);
            aheadChars += (next.text != null ? next.text.length() : 0);
            aheadCount += 1;
            getOrSynthesizeEdgeAudioAsync(next.text, voice, synthSpeed).exceptionally(ex -> null);
        }
    }

    private void playWithEdgeAsync(QueueItem item, int idx, int token) {
        String voice = this.voiceName;
        double synthSpeed = Math.min(3.0, Math.max(0.5, this.targetSpeed));

        // 立刻并行预加载后续 5 句，不再傻等当前句合成结束！
        prefetchNextEdge(idx, voice, synthSpeed);

        getOrSynthesizeEdgeAudioAsync(item.text, voice, synthSpeed).whenComplete((mp3File, err) -> {
            if (token != playToken.get()) return;
            if (err != null) {
                mainHandler.post(() -> {
                    if (token != playToken.get()) return;
                    isLoading = false;
                    engine = "offline";
                    if (callback != null) {
                        callback.onError("Edge 在线语音暂时不可用，已自动切换系统离线语音", true);
                    }
                    playQueueIndex(idx);
                });
                return;
            }

            if (mp3File == null) {
                mainHandler.post(() -> advanceNext(token));
                return;
            }

            mainHandler.post(() -> {
                if (token != playToken.get()) return;
                try {
                    isLoading = false;
                    currentSynthSpeed = synthSpeed;
                    MediaPlayer mp = new MediaPlayer();
                    mp.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build());
                    mp.setDataSource(mp3File.getAbsolutePath());
                    mp.prepare();
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        float ratio = (float) Math.max(0.5, Math.min(4.0, targetSpeed / synthSpeed));
                        PlaybackParams pp = mp.getPlaybackParams();
                        pp.setSpeed(ratio);
                        pp.setPitch(1.0f);
                        mp.setPlaybackParams(pp);
                    }
                    mp.setOnCompletionListener(player -> advanceNext(token));
                    mp.setOnErrorListener((player, what, extra) -> {
                        advanceNext(token);
                        return true;
                    });
                    mediaPlayer = mp;
                    mp.start();
                    updateNotificationAndSession();
                    notifyState();
                } catch (Exception e) {
                    advanceNext(token);
                }
            });
        });
    }

    private void playWithSystemTts(QueueItem item, int token) {
        if (!systemTtsReady || systemTts == null) {
            if (callback != null) callback.onError("系统离线语音引擎正在初始化，请稍后再试", false);
            return;
        }
        try {
            if (voiceName != null && !voiceName.isEmpty() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                for (Voice v : systemTts.getVoices()) {
                    if (voiceName.equals(v.getName())) {
                        systemTts.setVoice(v);
                        break;
                    }
                }
            }
            systemTts.setSpeechRate((float) Math.max(0.5, Math.min(5.0, targetSpeed)));
            systemTts.speak(item.text, TextToSpeech.QUEUE_FLUSH, null, "tok_" + token);
        } catch (Exception e) {
            advanceNext(token);
        }
    }

    private void notifyState() {
        if (callback == null) return;
        int sentenceId = (queueIndex >= 0 && queueIndex < queue.size()) ? queue.get(queueIndex).id : -1;
        callback.onStateChanged(sentenceId, isPlaying, isPaused, isLoading);
    }

    private void updateNotificationAndSession() {
        int pbState = isPlaying && !isPaused
            ? PlaybackStateCompat.STATE_PLAYING
            : isPaused ? PlaybackStateCompat.STATE_PAUSED : PlaybackStateCompat.STATE_STOPPED;

        String curLine = getCurrentSentenceText();
        String metaLine = curLine.isEmpty()
            ? ("第 " + currentPageNum + " / " + totalPages + " 页 · " + String.format(Locale.US, "%.2fx", targetSpeed))
            : curLine;

        if (floatingSubtitleEnabled && floatingOverlay != null) {
            if (floatingOverlay.isShown()) {
                floatingOverlay.update(curLine, getNextSentenceText(), isPlaying && !isPaused);
            } else if (!curLine.isEmpty()) {
                floatingOverlay.show(curLine, getNextSentenceText(), isPlaying && !isPaused);
            }
        }

        mediaSession.setPlaybackState(new PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY |
                PlaybackStateCompat.ACTION_PAUSE |
                PlaybackStateCompat.ACTION_PLAY_PAUSE |
                PlaybackStateCompat.ACTION_SKIP_TO_NEXT |
                PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS |
                PlaybackStateCompat.ACTION_STOP
            )
            .setState(pbState, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, (float) targetSpeed)
            .build());

        mediaSession.setMetadata(new MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, bookTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, metaLine)
            .build());

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && (isPlaying || isPaused)) {
            nm.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private Notification buildNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(this, 0, openIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        PendingIntent prevPi = serviceActionIntent(ACTION_PREV, 1);
        PendingIntent togglePi = serviceActionIntent(ACTION_PLAY_PAUSE, 2);
        PendingIntent nextPi = serviceActionIntent(ACTION_NEXT, 3);
        PendingIntent stopPi = serviceActionIntent(ACTION_STOP, 4);

        boolean playingNow = isPlaying && !isPaused;
        int playPauseIcon = playingNow ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play;
        String playPauseLabel = playingNow ? "暂停" : "继续";
        String pageMeta = "第 " + currentPageNum + "/" + totalPages + " 页 · " + String.format(Locale.US, "%.2fx", targetSpeed);
        String curLine = getCurrentSentenceText();
        // Lock-screen & notification bar live lyrics line!
        String contentLine = curLine.isEmpty() ? pageMeta : curLine;

        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_lock_silent_mode_off)
            .setContentTitle(bookTitle)
            .setContentText(contentLine)
            .setSubText(pageMeta)
            .setContentIntent(contentPi)
            .setOngoing(playingNow)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .addAction(android.R.drawable.ic_media_previous, "上一句", prevPi)
            .addAction(playPauseIcon, playPauseLabel, togglePi)
            .addAction(android.R.drawable.ic_media_next, "下一句", nextPi)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "关闭", stopPi)
            .setStyle(new MediaStyle()
                .setMediaSession(mediaSession.getSessionToken())
                .setShowActionsInCompactView(0, 1, 2))
            .build();
    }

    private PendingIntent serviceActionIntent(String action, int reqCode) {
        Intent i = new Intent(this, ReaderForegroundService.class);
        i.setAction(action);
        return PendingIntent.getService(this, reqCode, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
