import UIKit
import Capacitor
import Network
import CoreLocation
import NetworkExtension

/// Browses the LAN for `_chromabay._tcp` with Network framework's NWBrowser, then resolves each
/// hit with NetService to get its `.local` host name and port.
///
/// NWBrowser rather than NetServiceBrowser: while Local Network access is pending (the first-run
/// prompt) or denied, NetServiceBrowser fails for good with -72000 (NSNetServicesUnknownError) and
/// never retries. NWBrowser instead waits (state `.waiting(PolicyDenied)`) and starts finding
/// devices by itself as soon as the user allows access.
@objc(BonjourDiscoveryPlugin)
public class BonjourDiscoveryPlugin: CAPPlugin, CAPBridgedPlugin, NetServiceDelegate {
    public let identifier = "BonjourDiscoveryPlugin"
    public let jsName = "BonjourDiscovery"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "startDiscovery", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopDiscovery", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDevices", returnType: CAPPluginReturnPromise)
    ]

    private static let serviceType = "_chromabay._tcp"
    private static let policyDenied = -65570 // kDNSServiceErr_PolicyDenied

    private var browser: NWBrowser?
    /// Watches for the phone leaving the LAN (WiFi off, airplane mode). Bonjour doesn't reliably
    /// report devices as gone when the interface drops, so they'd linger in the list.
    private var pathMonitor: NWPathMonitor?
    private var discovering = false
    private var services: [String: NetService] = [:]
    private var txtNames: [String: String] = [:]
    /// Play together, from the TXT record: id, grp (group, empty when off), role, lead (leader's id).
    private var txtGroups: [String: [String: String]] = [:]
    private static let groupKeys = ["id", "grp", "role", "lead"]
    private var devices: [String: [String: Any]] = [:]

    @objc func startDiscovery(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.discovering = true
            if self.pathMonitor == nil { self.startPathMonitor() }
            if self.browser == nil { self.startBrowser() }
            call.resolve()
        }
    }

    @objc func stopDiscovery(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.stop()
            call.resolve()
        }
    }

    @objc func getDevices(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["devices": self.serializedDevices()])
        }
    }

    private func startPathMonitor() {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self = self, self.discovering else { return }
            let onLAN = path.status == .satisfied
                && path.availableInterfaces.contains { $0.type == .wifi || $0.type == .wiredEthernet }
            if onLAN {
                if self.browser == nil { self.startBrowser() }
            } else {
                // Off the LAN: nothing on it can be reached, so drop what we found.
                self.cancelBrowsing()
            }
        }
        pathMonitor = monitor
        monitor.start(queue: .main)
    }

    private func startBrowser() {
        let params = NWParameters()
        params.includePeerToPeer = false
        let browser = NWBrowser(
            for: .bonjourWithTXTRecord(type: Self.serviceType, domain: "local."),
            using: params
        )
        browser.stateUpdateHandler = { [weak self, weak browser] state in
            guard let self = self, let browser = browser, self.browser === browser else { return }
            self.handle(state: state, of: browser)
        }
        browser.browseResultsChangedHandler = { [weak self, weak browser] results, _ in
            guard let self = self, let browser = browser, self.browser === browser else { return }
            self.update(results: results)
        }
        self.browser = browser
        browser.start(queue: .main)
    }

    private func handle(state: NWBrowser.State, of browser: NWBrowser) {
        switch state {
        case .ready:
            reportError("") // clear any earlier "waiting for permission" message
        case .waiting(let error):
            // Pending or denied Local Network permission. The browser stays alive and
            // recovers on its own once access is granted.
            reportError(message(for: error))
        case .failed(let error):
            // Terminal: drop the browser so the next startDiscovery builds a fresh one.
            browser.cancel()
            self.browser = nil
            reportError(message(for: error))
        default:
            break
        }
    }

    private func message(for error: NWError) -> String {
        if case .dns(let code) = error, Int(code) == Self.policyDenied {
            return "ChromaBay can't search your WiFi for devices. Turn on Local Network for ChromaBay in Settings › Privacy & Security › Local Network."
        }
        return "WiFi discovery failed (\(error.debugDescription))."
    }

    private func reportError(_ message: String) {
        notifyListeners("discoveryError", data: ["message": message])
    }

    private func update(results: Set<NWBrowser.Result>) {
        var seen = Set<String>()
        for result in results {
            guard case let .service(name, type, domain, _) = result.endpoint else { continue }
            let serviceKey = "\(name)|\(type)|\(domain)"
            seen.insert(serviceKey)
            if case let .bonjour(txt) = result.metadata, let txtName = txt["name"], !txtName.isEmpty {
                txtNames[serviceKey] = txtName
                if devices[serviceKey] != nil { devices[serviceKey]?["name"] = txtName }
            }
            if case let .bonjour(txt) = result.metadata {
                var g: [String: String] = [:]
                for k in Self.groupKeys { if let v = txt[k] { g[k] = v } }
                txtGroups[serviceKey] = g
                if devices[serviceKey] != nil { for (k, v) in g { devices[serviceKey]?[k] = v } }
            }
            if services[serviceKey] == nil {
                let service = NetService(domain: domain, type: type, name: name)
                service.delegate = self
                services[serviceKey] = service
                service.resolve(withTimeout: 5)
            }
        }
        for gone in Set(services.keys).subtracting(seen) {
            services.removeValue(forKey: gone)?.stop()
            devices.removeValue(forKey: gone)
            txtNames.removeValue(forKey: gone)
            txtGroups.removeValue(forKey: gone)
        }
        emitDevices()
    }

    /// The browse-result key a resolving NetService was filed under (by identity, since NetService
    /// may normalize the type/domain strings it was created with).
    private func key(for service: NetService) -> String? {
        services.first(where: { $0.value === service })?.key
    }

    private func stop() {
        discovering = false
        pathMonitor?.cancel()
        pathMonitor = nil
        cancelBrowsing()
    }

    /// Stop browsing and forget every device found so far (the browser restarts later).
    private func cancelBrowsing() {
        browser?.cancel()
        browser = nil
        for service in services.values {
            service.stop()
            service.delegate = nil
        }
        services.removeAll()
        txtNames.removeAll()
        txtGroups.removeAll()
        devices.removeAll()
        emitDevices()
    }

    private func serializedDevices() -> [[String: Any]] {
        devices.values.sorted {
            (($0["name"] as? String) ?? "").localizedCaseInsensitiveCompare(
                ($1["name"] as? String) ?? ""
            ) == .orderedAscending
        }
    }

    private func emitDevices() {
        notifyListeners("devicesChanged", data: ["devices": serializedDevices()])
    }

    private func displayName(for service: NetService, key serviceKey: String) -> String {
        if let name = txtNames[serviceKey] { return name }
        if let data = service.txtRecordData(), let name = Self.txtValue(data, key: "name"), !name.isEmpty {
            return name
        }
        return service.name
    }

    /// One value from raw TXT record data: length-prefixed "key=value" strings. Parsed by hand
    /// because NetService.dictionary(fromTXTRecord:) crashes the app on a key with no "="
    /// (it yields NSNull, which Swift can't bridge to Data), and firmware once sent those.
    private static func txtValue(_ data: Data, key: String) -> String? {
        let bytes = [UInt8](data)
        var i = 0
        while i < bytes.count {
            let len = Int(bytes[i])
            let start = i + 1, end = min(start + len, bytes.count)
            i = start + len
            guard start < end, let entry = String(bytes: bytes[start..<end], encoding: .utf8) else { continue }
            let parts = entry.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            if parts[0].lowercased() == key.lowercased() { return parts.count > 1 ? String(parts[1]) : "" }
        }
        return nil
    }

    public func netServiceDidResolveAddress(_ sender: NetService) {
        guard let serviceKey = key(for: sender), var host = sender.hostName else { return }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        guard !host.isEmpty else { return }

        var device: [String: Any] = [
            "name": displayName(for: sender, key: serviceKey),
            "host": host.lowercased(),
            "port": sender.port
        ]
        for (k, v) in txtGroups[serviceKey] ?? [:] { device[k] = v }
        devices[serviceKey] = device
        emitDevices()
    }

    public func netService(_ sender: NetService, didNotResolve errorDict: [String: NSNumber]) {
        // Retry while the service is still being advertised; stop() / removal drops it from
        // `services`, which ends the retries.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self, weak sender] in
            guard let self = self, let sender = sender, self.key(for: sender) != nil else { return }
            sender.resolve(withTimeout: 5)
        }
    }
}

/// The name (SSID) of the WiFi network the phone is on, to fill in a device's WiFi settings.
///
/// iOS only hands an app the current network's name if the app has the "Access WiFi
/// Information" entitlement AND location permission (an SSID can place you, so Apple treats
/// it as location). We ask for that permission only when the user taps the WiFi network field;
/// NSLocationWhenInUseUsageDescription says we want the network name and nothing else. With
/// "approximate" location iOS still won't give the name, so then we ask for precise location
/// once, for this session only (NSLocationTemporaryUsageDescriptionDictionary, key WifiName).
/// We never start location updates.
@objc(WifiSsidPlugin)
public class WifiSsidPlugin: CAPPlugin, CAPBridgedPlugin, CLLocationManagerDelegate {
    public let identifier = "WifiSsidPlugin"
    public let jsName = "WifiSsid"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "permission", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "currentSsid", returnType: CAPPluginReturnPromise)
    ]

    private var manager: CLLocationManager?
    private var waiting: [CAPPluginCall] = []

    private func locationManager() -> CLLocationManager {
        if let m = manager { return m }
        let m = CLLocationManager()
        m.delegate = self
        manager = m
        return m
    }

    private func stateName(_ s: CLAuthorizationStatus) -> String {
        switch s {
        case .notDetermined: return "prompt"
        case .authorizedWhenInUse, .authorizedAlways: return "granted"
        default: return "denied"
        }
    }

    /// "granted" | "prompt" | "denied", without asking.
    @objc func permission(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["state": self.stateName(self.locationManager().authorizationStatus)])
        }
    }

    /// Resolves { ssid: string | null, state }. Asks for permission first if it was never asked.
    @objc func currentSsid(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let m = self.locationManager()
            switch m.authorizationStatus {
            case .notDetermined:
                self.waiting.append(call)
                if self.waiting.count == 1 { m.requestWhenInUseAuthorization() }
            case .authorizedWhenInUse, .authorizedAlways:
                self.fetch(call)
            default:
                call.resolve(["ssid": NSNull(), "state": "denied"])
            }
        }
    }

    public func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
        let status = m.authorizationStatus
        if status == .notDetermined { return }
        let calls = waiting
        waiting = []
        for call in calls {
            if status == .authorizedWhenInUse || status == .authorizedAlways { fetch(call) }
            else { call.resolve(["ssid": NSNull(), "state": "denied"]) }
        }
    }

    private func fetch(_ call: CAPPluginCall) {
        let m = locationManager()
        let read = {
            NEHotspotNetwork.fetchCurrent { network in
                call.resolve(["ssid": network?.ssid ?? NSNull(), "state": "granted"])
            }
        }
        if m.accuracyAuthorization == .reducedAccuracy {
            m.requestTemporaryFullAccuracyAuthorization(withPurposeKey: "WifiName") { _ in read() }
        } else {
            read()
        }
    }
}

class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(BonjourDiscoveryPlugin())
        bridge?.registerPluginInstance(WifiSsidPlugin())
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Override point for customization after application launch.
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}
