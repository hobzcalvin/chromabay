package com.revoltlabs.chromabay;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * Browses the local network for `_chromabay._tcp`. The same plugin as iOS's
 * BonjourDiscoveryPlugin (ios/App/App/AppDelegate.swift); src/lib/bonjourDiscovery.ts calls both.
 *
 * Unlike iOS it also reports each device's IP address: not every Android version resolves
 * `.local` names, so the app connects by address while still knowing the device by its name.
 *
 * Everything here runs on the main thread.
 */
@CapacitorPlugin(name = "BonjourDiscovery")
public class BonjourDiscoveryPlugin extends Plugin {

    private static final String SERVICE_TYPE = "_chromabay._tcp";
    /** TXT fields passed through as they are: the device id and Play together's state. */
    private static final String[] GROUP_KEYS = { "id", "grp", "role", "lead" };
    private static final long RETRY_MS = 3000;
    private static final int MAX_ATTEMPTS = 5;
    private static final long PRUNE_MS = 8000;

    private final Handler main = new Handler(Looper.getMainLooper());
    private NsdManager nsd;
    private ConnectivityManager connectivity;
    /** Without it some phones' WiFi drops multicast, and with it the devices' answers. */
    private WifiManager.MulticastLock multicast;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final Set<Network> lans = new HashSet<>();

    private boolean discovering = false;
    private NsdManager.DiscoveryListener browser;

    /** Advertised right now, by service name. */
    private final Set<String> present = new HashSet<>();
    private final Map<String, JSObject> devices = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);

    /** NsdManager resolves one service at a time (a second call fails), so they queue. */
    private static class Pending {
        final NsdServiceInfo service;
        final int attempt;

        Pending(NsdServiceInfo service, int attempt) {
            this.service = service;
            this.attempt = attempt;
        }
    }

    private final ArrayDeque<Pending> queue = new ArrayDeque<>();
    private boolean resolving = false;

    @Override
    public void load() {
        nsd = (NsdManager) getContext().getSystemService(Context.NSD_SERVICE);
        connectivity = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wifi != null) {
            multicast = wifi.createMulticastLock("ChromaBay discovery");
            multicast.setReferenceCounted(false);
        }
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        main.post(() -> {
            discovering = true;
            watchNetworks();
            call.resolve();
        });
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) {
        main.post(() -> {
            stop();
            call.resolve();
        });
    }

    @PluginMethod
    public void getDevices(PluginCall call) {
        main.post(() -> call.resolve(payload()));
    }

    // Searching in the background would only cost battery; the list is rebuilt on return.
    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        main.post(this::stopBrowsing);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        main.post(this::startBrowsing);
    }

    @Override
    protected void handleOnDestroy() {
        stop();
        super.handleOnDestroy();
    }

    /** Browse only while on WiFi or Ethernet, and forget what was found on leaving it. */
    private void watchNetworks() {
        if (networkCallback != null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                main.post(() -> {
                    lans.add(network);
                    startBrowsing();
                });
            }

            @Override
            public void onLost(Network network) {
                main.post(() -> {
                    lans.remove(network);
                    if (lans.isEmpty()) {
                        stopBrowsing();
                        devices.clear();
                        emit();
                    }
                });
            }
        };
        // Doesn't ask for the INTERNET capability: a travel router or a device's hotspot has none.
        NetworkRequest request = new NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
            .build();
        connectivity.registerNetworkCallback(request, networkCallback);
    }

    private void startBrowsing() {
        if (!discovering || browser != null || lans.isEmpty()) return;
        NsdManager.DiscoveryListener listener = new NsdManager.DiscoveryListener() {
            private boolean current() {
                return browser == this;
            }

            @Override
            public void onDiscoveryStarted(String type) {
                main.post(() -> {
                    if (current()) reportError("");
                });
            }

            @Override
            public void onDiscoveryStopped(String type) {}

            @Override
            public void onStartDiscoveryFailed(String type, int code) {
                main.post(() -> {
                    if (!current()) return;
                    browser = null;
                    reportError("WiFi discovery failed (error " + code + ").");
                });
            }

            @Override
            public void onStopDiscoveryFailed(String type, int code) {}

            @Override
            public void onServiceFound(NsdServiceInfo service) {
                main.post(() -> {
                    if (!current()) return;
                    present.add(service.getServiceName());
                    queue.add(new Pending(service, 1));
                    resolveNext();
                });
            }

            @Override
            public void onServiceLost(NsdServiceInfo service) {
                main.post(() -> {
                    if (!current()) return;
                    present.remove(service.getServiceName());
                    if (devices.remove(service.getServiceName()) != null) emit();
                });
            }
        };
        browser = listener;
        if (multicast != null) multicast.acquire();
        nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener);
        // Devices found before the app was last in the background stay listed while they are
        // looked for again; drop the ones that didn't come back.
        main.postDelayed(
            () -> {
                if (browser == listener && devices.keySet().retainAll(present)) emit();
            },
            PRUNE_MS
        );
    }

    private void stopBrowsing() {
        queue.clear();
        present.clear();
        if (multicast != null && multicast.isHeld()) multicast.release();
        if (browser == null) return;
        NsdManager.DiscoveryListener listener = browser;
        browser = null;
        try {
            nsd.stopServiceDiscovery(listener);
        } catch (IllegalArgumentException e) {
            // It never finished starting; nothing to stop.
        }
    }

    private void stop() {
        discovering = false;
        stopBrowsing();
        if (networkCallback != null) {
            connectivity.unregisterNetworkCallback(networkCallback);
            networkCallback = null;
        }
        lans.clear();
        devices.clear();
    }

    @SuppressWarnings("deprecation") // the replacement needs Android 14
    private void resolveNext() {
        if (resolving) return;
        Pending next = queue.poll();
        if (next == null) return;
        if (!present.contains(next.service.getServiceName())) {
            resolveNext();
            return;
        }
        resolving = true;
        nsd.resolveService(
            next.service,
            new NsdManager.ResolveListener() {
                @Override
                public void onServiceResolved(NsdServiceInfo service) {
                    main.post(() -> {
                        resolving = false;
                        // It may have gone, or browsing stopped, while this was in flight.
                        if (present.contains(next.service.getServiceName())) add(next.service.getServiceName(), service);
                        resolveNext();
                    });
                }

                @Override
                public void onResolveFailed(NsdServiceInfo service, int code) {
                    main.post(() -> {
                        resolving = false;
                        if (next.attempt < MAX_ATTEMPTS) {
                            main.postDelayed(
                                () -> {
                                    queue.add(new Pending(next.service, next.attempt + 1));
                                    resolveNext();
                                },
                                RETRY_MS
                            );
                        }
                        resolveNext();
                    });
                }
            }
        );
    }

    @SuppressWarnings("deprecation")
    private void add(String serviceName, NsdServiceInfo service) {
        InetAddress address = service.getHost();
        if (address == null) return;
        String name = txt(service, "name");
        JSObject device = new JSObject();
        device.put("name", name == null || name.isEmpty() ? serviceName : name);
        // The firmware advertises under its own host name (ESPmDNS uses it as the instance name).
        device.put("host", serviceName.toLowerCase(java.util.Locale.ROOT) + ".local");
        // An IPv6 address would need brackets and a scope in a URL; the firmware is IPv4 only.
        if (address instanceof Inet4Address) device.put("address", address.getHostAddress());
        device.put("port", service.getPort());
        for (String key : GROUP_KEYS) {
            String value = txt(service, key);
            if (value != null) device.put(key, value);
        }
        devices.put(serviceName, device);
        emit();
    }

    /** A TXT value, "" for a key with none, or null for a missing key. */
    private static String txt(NsdServiceInfo service, String key) {
        Map<String, byte[]> all = service.getAttributes();
        if (!all.containsKey(key)) return null;
        byte[] value = all.get(key);
        return value == null ? "" : new String(value, StandardCharsets.UTF_8);
    }

    private JSObject payload() {
        JSArray list = new JSArray();
        for (JSObject device : devices.values()) list.put(device);
        return new JSObject().put("devices", list);
    }

    private void emit() {
        notifyListeners("devicesChanged", payload());
    }

    private void reportError(String message) {
        notifyListeners("discoveryError", new JSObject().put("message", message));
    }
}
