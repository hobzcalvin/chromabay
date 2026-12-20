package com.revoltlabs.chromabay;

import android.os.Bundle;
import android.view.View;
import androidx.core.graphics.Insets;
import androidx.core.splashscreen.SplashScreen;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        // App-local plugins must be registered before the bridge starts.
        registerPlugin(BonjourDiscoveryPlugin.class);
        registerPlugin(WifiSsidPlugin.class);
        super.onCreate(savedInstanceState);
        fitSystemBars();
    }

    /**
     * Keep the page clear of the status bar, navigation bar, camera cutout and keyboard.
     *
     * Android 15+ draws every app edge to edge, and older WebViews report
     * env(safe-area-inset-*) as 0, so the page's own CSS can't be relied on to make room.
     * Padding the WebView's container does the same thing on every version. The insets are
     * consumed, so a WebView that does support the CSS variables doesn't add them twice.
     */
    private void fitSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        // The bars sit on the (black) window background: light icons.
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);

        View content = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(content, (v, insets) -> {
            Insets i = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime()
            );
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);
    }
}
