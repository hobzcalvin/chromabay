# Next App Store (native iOS) release

Native changes that are on `main` but not in any store build yet. A live update can't deliver
them: they need a new build (`npm run ship:ios`). `scripts/ios-release.sh` prints this file
when it starts. Clear an item once the build carrying it is live.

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

## Once it's live

- The Bonjour follow-up change that depends on the TXT fields above reaching users.
