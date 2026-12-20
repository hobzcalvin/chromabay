# Android: build, test, release

The Android app is the same web app in a Capacitor shell (`android/`), plus two native plugins in
`android/app/src/main/java/com/revoltlabs/chromabay/` that match the iOS ones:

- `BonjourDiscoveryPlugin` finds devices on the local network. It also reports each device's IP
  address, and the app connects to that, because not every Android version resolves `.local`.
- `WifiSsidPlugin` fills in the phone's WiFi network name. It asks for location permission only
  when the user taps that field.

## Set up a Mac

```bash
brew install openjdk@21
brew install --cask android-commandlinetools
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export PATH=$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH
sdkmanager --licenses
sdkmanager "platform-tools" "emulator" "platforms;android-36" "build-tools;36.0.0" "system-images;android-36;google_apis_playstore;arm64-v8a"
avdmanager create avd -n chromabay -k "system-images;android-36;google_apis_playstore;arm64-v8a" -d pixel_8
```

## Run it

```bash
emulator -avd chromabay &
npm run android
```

The emulator shares the Mac's network, so it finds and connects to real ChromaBays over WiFi. It
can't reach real Bluetooth devices: Bluetooth needs a phone. Development builds are version 0.0.1
and don't take live updates.

Device discovery has an automated test, run on every emulator and phone that is connected. It
replaces the installed app:

```bash
npm run build:dev && npx cap sync android && (cd android && ./gradlew :app:connectedDebugAndroidTest)
```

An Android 11 emulator passes it but doesn't see real devices on the Mac's network; the Android 16
one does.

## Release

```bash
MARKETING_VERSION=1.3.0 npm run ship:android
```

This makes a signed `.aab`. Upload it in [Play Console](https://play.google.com/console) (a testing
track first). Web-only changes don't need this: the app takes the same live updates as iOS.

Only once a version is live, raise `version` in `package.json` to its MAJOR.MINOR if it is
higher, so live updates reach it. Keep the iOS and Android store versions on the same MAJOR.MINOR.

### The upload key

`~/.chromabay-android/upload.jks` signs uploads. `android/keystore.properties` (git-ignored) says
where it is and holds its password; there is a copy next to the key. **Back that folder up.** Google
holds the key users' installs are signed with (Play App Signing), so a lost upload key can be reset
in Play Console, but that takes days.

### App links

chromabay.app links (sign-in emails, shared patterns) open in the app if
`static/.well-known/assetlinks.json` lists the certificate the install was signed with. It has the
upload key's. **After the first upload, add Play's own**: Play Console → Protected with Play →
App signing → App signing key certificate → SHA-256. Until then Play installs open links in the
browser.

### Artwork

`node scripts/android-icons.mjs` remakes the launcher icons and `branding/play/icon-512.png` from
`branding/chromabay-icon.svg`.
