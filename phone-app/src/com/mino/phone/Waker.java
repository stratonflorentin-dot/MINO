package com.mino.phone;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.URL;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Starts MINO on the PC from the phone.
 *
 * Two knocks: a Wake-on-LAN packet (only helps if the PC is asleep and its
 * network card allows it), then an HTTPS request to the PC's waker
 * (bridge/waker.mjs), which launches the desktop app. The PC's certificate is
 * self-signed, so it is accepted only if its SHA-256 matches the one MINO
 * handed this phone (pinned), and the request carries the access key.
 * Everything comes from what MINO stored on its last call: address, key,
 * certificate fingerprint and the PC's MAC address.
 */
final class Waker {
    private Waker() { }

    interface Result { void done(String message); }

    static void wake(Context ctx, Result result) {
        new Thread(() -> result.done(wakeNow(ctx))).start();
    }

    private static String wakeNow(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences("mino", Context.MODE_PRIVATE);
        String url = p.getString("url", "");
        String pin = p.getString("pin", "").replace(":", "").toUpperCase();
        String mac = p.getString("mac", "");
        if (url.isEmpty()) return "Ask MINO on your PC to \"call me\" once, so this phone learns where it lives.";
        Uri u = Uri.parse(url);
        String host = u.getHost();
        String key = u.getQueryParameter("key");

        if (!mac.isEmpty()) sendMagicPacket(mac);

        if (key == null || key.isEmpty() || pin.isEmpty()) return "Sent a wake signal. For a full start, let MINO call this phone once from the PC.";
        try {
            TrustManager pinned = new X509TrustManager() {
                public void checkClientTrusted(X509Certificate[] c, String a) { }
                public void checkServerTrusted(X509Certificate[] chain, String a) throws java.security.cert.CertificateException {
                    try {
                        byte[] d = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                        StringBuilder hex = new StringBuilder();
                        for (byte b : d) hex.append(String.format("%02X", b));
                        if (!hex.toString().equals(pin)) throw new java.security.cert.CertificateException("not MINO's PC");
                    } catch (java.security.NoSuchAlgorithmException e) {
                        throw new java.security.cert.CertificateException(e);
                    }
                }
                public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            };
            SSLContext ssl = SSLContext.getInstance("TLS");
            ssl.init(null, new TrustManager[]{pinned}, null);
            HttpsURLConnection c = (HttpsURLConnection) new URL("https://" + host + ":5450/wake").openConnection();
            c.setSSLSocketFactory(ssl.getSocketFactory());
            c.setHostnameVerifier((h, s) -> h.equals(host));
            c.setConnectTimeout(5000);
            c.setReadTimeout(8000);
            c.setRequestMethod("POST");
            c.setRequestProperty("x-mino-key", key);
            c.setDoOutput(true);
            try (OutputStream o = c.getOutputStream()) { o.write(new byte[0]); }
            int code = c.getResponseCode();
            java.util.Scanner sc = new java.util.Scanner(code < 400 ? c.getInputStream() : c.getErrorStream()).useDelimiter("\\A");
            String body = sc.hasNext() ? sc.next() : "";
            if (code == 200 && body.contains("running")) return "MINO is already running on your PC.";
            if (code == 200) return "Starting MINO on your PC — give it about half a minute.";
            return "The PC refused the request (" + code + ").";
        } catch (Exception e) {
            return "Couldn't reach your PC. Is it switched on and on the same Wi-Fi?";
        }
    }

    private static void sendMagicPacket(String mac) {
        try {
            String[] parts = mac.split("[:-]");
            if (parts.length != 6) return;
            byte[] m = new byte[6];
            for (int i = 0; i < 6; i++) m[i] = (byte) Integer.parseInt(parts[i], 16);
            byte[] packet = new byte[6 + 16 * 6];
            for (int i = 0; i < 6; i++) packet[i] = (byte) 0xFF;
            for (int i = 6; i < packet.length; i += 6) System.arraycopy(m, 0, packet, i, 6);
            try (DatagramSocket s = new DatagramSocket()) {
                s.setBroadcast(true);
                s.send(new DatagramPacket(packet, packet.length, InetAddress.getByName("255.255.255.255"), 9));
            }
        } catch (Exception ignored) { }
    }
}
