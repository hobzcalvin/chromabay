# Next App Store (native iOS) release

Native changes that are on `main` but not in any store build yet. A live update can't deliver
them: they need a new build (`npm run ship:ios`). `scripts/ios-release.sh` prints this file
when it starts. Clear an item once the build carrying it is live.

The store has 1.3.0 (live 2026-12-21), so the next build is 1.4.0 or higher. Once it is live, move
package.json to its MAJOR.MINOR (the live-update line).

## In the next build

- Minimum iOS 14.0 → 15.0 (Podfile and the project's `IPHONEOS_DEPLOYMENT_TARGET`). From April
  2027 Apple refuses uploads that target lower (ITMS-90068). iOS 14 phones stay on 1.3.0.
- Built with Xcode 27 / the iOS 27 SDK (`ios-release.yml` runs on the `xcode-27` runner), which
  Apple requires from April 2027 (ITMS-90725). 1.3.0 was built with the iOS 26.5 SDK.

## Left over from 1.3.0

- Test the WiFi network name autofill on a phone: Connection tab → WiFi → tap "WiFi network".
  The location prompt appears only then. An empty field fills in; if something else is typed, a
  "Use '…'" link appears. Approximate location gets the one-time precise-location prompt.
- The Bonjour follow-up change that depends on the TXT fields `id`, `grp`, `role` and `lead`
  reaching users. 1.3.0 passes them; phones still on 1.2.0 don't have them.
