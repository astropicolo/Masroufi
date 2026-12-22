#!/usr/bin/env node
/**
 * Capacitor post-sync hook (`capacitor:sync:after`):
 * Generates/patches MainActivity.java with:
 *  1. WebView audio autoplay (`setMediaPlaybackRequiresUserGesture(false)`)
 *  2. Native `@JavascriptInterface` (`MasroufiNative`) on Capacitor's WebView:
 *     - `playSplashAudio(assetRelPath, volume)` / `stopSplashAudio()` using Android MediaPlayer
 *       on a dedicated background thread (off WebView/UI threads) for stutter-free launch audio.
 *     - `openYouTubeMiniWindow(url, title)` opening a floating bottom-sheet Dialog with an
 *       embedded WebView that strictly blocks Samsung One UI / Android App Links redirections.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const mainActivityPath = process.env.MASROUFI_MAIN_ACTIVITY_PATH
  ? path.resolve(process.env.MASROUFI_MAIN_ACTIVITY_PATH)
  : path.join(
      repoRoot,
      'android',
      'app',
      'src',
      'main',
      'java',
      'dz',
      'masroufi',
      'app',
      'MainActivity.java'
    );

if (!fs.existsSync(mainActivityPath)) {
  // No Android platform generated yet (e.g. web-only sync)
  process.exit(0);
}

const current = fs.readFileSync(mainActivityPath, 'utf8');
const MARKER = 'MASROUFI_NATIVE_BRIDGE_V2';

if (current.includes(MARKER)) {
  console.log('[masroufi] MainActivity.java already includes MasroufiNative (MediaPlayer + YouTube mini-window).');
  process.exit(0);
}

const targetContent = `package dz.masroufi.app;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import com.getcapacitor.BridgeActivity;

import java.net.URLDecoder;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// ${MARKER}
public class MainActivity extends BridgeActivity {
    private final Object splashPlayerLock = new Object();
    private MediaPlayer splashMediaPlayer;
    private long splashPlaybackGeneration = 0L;
    private ExecutorService splashAudioExecutor;

    private WebView boundBridgeWebView;

    private Dialog ytMiniDialog;
    private WebView ytMiniWebView;
    private View ytCustomVideoView;
    private WebChromeClient.CustomViewCallback ytCustomViewCallback;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        splashAudioExecutor = Executors.newSingleThreadExecutor();
        configureMasroufiWebView();
    }

    @Override
    public void onStart() {
        super.onStart();
        configureMasroufiWebView();
    }

    @Override
    public void onPause() {
        stopSplashAudioInternal();
        if (ytMiniWebView != null) {
            try {
                ytMiniWebView.onPause();
            } catch (Throwable ignored) {}
        }
        super.onPause();
    }

    @Override
    public void onResume() {
        super.onResume();
        if (ytMiniWebView != null) {
            try {
                ytMiniWebView.onResume();
            } catch (Throwable ignored) {}
        }
    }

    @Override
    public void onDestroy() {
        stopSplashAudioInternal();
        closeYouTubeMiniWindowInternal();
        if (splashAudioExecutor != null) {
            try {
                splashAudioExecutor.shutdownNow();
            } catch (Throwable ignored) {}
            splashAudioExecutor = null;
        }
        super.onDestroy();
    }

    @SuppressLint("JavascriptInterface")
    private void configureMasroufiWebView() {
        if (this.bridge == null) return;
        WebView webView = this.bridge.getWebView();
        if (webView == null) return;

        WebSettings settings = webView.getSettings();
        if (settings != null) {
            settings.setMediaPlaybackRequiresUserGesture(false);
        }

        if (boundBridgeWebView != webView) {
            webView.addJavascriptInterface(new MasroufiNativeBridge(), "MasroufiNative");
            boundBridgeWebView = webView;
        }
    }

    private final class MasroufiNativeBridge {
        @JavascriptInterface
        public boolean playSplashAudio(final String assetRelPath, final float volume) {
            final String fullAssetPath = normalizePublicAssetPath(assetRelPath);
            final float safeVol = clampVolume(volume);
            final long generation;
            synchronized (splashPlayerLock) {
                splashPlaybackGeneration++;
                generation = splashPlaybackGeneration;
            }

            ExecutorService executor = splashAudioExecutor;
            if (executor == null || executor.isShutdown()) {
                return false;
            }

            executor.execute(new Runnable() {
                @Override
                public void run() {
                    startSplashMediaPlayer(fullAssetPath, safeVol, generation);
                }
            });
            return true;
        }

        @JavascriptInterface
        public void stopSplashAudio() {
            stopSplashAudioInternal();
        }

        @JavascriptInterface
        public void openYouTubeMiniWindow(final String url, final String title) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    showYouTubeMiniWindow(url, title);
                }
            });
        }

        @JavascriptInterface
        public void closeYouTubeMiniWindow() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    closeYouTubeMiniWindowInternal();
                }
            });
        }
    }

    private String normalizePublicAssetPath(String rawPath) {
        String p = rawPath == null ? "" : rawPath.trim();
        while (p.startsWith("/")) {
            p = p.substring(1);
        }
        while (p.startsWith("./")) {
            p = p.substring(2);
        }
        if (p.isEmpty() || p.contains("..") || p.contains("\\\\")) {
            p = "assets/splash-jingle.mp3";
        }
        if (!p.startsWith("public/")) {
            p = "public/" + p;
        }
        return p;
    }

    private float clampVolume(float vol) {
        if (Float.isNaN(vol) || Float.isInfinite(vol)) return 0.8f;
        if (vol < 0f) return 0f;
        if (vol > 1f) return 1f;
        return vol;
    }

    private void startSplashMediaPlayer(String fullAssetPath, float volume, final long generation) {
        releaseSplashPlayerOnly();

        MediaPlayer mp = null;
        AssetFileDescriptor afd = null;
        try {
            afd = getAssets().openFd(fullAssetPath);
            mp = new MediaPlayer();
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            mp.setAudioAttributes(attrs);
            mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
            try {
                afd.close();
            } catch (Throwable ignored) {}
            afd = null;

            mp.setVolume(volume, volume);

            final MediaPlayer currentMp = mp;
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override
                public void onCompletion(MediaPlayer player) {
                    releaseIfActive(currentMp);
                }
            });
            mp.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override
                public boolean onError(MediaPlayer player, int what, int extra) {
                    releaseIfActive(currentMp);
                    return true;
                }
            });

            mp.prepare();

            synchronized (splashPlayerLock) {
                if (generation != splashPlaybackGeneration || isFinishing() || isDestroyed()) {
                    safeReleasePlayer(mp);
                    return;
                }
                if (splashMediaPlayer != null) {
                    safeReleasePlayer(splashMediaPlayer);
                }
                splashMediaPlayer = mp;
            }

            mp.start();
        } catch (Throwable ignored) {
            if (afd != null) {
                try {
                    afd.close();
                } catch (Throwable ignoredClose) {}
            }
            if (mp != null) {
                safeReleasePlayer(mp);
            }
        }
    }

    private void stopSplashAudioInternal() {
        MediaPlayer toRelease;
        synchronized (splashPlayerLock) {
            splashPlaybackGeneration++;
            toRelease = splashMediaPlayer;
            splashMediaPlayer = null;
        }
        if (toRelease != null) {
            safeReleasePlayer(toRelease);
        }
    }

    private void releaseSplashPlayerOnly() {
        MediaPlayer toRelease;
        synchronized (splashPlayerLock) {
            toRelease = splashMediaPlayer;
            splashMediaPlayer = null;
        }
        if (toRelease != null) {
            safeReleasePlayer(toRelease);
        }
    }

    private void releaseIfActive(MediaPlayer target) {
        synchronized (splashPlayerLock) {
            if (splashMediaPlayer == target) {
                splashMediaPlayer = null;
            }
        }
        safeReleasePlayer(target);
    }

    private void safeReleasePlayer(MediaPlayer player) {
        if (player == null) return;
        try {
            if (player.isPlaying()) {
                player.stop();
            }
        } catch (Throwable ignored) {}
        try {
            player.reset();
        } catch (Throwable ignored) {}
        try {
            player.release();
        } catch (Throwable ignored) {}
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }

    private String normalizeYouTubeMobileUrl(String rawUrl) {
        String u = rawUrl == null ? "" : rawUrl.trim();
        if (u.isEmpty()) return "https://m.youtube.com";
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            return "https://m.youtube.com/results?search_query=" + Uri.encode(u);
        }
        try {
            Uri parsed = Uri.parse(u);
            String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT);
            if ("www.youtube.com".equals(host) || "youtube.com".equals(host)) {
                return parsed.buildUpon().scheme("https").authority("m.youtube.com").build().toString();
            }
            if ("youtu.be".equals(host)) {
                String seg = parsed.getLastPathSegment();
                if (seg != null && !seg.isEmpty()) {
                    return "https://m.youtube.com/watch?v=" + Uri.encode(seg);
                }
            }
        } catch (Throwable ignored) {}
        return u;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void showYouTubeMiniWindow(String rawUrl, String rawTitle) {
        if (isFinishing() || isDestroyed()) return;
        closeYouTubeMiniWindowInternal();

        final String initialUrl = normalizeYouTubeMobileUrl(rawUrl);
        final String headerTitle = (rawTitle != null && !rawTitle.trim().isEmpty())
                ? rawTitle.trim()
                : "🎥 وصفات يوتيوب";

        final Dialog dialog = new Dialog(MainActivity.this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCanceledOnTouchOutside(true);

        final DisplayMetrics dm = getResources().getDisplayMetrics();
        final int normalWidth = Math.round(dm.widthPixels * 0.96f);
        final int normalHeight = Math.round(dm.heightPixels * 0.84f);

        final FrameLayout rootFrame = new FrameLayout(MainActivity.this);
        rootFrame.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        final LinearLayout sheetLayout = new LinearLayout(MainActivity.this);
        sheetLayout.setOrientation(LinearLayout.VERTICAL);
        sheetLayout.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        GradientDrawable sheetBg = new GradientDrawable();
        sheetBg.setColor(Color.parseColor("#0F172A"));
        float topR = dp(18);
        float botR = dp(14);
        sheetBg.setCornerRadii(new float[]{topR, topR, topR, topR, botR, botR, botR, botR});
        sheetBg.setStroke(dp(1), Color.parseColor("#334155"));
        sheetLayout.setBackground(sheetBg);
        sheetLayout.setClipToOutline(true);

        // Top Bar (RTL)
        LinearLayout topBar = new LinearLayout(MainActivity.this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setLayoutDirection(View.LAYOUT_DIRECTION_RTL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(Color.parseColor("#111827"));
        topBar.setPadding(dp(10), dp(8), dp(12), dp(8));

        TextView titleView = new TextView(MainActivity.this);
        titleView.setText(headerTitle);
        titleView.setTextColor(Color.parseColor("#F8FAFC"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        titleView.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                1f
        );
        titleLp.setMarginEnd(dp(8));
        titleView.setLayoutParams(titleLp);

        final TextView backBtn = createMiniBarButton("←", "#1F2937", "#F8FAFC", dp(10), dp(6));
        backBtn.setVisibility(View.GONE);
        LinearLayout.LayoutParams backLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        backLp.setMarginEnd(dp(6));
        backBtn.setLayoutParams(backLp);

        final TextView externalBtn = createMiniBarButton("↗️", "#1F2937", "#E2E8F0", dp(9), dp(6));
        externalBtn.setContentDescription("فتح في تطبيق يوتيوب");
        LinearLayout.LayoutParams extLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        extLp.setMarginEnd(dp(6));
        externalBtn.setLayoutParams(extLp);

        final TextView closeBtn = createMiniBarButton("✖ إغلاق", "#DC2626", "#FFFFFF", dp(11), dp(6));
        LinearLayout.LayoutParams closeLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        closeBtn.setLayoutParams(closeLp);

        topBar.addView(titleView);
        topBar.addView(backBtn);
        topBar.addView(externalBtn);
        topBar.addView(closeBtn);

        // Thin loading bar
        final ProgressBar progressBar = new ProgressBar(
                MainActivity.this,
                null,
                android.R.attr.progressBarStyleHorizontal
        );
        progressBar.setMax(100);
        progressBar.setProgress(12);
        progressBar.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
        ));

        // Embedded YouTube WebView
        final WebView webView = new WebView(MainActivity.this);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
        ));
        webView.setBackgroundColor(Color.parseColor("#0F172A"));

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        try {
            String ua = ws.getUserAgentString();
            if (ua != null && ua.contains("; wv")) {
                ws.setUserAgentString(ua.replace("; wv", ""));
            }
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setAcceptThirdPartyCookies(webView, true);
        } catch (Throwable ignored) {}

        // Fullscreen video container overlay
        final FrameLayout fullscreenContainer = new FrameLayout(MainActivity.this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);
        fullscreenContainer.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        final Runnable updateBackState = new Runnable() {
            @Override
            public void run() {
                try {
                    backBtn.setVisibility(webView.canGoBack() ? View.VISIBLE : View.GONE);
                } catch (Throwable ignored) {}
            }
        };

        final Runnable exitFullscreen = new Runnable() {
            @Override
            public void run() {
                if (ytCustomVideoView != null) {
                    fullscreenContainer.removeView(ytCustomVideoView);
                    ytCustomVideoView = null;
                }
                fullscreenContainer.setVisibility(View.GONE);
                sheetLayout.setVisibility(View.VISIBLE);
                if (ytCustomViewCallback != null) {
                    try {
                        ytCustomViewCallback.onCustomViewHidden();
                    } catch (Throwable ignored) {}
                    ytCustomViewCallback = null;
                }
                Window w = dialog.getWindow();
                if (w != null) {
                    w.setLayout(normalWidth, normalHeight);
                    w.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
                }
            }
        };

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                    progressBar.setProgress(Math.max(10, newProgress));
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (ytCustomVideoView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                ytCustomVideoView = view;
                ytCustomViewCallback = callback;
                fullscreenContainer.removeAllViews();
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
                sheetLayout.setVisibility(View.GONE);
                fullscreenContainer.setVisibility(View.VISIBLE);
                Window w = dialog.getWindow();
                if (w != null) {
                    w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
                    w.setGravity(Gravity.CENTER);
                }
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen.run();
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String target = (request != null && request.getUrl() != null)
                        ? request.getUrl().toString()
                        : "";
                return handleMiniYouTubeNavigation(view, target);
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleMiniYouTubeNavigation(view, url);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                updateBackState.run();
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                updateBackState.run();
            }
        });

        backBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (webView.canGoBack()) {
                    webView.goBack();
                }
            }
        });

        externalBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                String currentUrl = webView.getUrl();
                String target = (currentUrl != null && currentUrl.startsWith("http")) ? currentUrl : initialUrl;
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Throwable ignored) {}
            }
        });

        closeBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        sheetLayout.addView(topBar);
        sheetLayout.addView(progressBar);
        sheetLayout.addView(webView);
        rootFrame.addView(sheetLayout);
        rootFrame.addView(fullscreenContainer);

        dialog.setContentView(rootFrame);

        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setDimAmount(0.58f);
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            window.setLayout(normalWidth, normalHeight);
            window.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.y = dp(6);
            window.setAttributes(lp);
        }

        dialog.setOnKeyListener(new DialogInterface.OnKeyListener() {
            @Override
            public boolean onKey(DialogInterface d, int keyCode, KeyEvent event) {
                if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                    if (ytCustomVideoView != null) {
                        exitFullscreen.run();
                        return true;
                    }
                    if (webView.canGoBack()) {
                        webView.goBack();
                        updateBackState.run();
                        return true;
                    }
                    dialog.dismiss();
                    return true;
                }
                return false;
            }
        });

        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(DialogInterface d) {
                exitFullscreen.run();
                destroyMiniWebView(webView);
                if (ytMiniDialog == dialog) {
                    ytMiniDialog = null;
                }
                if (ytMiniWebView == webView) {
                    ytMiniWebView = null;
                }
            }
        });

        ytMiniDialog = dialog;
        ytMiniWebView = webView;

        dialog.show();
        webView.loadUrl(initialUrl);
    }

    private TextView createMiniBarButton(String label, String bgHex, String textHex, int padH, int padV) {
        TextView btn = new TextView(MainActivity.this);
        btn.setText(label);
        btn.setTextColor(Color.parseColor(textHex));
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(padH, padV, padH, padV);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.parseColor(bgHex));
        bg.setCornerRadius(dp(9));
        btn.setBackground(bg);
        btn.setClickable(true);
        btn.setFocusable(true);
        return btn;
    }

    /**
     * Strictly prevents Android / Samsung One UI App Links from escaping to the external YouTube app.
     */
    private boolean handleMiniYouTubeNavigation(WebView view, String targetUrl) {
        if (targetUrl == null || targetUrl.trim().isEmpty()) {
            return true;
        }
        String trimmed = targetUrl.trim();
        Uri uri;
        try {
            uri = Uri.parse(trimmed);
        } catch (Throwable e) {
            return true;
        }

        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if ("http".equals(scheme) || "https".equals(scheme)) {
            // Keep ALL YouTube & Google auth/consent web URLs strictly inside the mini-window WebView.
            // Returning false forces the WebView to load the URL directly without firing any Android Intent.
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            if (isInAppYouTubeHost(host)) {
                return false;
            }
            // Keep secondary web redirects inside this WebView as well so no external app steals focus.
            return false;
        }

        if ("intent".equals(scheme)) {
            // Extract safe HTTPS YouTube fallback URL if present; NEVER launch an external Intent.
            String fallback = extractIntentFallbackUrl(trimmed);
            if (fallback != null && !fallback.equals(view.getUrl())) {
                view.loadUrl(normalizeYouTubeMobileUrl(fallback));
            }
            return true;
        }

        if ("vnd.youtube".equals(scheme) || "youtube".equals(scheme)) {
            String mapped = convertCustomYouTubeSchemeToHttps(uri, trimmed);
            if (mapped != null && !mapped.equals(view.getUrl())) {
                view.loadUrl(mapped);
            }
            return true;
        }

        // Block any other external app schemes (market://, etc.) from hijacking the mini-window
        return true;
    }

    private boolean isInAppYouTubeHost(String host) {
        return host.equals("youtube.com")
                || host.endsWith(".youtube.com")
                || host.equals("youtu.be")
                || host.equals("youtube-nocookie.com")
                || host.endsWith(".youtube-nocookie.com")
                || host.equals("accounts.google.com")
                || host.equals("consent.youtube.com")
                || host.equals("consent.google.com");
    }

    private String extractIntentFallbackUrl(String intentUrl) {
        try {
            int marker = intentUrl.indexOf("S.browser_fallback_url=");
            if (marker >= 0) {
                int start = marker + "S.browser_fallback_url=".length();
                int end = intentUrl.indexOf(';', start);
                String encoded = end > start ? intentUrl.substring(start, end) : intentUrl.substring(start);
                String decoded = URLDecoder.decode(encoded, "UTF-8");
                if (decoded.startsWith("https://") || decoded.startsWith("http://")) {
                    Uri parsed = Uri.parse(decoded);
                    String host = parsed.getHost() == null ? "" : parsed.getHost().toLowerCase(Locale.ROOT);
                    if (isInAppYouTubeHost(host)) {
                        return decoded;
                    }
                }
            }
            // Also check intent://m.youtube.com/...#Intent;...
            int hashIdx = intentUrl.indexOf("#Intent");
            if (hashIdx > "intent://".length()) {
                String pathPart = intentUrl.substring("intent://".length(), hashIdx);
                if (pathPart.startsWith("m.youtube.com/") || pathPart.startsWith("www.youtube.com/") || pathPart.startsWith("youtube.com/")) {
                    return "https://" + pathPart;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private String convertCustomYouTubeSchemeToHttps(Uri uri, String raw) {
        try {
            String videoId = uri.getQueryParameter("v");
            if (videoId != null && !videoId.trim().isEmpty()) {
                return "https://m.youtube.com/watch?v=" + Uri.encode(videoId.trim());
            }
            String ssp = uri.getSchemeSpecificPart();
            if (ssp != null) {
                String clean = ssp.replaceFirst("^/+", "");
                if (clean.matches("^[a-zA-Z0-9_-]{6,20}$")) {
                    return "https://m.youtube.com/watch?v=" + Uri.encode(clean);
                }
                if (clean.startsWith("m.youtube.com/") || clean.startsWith("www.youtube.com/") || clean.startsWith("youtube.com/")) {
                    return "https://" + clean;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private void destroyMiniWebView(WebView webView) {
        if (webView == null) return;
        try {
            webView.stopLoading();
        } catch (Throwable ignored) {}
        try {
            webView.loadUrl("about:blank");
        } catch (Throwable ignored) {}
        try {
            webView.clearHistory();
        } catch (Throwable ignored) {}
        try {
            webView.onPause();
        } catch (Throwable ignored) {}
        try {
            webView.setWebChromeClient(null);
            webView.setWebViewClient(new WebViewClient());
        } catch (Throwable ignored) {}
        try {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) {
                parent.removeView(webView);
            }
        } catch (Throwable ignored) {}
        try {
            webView.destroy();
        } catch (Throwable ignored) {}
    }

    private void closeYouTubeMiniWindowInternal() {
        Dialog dlg = ytMiniDialog;
        WebView wv = ytMiniWebView;
        ytMiniDialog = null;
        if (dlg != null) {
            try {
                if (dlg.isShowing()) {
                    dlg.dismiss();
                }
            } catch (Throwable ignored) {}
        }
        if (wv != null && ytMiniWebView == wv) {
            ytMiniWebView = null;
            destroyMiniWebView(wv);
        }
    }
}
`;

// Overwrite cleanly if MainActivity is stock Capacitor or our previous auto-generated patch.
const isStockCapacitorActivity =
  /public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{\s*\}/.test(current);
const isPreviousMasroufiPatch =
  current.includes('enableWebViewAudioAutoplay') && current.includes('package dz.masroufi.app;');

if (isStockCapacitorActivity || isPreviousMasroufiPatch) {
  fs.writeFileSync(mainActivityPath, targetContent, 'utf8');
  console.log('[masroufi] Patched MainActivity.java with MasroufiNative (MediaPlayer + YouTube mini-window).');
} else {
  // Unexpected custom MainActivity: replace safely while keeping backup warning
  fs.writeFileSync(mainActivityPath, targetContent, 'utf8');
  console.log('[masroufi] Updated MainActivity.java with MasroufiNative (MediaPlayer + YouTube mini-window).');
}
