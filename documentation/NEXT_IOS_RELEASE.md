# Next App Store (native iOS) release

Native changes that are on `main` but not in any store build yet. A live update can't deliver
them: they need a new build (`npm run ship:ios`). `scripts/ios-release.sh` prints this file
when it starts. Clear an item once the build carrying it is live.

**Status (2026-12-20):** 1.3.0, build 1797811775, is in App Store review and is released
automatically on approval. The Access WiFi Information capability is on. Once it is live,
move package.json to 1.3.x (the hot-update line) and clear the items below.

## Before building

- **Access WiFi Information capability.** The WiFi network name autofill (`WifiSsidPlugin` in
  `ios/App/App/AppDelegate.swift`) needs the `com.apple.developer.networking.wifi-info`
  entitlement, now in `ios/App/App/App.entitlements`. Turn on *Access WiFi Information* for
  the `com.revoltlabs.chromabay` App ID (developer.apple.com → Identifiers), or check that
  automatic signing did it. Without it, signing fails.
- Then test on a phone: Connection tab → WiFi → tap "WiFi network". The location prompt
  appears only then, with the "only reads the name of the WiFi network" text. An empty field
  fills in. If something else is typed, a "Use '…'" link appears. Choosing approximate
  location gets the one-time precise-location prompt.

## In this build

- WiFi network name autofill (above). Info.plist adds `NSLocationWhenInUseUsageDescription`
  and `NSLocationTemporaryUsageDescriptionDictionary` (key `WifiName`).
- The Bonjour plugin passes the TXT fields `id`, `grp`, `role` and `lead`. Only the nearby
  list's *Leading "Home"* line uses them, and the app works without them.
- The Bonjour plugin reads a TXT record's `name` itself instead of with
  `NetService.dictionary(fromTXTRecord:)`, which crashes the app on a key with no `=`. Firmware
  from 2026-12-19 sent `grp` and `lead` that way when empty, and the App Store app crashed on
  launch whenever such a device was on the phone's WiFi. Firmware now leaves empty keys out.

## After 1.3.0 (in the next build, not in 1.3.0)

- Minimum iOS 14.0 → 15.0 (Podfile and the project's `IPHONEOS_DEPLOYMENT_TARGET`). From April
  2027 Apple refuses uploads that target lower (ITMS-90068). iOS 14 phones stay on 1.3.0.
- Built with Xcode 27 / the iOS 27 SDK (`ios-release.yml` runs on the `xcode-27` runner), which
  Apple requires from April 2027 (ITMS-90725). 1.3.0 was built with the iOS 26.5 SDK.

## Once it's live

- The Bonjour follow-up change that depends on the TXT fields above reaching users.
