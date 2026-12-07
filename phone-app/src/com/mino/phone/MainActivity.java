package com.mino.phone;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * MINO on the phone, as its own app rather than a Chrome tab.
 *
 * It shows MINO's interface full screen, served by the PC on the home Wi-Fi.
 * MINO starts it over ADB when the user asks to be called:
 *
 *   am start -n com.mino.phone/.MainActivity --es url https://PC:5443/ --ez ring true --es reason "..."
 *
 * With ring=true it wakes the screen (over the lock screen), rings and
 * vibrates, and shows Answer / Decline. Answer presses INITIALISE in the page,
 * so the conversation starts with no further tap. Opened from its icon it goes
 * straight in, at the last address MINO gave it.
 *
 * The PC's certificate is self-signed, so it is accepted here only for the
 * host MINO named, which is always on the local network.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "mino";
    private static final String START_JS =
        "(function(){var b=document.querySelector('button.ignition');if(b){b.click();return 'started'}return 'waiting'})()";

    private WebView web;
    private LinearLayout ringPanel;
    private TextView reasonView;
    private Ringtone ringtone;
    private Vibrator vibrator;
    private String allowedHost = "";
    private boolean autoStart = false;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
            | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        immersive();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(1, 5, 10));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        web.setBackgroundColor(Color.rgb(1, 5, 10));
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                String host = Uri.parse(error.getUrl()).getHost();
                if (host != null && host.equals(allowedHost)) handler.proceed();
                else handler.cancel();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null && url.startsWith("data:")) return;
                retries = 0;
                if (autoStart) pressStart(0);
            }

            /**
             * The PC was asleep, restarting, or the Wi-Fi blinked. Show a calm
             * holding screen (never the address, which carries the key) and
             * keep trying, instead of stranding the user on an error page.
             */
            @Override
            public void onReceivedError(WebView view, android.webkit.WebResourceRequest req, android.webkit.WebResourceError err) {
                if (req == null || !req.isForMainFrame()) return;
                showOffline();
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                String host = request.getOrigin() == null ? null : request.getOrigin().getHost();
                if (host != null && host.equals(allowedHost)) {
                    runOnUiThread(() -> request.grant(request.getResources()));
                } else {
                    request.deny();
                }
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));

        ringPanel = buildRingPanel();
        root.addView(ringPanel, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);

        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        }
        handle(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handle(intent);
    }

    private void handle(Intent intent) {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String url = intent.getStringExtra("url");
        if (url != null && url.length() > 0) prefs.edit().putString("url", url).apply();
        // What the phone needs to start MINO on the PC by itself later (Waker).
        String pin = intent.getStringExtra("pin");
        String mac = intent.getStringExtra("mac");
        if (pin != null && pin.length() > 0) prefs.edit().putString("pin", pin).apply();
        if (mac != null && mac.length() > 0) prefs.edit().putString("mac", mac).apply();
        else url = prefs.getString("url", "");

        if (url.length() == 0) {
            ringPanel.setVisibility(View.VISIBLE);
            reasonView.setText("Ask MINO on your PC to \"call me\" once, and this app will connect.");
            return;
        }
        allowedHost = Uri.parse(url).getHost();
        currentUrl = url;
        boolean ring = intent.getBooleanExtra("ring", false);
        String reason = intent.getStringExtra("reason");

        if (ring) {
            autoStart = false;
            reasonView.setText(reason == null || reason.length() == 0 ? "MINO is calling" : reason);
            ringPanel.setVisibility(View.VISIBLE);
            startRinging();
            if (!showingMino()) web.loadUrl(url);
        } else {
            ringPanel.setVisibility(View.GONE);
            autoStart = true;
            if (!showingMino()) web.loadUrl(url);
            else pressStart(0);
        }
    }

    private String currentUrl = "";
    private int retries = 0;

    /** MINO's own page is already up (not an error or holding screen), so don't reload over a conversation. */
    private boolean showingMino() {
        String cur = web.getUrl();
        if (cur == null || cur.startsWith("data:") || cur.startsWith("about:")) return false;
        String host = Uri.parse(cur).getHost();
        return host != null && host.equals(allowedHost);
    }

    private void showOffline() {
        retries++;
        // MINO isn't answering on the PC: ring its doorbell once, then keep
        // retrying the page while it starts.
        if (retries == 1) Waker.wake(this, msg -> { });
        String html = "<html><body style='margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;"
            + "justify-content:center;background:#01050a;color:#5fe3ff;font-family:sans-serif;text-align:center'>"
            + "<div style='font-size:34px;letter-spacing:.35em;font-weight:bold'>M.I.N.O.</div>"
            + "<div style='margin-top:18px;color:#d8f8ff;font-size:17px'>Connecting to MINO&hellip;</div>"
            + "<div style='margin:14px 30px 0;color:#1d7d99;font-size:13px;line-height:1.6'>Make sure your PC is on, MINO is running,"
            + " and this phone is on the same Wi-Fi. Trying again automatically" + (retries > 1 ? " (" + retries + ")" : "") + ".</div>"
            + "</body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
        web.postDelayed(() -> { if (currentUrl.length() > 0) web.loadUrl(currentUrl); }, 4000);
    }

    /** INITIALISE, pressed for the user; retried while the page is still loading. */
    private void pressStart(final int attempt) {
        web.evaluateJavascript(START_JS, value -> {
            if (value != null && value.contains("waiting") && attempt < 40) {
                web.postDelayed(() -> pressStart(attempt + 1), 500);
            }
        });
    }

    private void answer() {
        stopRinging();
        ringPanel.setVisibility(View.GONE);
        autoStart = true;
        pressStart(0);
    }

    private void decline() {
        stopRinging();
        finishAndRemoveTask();
    }

    private void startRinging() {
        try {
            Uri tone = RingtoneManager.getActualDefaultRingtoneUri(this, RingtoneManager.TYPE_RINGTONE);
            if (tone == null) tone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            ringtone = RingtoneManager.getRingtone(this, tone);
            if (ringtone != null) {
                ringtone.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
                if (Build.VERSION.SDK_INT >= 28) ringtone.setLooping(true);
                ringtone.play();
            }
        } catch (Exception ignored) { }
        try {
            vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            if (vibrator != null) vibrator.vibrate(VibrationEffect.createWaveform(new long[]{0, 900, 600}, 0));
        } catch (Exception ignored) { }
        // Give up ringing after half a minute, like a missed call.
        ringPanel.postDelayed(() -> { if (ringPanel.getVisibility() == View.VISIBLE) stopRinging(); }, 30000);
    }

    private void stopRinging() {
        try { if (ringtone != null) ringtone.stop(); } catch (Exception ignored) { }
        try { if (vibrator != null) vibrator.cancel(); } catch (Exception ignored) { }
        ringtone = null;
    }

    private LinearLayout buildRingPanel() {
        int cyan = Color.rgb(95, 227, 255);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setBackgroundColor(Color.argb(235, 1, 8, 14));
        panel.setPadding(dp(32), dp(32), dp(32), dp(32));

        TextView title = new TextView(this);
        title.setText("M.I.N.O.");
        title.setTextColor(cyan);
        title.setTextSize(40);
        title.setLetterSpacing(0.35f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setGravity(Gravity.CENTER);
        panel.addView(title);

        TextView sub = new TextView(this);
        sub.setText("INCOMING CALL");
        sub.setTextColor(Color.rgb(29, 125, 153));
        sub.setTextSize(13);
        sub.setLetterSpacing(0.4f);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, dp(10), 0, dp(28));
        panel.addView(sub);

        reasonView = new TextView(this);
        reasonView.setTextColor(Color.rgb(216, 248, 255));
        reasonView.setTextSize(18);
        reasonView.setGravity(Gravity.CENTER);
        reasonView.setPadding(0, 0, 0, dp(64));
        panel.addView(reasonView);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER);
        row.addView(roundButton("DECLINE", Color.rgb(200, 50, 50), v -> decline()));
        View gap = new View(this);
        row.addView(gap, new LinearLayout.LayoutParams(dp(56), 1));
        row.addView(roundButton("ANSWER", Color.rgb(30, 170, 110), v -> answer()));
        panel.addView(row);
        panel.setVisibility(View.GONE);
        return panel;
    }

    private Button roundButton(String label, int color, View.OnClickListener onClick) {
        Button b = new Button(this);
        b.setText(label);
        b.setTextColor(Color.WHITE);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setLetterSpacing(0.15f);
        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.OVAL);
        bg.setColor(color);
        b.setBackground(bg);
        b.setOnClickListener(onClick);
        b.setLayoutParams(new LinearLayout.LayoutParams(dp(112), dp(112)));
        return b;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private void immersive() {
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) immersive();
    }

    @Override
    public void onBackPressed() {
        if (ringPanel.getVisibility() == View.VISIBLE) decline();
        else moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        stopRinging();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    // Keep the call audio on the loudspeaker path a voice chat expects.
    @Override
    protected void onResume() {
        super.onResume();
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
    }
}
