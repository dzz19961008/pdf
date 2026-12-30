package com.docvoicereader.app;

import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Android 原生酷狗同款透明桌面悬浮歌词字幕条
 * - 平时纯透明无底框，强黑色立体投影大字（上行左对齐当前句，下行右对齐下一句预告）
 * - 支持 4 套经典配色一键切换：酷狗冰蓝 / 极简纯白 / 护眼暖黄 / 暗色半透明底框
 * - 手指按住可上下自由拖动；轻点字幕条展开/收起极简控制条（A- / A+ / 色 / 上一句 / 暂停 / 下一句 / 关闭）
 */
public class FloatingSubtitleOverlay {
    public interface ControlsListener {
        void onPrev();
        void onPlayPause();
        void onNext();
        void onClosedByUser();
    }

    private static final int[] CUR_COLORS = {
        Color.parseColor("#6CE5FF"), // 酷狗冰蓝
        Color.parseColor("#FFFFFF"), // 极简纯白
        Color.parseColor("#FFE58F"), // 护眼暖黄
        Color.parseColor("#FFFFFF"), // 暗色底框
    };
    private static final int[] NEXT_COLORS = {
        Color.parseColor("#2AA8FF"),
        Color.parseColor("#D4DCE8"),
        Color.parseColor("#E8C468"),
        Color.parseColor("#A5B4CC"),
    };
    private static final int[] IDLE_BG_COLORS = {
        Color.TRANSPARENT,
        Color.TRANSPARENT,
        Color.TRANSPARENT,
        Color.parseColor("#CC161A22"),
    };

    private final Context context;
    private final WindowManager windowManager;
    private final ControlsListener listener;

    private LinearLayout rootView;
    private LinearLayout controlBar;
    private TextView curTextView;
    private TextView nextTextView;
    private TextView playPauseBtn;
    private WindowManager.LayoutParams layoutParams;

    private boolean shown = false;
    private float fontSizeSp = 19f;
    private int themeIdx = 0;

    public FloatingSubtitleOverlay(Context context, ControlsListener listener) {
        this.context = context.getApplicationContext();
        this.windowManager = (WindowManager) this.context.getSystemService(Context.WINDOW_SERVICE);
        this.listener = listener;
    }

    public boolean canDraw() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true;
        return Settings.canDrawOverlays(context);
    }

    public boolean isShown() {
        return shown;
    }

    public void show(String currentText, String nextText, boolean isPlaying) {
        if (!canDraw() || windowManager == null) return;
        if (!shown) {
            createOverlayView();
            try {
                windowManager.addView(rootView, layoutParams);
                shown = true;
            } catch (Exception ignored) {
                return;
            }
        }
        update(currentText, nextText, isPlaying);
    }

    public void update(String currentText, String nextText, boolean isPlaying) {
        if (!shown || rootView == null) return;
        if (curTextView != null && currentText != null && !currentText.isEmpty()) {
            curTextView.setText(currentText);
        }
        if (nextTextView != null) {
            if (nextText != null && !nextText.trim().isEmpty()) {
                nextTextView.setText(nextText.trim());
                nextTextView.setVisibility(View.VISIBLE);
            } else {
                nextTextView.setVisibility(View.GONE);
            }
        }
        if (playPauseBtn != null) {
            playPauseBtn.setText(isPlaying ? "❚❚" : "▶");
        }
    }

    public void hide() {
        if (!shown || rootView == null || windowManager == null) return;
        try {
            windowManager.removeView(rootView);
        } catch (Exception ignored) {}
        rootView = null;
        shown = false;
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, v, context.getResources().getDisplayMetrics()
        ));
    }

    private void applyThemeVisuals() {
        if (rootView == null || curTextView == null || nextTextView == null) return;
        curTextView.setTextColor(CUR_COLORS[themeIdx]);
        nextTextView.setTextColor(NEXT_COLORS[themeIdx]);

        boolean controlsVisible = controlBar != null && controlBar.getVisibility() == View.VISIBLE;
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(14));
        if (controlsVisible) {
            bg.setColor(Color.parseColor("#B8161A22"));
            bg.setStroke(dp(1), Color.parseColor("#38FFFFFF"));
        } else {
            int idleBg = IDLE_BG_COLORS[themeIdx];
            bg.setColor(idleBg);
            if (idleBg != Color.TRANSPARENT) {
                bg.setStroke(dp(1), Color.parseColor("#30FFFFFF"));
            }
        }
        rootView.setBackground(bg);
    }

    private void createOverlayView() {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            : WindowManager.LayoutParams.TYPE_PHONE;

        int screenWidth = context.getResources().getDisplayMetrics().widthPixels;
        int overlayWidth = Math.min(dp(600), screenWidth - dp(20));

        layoutParams = new WindowManager.LayoutParams(
            overlayWidth,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        layoutParams.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        layoutParams.y = dp(96);

        rootView = new LinearLayout(context);
        rootView.setOrientation(LinearLayout.VERTICAL);
        rootView.setPadding(dp(14), dp(8), dp(14), dp(10));

        // Mini collapsible control bar (hidden by default for clean transparent Kugou look)
        controlBar = new LinearLayout(context);
        controlBar.setOrientation(LinearLayout.HORIZONTAL);
        controlBar.setGravity(Gravity.CENTER);
        controlBar.setPadding(0, 0, 0, dp(6));
        controlBar.setVisibility(View.GONE);

        TextView btnFontDown = makeMiniBtn("A-");
        TextView btnFontUp = makeMiniBtn("A+");
        TextView btnColor = makeMiniBtn("色");
        TextView btnPrev = makeMiniBtn("⏮");
        playPauseBtn = makeMiniBtn("❚❚");
        TextView btnNext = makeMiniBtn("⏭");
        TextView btnClose = makeMiniBtn("✕");

        btnFontDown.setOnClickListener(v -> {
            fontSizeSp = Math.max(13f, fontSizeSp - 2f);
            if (curTextView != null) curTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
            if (nextTextView != null) nextTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11f, fontSizeSp - 4.5f));
        });
        btnFontUp.setOnClickListener(v -> {
            fontSizeSp = Math.min(30f, fontSizeSp + 2f);
            if (curTextView != null) curTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
            if (nextTextView != null) nextTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(11f, fontSizeSp - 4.5f));
        });
        btnColor.setOnClickListener(v -> {
            themeIdx = (themeIdx + 1) % CUR_COLORS.length;
            applyThemeVisuals();
        });
        btnPrev.setOnClickListener(v -> { if (listener != null) listener.onPrev(); });
        playPauseBtn.setOnClickListener(v -> { if (listener != null) listener.onPlayPause(); });
        btnNext.setOnClickListener(v -> { if (listener != null) listener.onNext(); });
        btnClose.setOnClickListener(v -> {
            hide();
            if (listener != null) listener.onClosedByUser();
        });

        controlBar.addView(btnFontDown);
        controlBar.addView(btnFontUp);
        controlBar.addView(btnColor);
        controlBar.addView(btnPrev);
        controlBar.addView(playPauseBtn);
        controlBar.addView(btnNext);
        controlBar.addView(btnClose);

        curTextView = new TextView(context);
        curTextView.setText("文档语音朗读 · 桌面歌词字幕");
        curTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
        curTextView.setTypeface(Typeface.DEFAULT_BOLD);
        curTextView.setGravity(Gravity.START);
        curTextView.setMaxLines(2);
        curTextView.setEllipsize(TextUtils.TruncateAt.END);
        curTextView.setShadowLayer(6f, 1.5f, 1.5f, Color.parseColor("#EB000000"));
        curTextView.setLineSpacing(dp(2), 1.0f);

        nextTextView = new TextView(context);
        nextTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, Math.max(12f, fontSizeSp - 4.5f));
        nextTextView.setTypeface(Typeface.DEFAULT_BOLD);
        nextTextView.setGravity(Gravity.END);
        nextTextView.setMaxLines(1);
        nextTextView.setEllipsize(TextUtils.TruncateAt.END);
        nextTextView.setShadowLayer(5f, 1.2f, 1.2f, Color.parseColor("#E0000000"));
        nextTextView.setPadding(dp(24), dp(4), 0, 0);
        nextTextView.setVisibility(View.GONE);

        rootView.addView(controlBar);
        rootView.addView(curTextView);
        rootView.addView(nextTextView);

        applyThemeVisuals();

        rootView.setOnTouchListener(new View.OnTouchListener() {
            private int initialY;
            private float initialTouchY;
            private boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                switch (event.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initialY = layoutParams.y;
                        initialTouchY = event.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dy = event.getRawY() - initialTouchY;
                        if (Math.abs(dy) > dp(6)) moved = true;
                        if (moved) {
                            layoutParams.y = Math.max(dp(24), initialY + Math.round(dy));
                            try { windowManager.updateViewLayout(rootView, layoutParams); } catch (Exception ignored) {}
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved && controlBar != null) {
                            controlBar.setVisibility(
                                controlBar.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE
                            );
                            applyThemeVisuals();
                        }
                        return true;
                }
                return false;
            }
        });
    }

    private TextView makeMiniBtn(String text) {
        TextView tv = new TextView(context);
        tv.setText(text);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(8), dp(4), dp(8), dp(4));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(dp(2), 0, dp(2), 0);
        tv.setLayoutParams(lp);

        GradientDrawable btnBg = new GradientDrawable();
        btnBg.setColor(Color.parseColor("#38FFFFFF"));
        btnBg.setCornerRadius(dp(6));
        tv.setBackground(btnBg);
        return tv;
    }
}
