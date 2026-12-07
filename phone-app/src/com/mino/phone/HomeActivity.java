package com.mino.phone;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Bundle;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * MINO as the phone's home screen: the same holographic globe as the PC
 * wallpaper, with the phone's apps orbiting it, drawn by a WebView from the
 * app's own assets, so it needs neither the PC nor the network.
 *
 * The page talks to Android through window.MinoHome: the app list (with
 * icons, sent back asynchronously because drawing ~150 icons takes a moment),
 * launching an app, opening MINO's voice screen, and battery / Wi-Fi status.
 */
public class HomeActivity extends Activity {
    private WebView web;
    private String appsJson = null;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(1, 5, 10));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Bridge(), "MinoHome");
        web.loadUrl("file:///android_asset/home/index.html");
        setContentView(web);

        // Installed or removed apps: refresh the list the page shows.
        IntentFilter f = new IntentFilter();
        f.addAction(Intent.ACTION_PACKAGE_ADDED);
        f.addAction(Intent.ACTION_PACKAGE_REMOVED);
        f.addDataScheme("package");
        registerReceiver(new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                appsJson = null;
                loadApps();
            }
        }, f);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.evaluateJavascript("window.onHome && window.onHome()", null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // Home pressed while already home: close any open drawer.
        if (web != null) web.evaluateJavascript("window.onHomePressed && window.onHomePressed()", null);
    }

    @Override
    public void onBackPressed() {
        if (web != null) web.evaluateJavascript("window.onBack && window.onBack()", null);
    }

    private void loadApps() {
        new Thread(() -> {
            if (appsJson == null) appsJson = buildApps();
            final String json = appsJson;
            runOnUiThread(() -> web.evaluateJavascript("window.onApps && window.onApps(" + json + ")", null));
        }).start();
    }

    private String buildApps() {
        PackageManager pm = getPackageManager();
        Intent main = new Intent(Intent.ACTION_MAIN);
        main.addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> list = new ArrayList<>(pm.queryIntentActivities(main, 0));
        Collections.sort(list, (a, b) -> String.valueOf(a.loadLabel(pm)).compareToIgnoreCase(String.valueOf(b.loadLabel(pm))));
        JSONArray out = new JSONArray();
        for (ResolveInfo r : list) {
            String pkg = r.activityInfo.packageName;
            if (pkg.equals(getPackageName())) continue;
            try {
                JSONObject o = new JSONObject();
                o.put("pkg", pkg);
                o.put("cls", r.activityInfo.name);
                o.put("label", String.valueOf(r.loadLabel(pm)));
                o.put("icon", iconData(r.loadIcon(pm)));
                out.put(o);
            } catch (Exception ignored) { }
        }
        return out.toString();
    }

    private static String iconData(Drawable d) {
        int size = 96;
        Bitmap b = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(b);
        d.setBounds(0, 0, size, size);
        d.draw(c);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        b.compress(Bitmap.CompressFormat.PNG, 100, bytes);
        return "data:image/png;base64," + Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP);
    }

    private class Bridge {
        @JavascriptInterface
        public void requestApps() {
            runOnUiThread(HomeActivity.this::loadApps);
        }

        @JavascriptInterface
        public void launch(String pkg, String cls) {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_MAIN);
                    i.addCategory(Intent.CATEGORY_LAUNCHER);
                    i.setClassName(pkg, cls);
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
                    startActivity(i);
                } catch (Exception e) {
                    Intent i = getPackageManager().getLaunchIntentForPackage(pkg);
                    if (i != null) startActivity(i);
                }
            });
        }

        @JavascriptInterface
        public void talk() {
            runOnUiThread(() -> {
                Intent i = new Intent(HomeActivity.this, MainActivity.class);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            });
        }

        @JavascriptInterface
        public void wakePc() {
            Waker.wake(HomeActivity.this, msg -> runOnUiThread(() ->
                web.evaluateJavascript("window.onPcWake && window.onPcWake(" + JSONObject.quote(msg) + ")", null)));
        }

        @JavascriptInterface
        public void openSettings() {
            runOnUiThread(() -> {
                Intent i = new Intent(android.provider.Settings.ACTION_HOME_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try { startActivity(i); } catch (Exception e) {
                    startActivity(new Intent(android.provider.Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                }
            });
        }

        @JavascriptInterface
        public String status() {
            try {
                JSONObject o = new JSONObject();
                Intent bat = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
                if (bat != null) {
                    int level = bat.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                    int scale = bat.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
                    int plugged = bat.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
                    o.put("battery", Math.round(level * 100f / scale));
                    o.put("charging", plugged != 0);
                }
                // Connectivity, not WifiManager: since Android 10 the Wi-Fi
                // details read as "not connected" without location permission.
                android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
                android.net.NetworkCapabilities caps = cm == null ? null : cm.getNetworkCapabilities(cm.getActiveNetwork());
                boolean wifi = caps != null && caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI);
                boolean cell = caps != null && caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR);
                o.put("wifi", wifi);
                o.put("cell", cell);
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                WifiInfo wi = wm == null ? null : wm.getConnectionInfo();
                int rssi = wi == null ? -127 : wi.getRssi();
                o.put("signal", wifi && rssi > -127 ? WifiManager.calculateSignalLevel(rssi, 5) : (wifi ? 3 : 0));
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }
    }
}
