# Google Play listing

Text and answers to paste into Play Console. Images are next to this file: `icon-512.png`,
`feature-1024x500.jpg`, `phone-*.jpg` (1080×1920).

- **App name:** ChromaBay
- **Category:** Art & Design · **Free**, no ads, no in-app purchases
- **Privacy policy:** https://chromabay.app/privacy/
- **Delete account URL:** https://chromabay.app/settings
- **Short description** (80 max): Design animated LED patterns and play them on your lights over Bluetooth or WiFi

## Full description

ChromaBay turns addressable LED strips into a canvas.

Build glowing, animated light with a visual node editor. Chain generators and effects, dial in the look, and watch it render live before it ever reaches your lights.

DESIGN
• Start from generators like rainbow, plasma, noise, fire, raindrops and moving blobs, then stack effects: blur, blend, glitch, mirror, tile, and video-style feedback for trails and tunnels.
• Automate any control to turn a still image into living motion.
• Want more? Write your own effects in a Code node.

PERFORM
• Play your lights live with big knobs and color wheels.

CONTROL YOUR HARDWARE
• Connect over Bluetooth or WiFi to ESP32 controllers running ChromaBay's free, open-source firmware, driving WS2812/NeoPixel and many other LEDs.
• Cycle through your patterns, in step across several devices.
• Set brightness and a daily on/off schedule, and update firmware over the air.

SHARE
• Browse a community gallery and make others' patterns your own.
• Share any pattern with a link.
• Sign in, if you like, to sync your patterns between devices.

No hardware yet? The whole editor and live preview work without any.

## Data safety

Encrypted in transit: yes. Users can ask for deletion: yes (in the app, or the URL above). Nothing is sold or shared for advertising.

| Data type | Collected | Why | Optional? |
|---|---|---|---|
| Email address | yes | account | yes, only with an account |
| User IDs | yes | account, gallery | yes |
| Name (display name) | yes | shown on published patterns | yes |
| Other user-generated content (patterns) | yes | sync, gallery | yes |
| App interactions (session recordings) | yes | fixing problems | no |
| Crash logs, diagnostics, other performance data | yes | fixing problems | no |
| Device or other IDs (LED controller id) | yes | fixing problems | no |
| Location | no | permission only reads the WiFi name, kept on the phone and the controller | |
| Photos, video, audio | no | camera and microphone are processed on the phone | |

Review these against `src/hooks.client.ts` (Sentry) if crash reporting changes.

## App access, content rating, audience

- App access: everything works without an account, so reviewers need no login.
- Users can publish content others see (gallery patterns): answer yes to user-generated content.
- Target age: 13 and over. The privacy policy says the app isn't for under-13s.

## Location permission, if asked

"To set up a controller's WiFi, the user taps the network field and ChromaBay fills in the name of the network the phone is on. Android exposes that name only with precise location permission. Location itself is never read, stored or sent. Foreground only."
