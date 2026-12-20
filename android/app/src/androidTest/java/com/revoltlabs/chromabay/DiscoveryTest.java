package com.revoltlabs.chromabay;

import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.app.UiAutomation;
import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The phone advertises a ChromaBay the way the firmware does, and the app has to list it: the
 * whole path from NsdManager through BonjourDiscoveryPlugin to the Devices page. Run with
 * `./gradlew :app:connectedDebugAndroidTest` after `npm run build:dev && npx cap sync android`.
 */
@RunWith(AndroidJUnit4.class)
public class DiscoveryTest {

    @Test
    public void listsAnAdvertisedDevice() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        NsdManager nsd = (NsdManager) context.getSystemService(Context.NSD_SERVICE);

        // Bluetooth's permission dialog would otherwise cover the app.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            UiAutomation ui = InstrumentationRegistry.getInstrumentation().getUiAutomation();
            ui.grantRuntimePermission(context.getPackageName(), Manifest.permission.BLUETOOTH_SCAN);
            ui.grantRuntimePermission(context.getPackageName(), Manifest.permission.BLUETOOTH_CONNECT);
        }

        NsdServiceInfo info = new NsdServiceInfo();
        info.setServiceName("test-lights");
        info.setServiceType("_chromabay._tcp");
        info.setPort(8080);
        info.setAttribute("name", "Test Lights");

        CountDownLatch registered = new CountDownLatch(1);
        NsdManager.RegistrationListener listener = new NsdManager.RegistrationListener() {
            @Override
            public void onServiceRegistered(NsdServiceInfo service) {
                registered.countDown();
            }

            @Override
            public void onRegistrationFailed(NsdServiceInfo service, int code) {}

            @Override
            public void onServiceUnregistered(NsdServiceInfo service) {}

            @Override
            public void onUnregistrationFailed(NsdServiceInfo service, int code) {}
        };
        nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener);
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            assertTrue("the phone couldn't advertise the test device", registered.await(20, TimeUnit.SECONDS));
            long end = System.currentTimeMillis() + 40_000;
            String text = "";
            while (System.currentTimeMillis() < end) {
                text = pageText(app);
                if (text.contains("Test Lights") && text.contains("test-lights.local")) return;
                Thread.sleep(250);
            }
            throw new AssertionError("the app didn't list the advertised device. Page: " + text);
        } finally {
            nsd.unregisterService(listener);
        }
    }

    private static String pageText(ActivityScenario<MainActivity> app) throws InterruptedException {
        AtomicReference<String> text = new AtomicReference<>("");
        CountDownLatch done = new CountDownLatch(1);
        app.onActivity(activity -> {
            WebView page = activity.getBridge().getWebView();
            page.evaluateJavascript("document.body ? document.body.innerText : ''", value -> {
                text.set(value);
                done.countDown();
            });
        });
        done.await(5, TimeUnit.SECONDS);
        return text.get();
    }
}
