package il.co.gotcha.app;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import com.getcapacitor.BridgeActivity;
import il.co.gotcha.app.voice.GotchaVoicePlugin;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins must be registered BEFORE super.onCreate() builds the bridge.
        registerPlugin(NavigationPolicyPlugin.class);
        registerPlugin(GotchaVoicePlugin.class);
        super.onCreate(savedInstanceState);
        onCallIntent(getIntent());
        // The image button opens the gallery (GotchaWebChromeClient). Set here,
        // in onCreate, because it registers activity-result launchers.
        getBridge().getWebView().setWebChromeClient(new GotchaWebChromeClient(getBridge()));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        onCallIntent(intent);
    }

    /**
     * A ring's full-screen intent or its Answer opened the app: show it over the
     * lock screen and wake the screen, and hand an Answer to the call (13.12).
     */
    private void onCallIntent(Intent intent) {
        if (!GotchaVoicePlugin.isCallIntent(intent)) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        }
        GotchaVoicePlugin.handleIntent(getApplicationContext(), intent);
    }

    /*
     * Session persistence. The GOTCHA session is a cookie with an explicit expiry.
     * android.webkit.CookieManager keeps cookies in memory and writes them to disk
     * on its own schedule; Capacitor's bridge never calls flush() (it does only when
     * CapacitorCookies is enabled, which this app keeps off). Without a flush, a
     * login followed by a swipe-kill within that window loses the session. Flush
     * whenever the app leaves the foreground.
     */
    @Override
    public void onPause() {
        super.onPause();
        flushCookies();
    }

    @Override
    public void onStop() {
        super.onStop();
        flushCookies();
    }

    private static void flushCookies() {
        try {
            CookieManager.getInstance().flush();
        } catch (Exception ignored) {
            // No WebView provider (e.g. being updated): nothing to flush.
        }
    }
}
