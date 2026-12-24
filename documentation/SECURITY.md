# Device security

What stops someone else from using your device, or putting their own firmware on it, and what
doesn't.

## Firmware updates

- **From the app's Upgrade button:** signed. The device checks an ECDSA P-256 signature over the
  whole image before it boots it ([scripts/signing](../scripts/signing/README.md)).
- **From a file, including going back to WLED:** not signed. The app sends `END_OTA_UNSIGNED` and
  the device skips the check: WLED's images aren't signed with our key, and it's your hardware.
- **Over USB:** never checked.

So on a device that isn't secured, signatures catch a damaged or tampered download, but not a person
nearby: any app in Bluetooth range (or on the same WiFi) can ask for the unsigned kind. Securing the
device closes that. The other cryptography in the firmware is SHA-1 for the WebSocket handshake,
which protects nothing.

This matters beyond the lights. Custom firmware can make an ESP32's radio do things it wasn't sold
for, and a board that's always powered is a good place to leave some. As far as we know that needs
firmware on the chip, so the defence is to control who can install it.

## Securing a device

Device settings → Connection → Security → "Only my account" (firmware feat ≥ 16, signed in). After that, only apps
signed in to that account can control the device, read its settings or update it. Any other app that
connects gets its name, id, chip and firmware version, and is dropped after 20 seconds.

**If you lose your login, you lose control of the device** until you reset its owner on the device
itself (below). A forgotten password can be reset by email; a deleted account can't.

### Resetting the owner on the device

- **With a button:** within 10 seconds of the lights coming on, hold it until they flash (about 8
  seconds), then let go.
- **Without one (works on any device):** turn the power on for about 4 seconds, then off, six times
  in a row. Staying on for 10 seconds starts the count again.

The lights flash three times. Only the owner is cleared: patterns, settings and WiFi stay. Anyone
who can reach the button or the power switch can do this. That's deliberate: someone holding the
device can also reflash it over USB.

## How it works

`esp32/src/security.h` on the device, `src/lib/ownerKey.ts` and `src/lib/deviceSecurity.ts` in the
app, `CHARACTERISTIC_UUID_SECURITY` in between (the format is in security.h).

- **One P-256 key pair per account.** The device stores only the public half, in NVS. Nothing
  secret crosses the link, and nothing in its flash lets you impersonate the owner.
- **Challenge and response.** Each connection gets a random 16-byte challenge. The app signs it with
  the operation, the device's id and the public key, so a signature can't be reused later, on
  another device, or for another operation.
- **One gate.** `Endpoints::setGate()` is asked before any handler runs, on Bluetooth and WiFi
  alike, so new endpoints are closed by default. Notifications are held back too, and stored
  characteristic values are emptied between connections, because NimBLE answers long reads from
  them without calling us.
- **Key sync.** The key is made at the first sign-in, not when it's first needed, so every signed-in
  app already has it and can use it offline. The table (`account_keys`) can be inserted into but
  not updated, and the app reads back what the cloud kept, so two apps can't end up with different
  keys. The app won't secure a device until the cloud has confirmed the key. It's fetched again at
  sign-in, at start, when the app or network comes back, and when a device doesn't recognise it.
  Signing out removes the local copy.

## What it doesn't cover

- **The link isn't encrypted.** Someone listening nearby can see what's sent, including a WiFi
  password sent to the device over Bluetooth. Ownership is proved once per connection, not per
  message, so someone able to relay or take over a live connection could use it.
- **Unsecured devices can be claimed by whoever gets there first.** A reset on the device undoes it.
- **Streaming and Play together have no login.** Art-Net, sACN, DDP and Play together take pictures
  from anyone on the same WiFi while they're on, and Play together devices serve their LED layout
  there. They can't change settings or firmware.
- **Bluetooth adverts** still say what's playing, as a hash of the pattern's name, and the
  brightness.
- **Physical access wins.** There's no secure boot or flash encryption: USB can replace the
  firmware and read the flash, WiFi password included.
- **The private key is in our database**, readable only by its owner under row level security, but
  not end-to-end encrypted. Whoever runs the database could read it.

## Microphone and motion sensor

Sound never leaves the device, and neither do the values patterns react to. The app gets a coarse
version for setting the sensor up (`esp32/src/sensor_publish.h`): at most four readings a second
however often it asks, 16 loudness bands in 5 % steps, no dominant pitch; accelerations to 0.05 g,
rotation to 10°/s. Problem reports carry the microphone's settings and status, not its levels.
