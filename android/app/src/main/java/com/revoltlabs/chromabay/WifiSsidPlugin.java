package com.revoltlabs.chromabay;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONObject;

/**
 * The name (SSID) of the WiFi network the phone is on, to fill in a device's WiFi settings.
 * The same plugin as iOS's WifiSsidPlugin (ios/App/App/AppDelegate.swift); src/lib/wifiSsid.ts
 * calls both.
 *
 * Android, like iOS, treats the network name as location: it needs precise location permission,
 * and Location switched on. We ask only when the user taps the WiFi network field, and never
 * read a location. Without it the field is simply left for the user to type.
 */
@CapacitorPlugin(
    name = "WifiSsid",
    permissions = {
        // Android 12+ ignores a request for precise location that doesn't include approximate.
        @Permission(
            alias = "location",
            strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }
        )
    }
)
public class WifiSsidPlugin extends Plugin {

    private boolean granted() {
        return (
            ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
        );
    }

    private String state() {
        if (granted()) return "granted";
        return getPermissionState("location") == PermissionState.DENIED ? "denied" : "prompt";
    }

    /** "granted" | "prompt" | "denied", without asking. */
    @PluginMethod
    public void permission(PluginCall call) {
        call.resolve(new JSObject().put("state", state()));
    }

    /** Resolves { ssid: string | null, state }. Asks for permission first if it isn't granted. */
    @PluginMethod
    public void currentSsid(PluginCall call) {
        if (granted()) finish(call);
        else requestPermissionForAlias("location", call, "locationAnswered");
    }

    @PermissionCallback
    private void locationAnswered(PluginCall call) {
        finish(call);
    }

    private void finish(PluginCall call) {
        String ssid = granted() ? readSsid() : null;
        call.resolve(new JSObject().put("ssid", ssid == null ? JSONObject.NULL : ssid).put("state", granted() ? "granted" : "denied"));
    }

    // getConnectionInfo is deprecated in favour of a network callback, but is still how to read
    // the current network once; the callback gives the same WifiInfo.
    @SuppressWarnings("deprecation")
    private String readSsid() {
        WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        WifiInfo info = wifi == null ? null : wifi.getConnectionInfo();
        String ssid = info == null ? null : info.getSSID();
        // A readable name comes in double quotes; otherwise it's hex digits (not valid UTF-8) or
        // WifiManager.UNKNOWN_SSID (not on WiFi, or Location is switched off).
        if (ssid == null || ssid.length() < 3 || !ssid.startsWith("\"") || !ssid.endsWith("\"")) return null;
        return ssid.substring(1, ssid.length() - 1);
    }
}
