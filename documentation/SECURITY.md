# Device security

What stops someone else from using your device, or putting their own firmware on it, and what
doesn't.

## Who can do what

Device settings → Connection → Security → **Others can** (firmware feat ≥ 16, signed in). The first
change makes your account the device's owner. Each level includes the ones above it:

| Others can | |
|---|---|
| Nothing | Other apps get its name, id, chip and firmware version, and are dropped after 20 seconds |
| Play | Pick what's playing, cycle, brightness, a pattern's controls; see the stored patterns |
| Patterns | Add and remove stored patterns |
| Settings | Name, LEDs, layouts, WiFi, pins, everything on the settings tabs; problem reports |
| Everything | Signed firmware updates. No owner: this is how every device starts |

Only the owner can change the level, or update the firmware of a device that has an owner. Below
Settings, the WiFi network's name isn't shown either. Someone who may Play leaves the pattern they
last showed as the one the device starts with, as every app does.

**If you lose your login, you lose control of the device** until you remove its owner on the device
itself (below). A forgotten password can be reset by email; a deleted account can't.

## Firmware updates

| | Needs |
|---|---|
| Signed, the same version or newer | nobody at the device |
| Signed, older | someone at the device |
| Unsigned (WLED, your own build) | someone at the device |
| Over USB | the cable; nothing is checked |

This holds for every device, with or without an owner, and for the owner too. So a fresh device
doesn't take arbitrary firmware from whoever is in range: the device checks an ECDSA P-256 signature
over the whole image ([scripts/signing](../scripts/signing/README.md)), and the version, which is
part of what's signed. Older is refused because an old release may have a hole that a new one
closed. Images from before versions were marked count as older. Changing from an experimental build
back to a main build is a downgrade when the main build's number is lower.

This matters beyond the lights. Custom firmware can make an ESP32's radio do things it wasn't sold
for, and a board that's always powered is a good place to leave some. As far as we know that needs
firmware on the chip, so the defence is to control who can install it. The other cryptography in the
firmware is SHA-1 for the WebSocket handshake, which protects nothing.

## Being at the device: the override

One gesture proves it, and any of these is that gesture:

- **Power:** switch it on for a second or two and off again, twice, then switch it on a third time
  and leave it on. Staying on for 10 seconds starts the count again. Works on every device. The
  chip should see its RST (EN) button as the same thing, so three presses of that should do too;
  not yet tried on a board.
- **Its button:** hold it for 5 seconds until the lights flash, then let go. It can be held already
  when the power comes on, or pressed within 10 seconds.
- **BOOT on the board:** the same, but press it only after switching on. Held while the power comes
  on, it puts the chip in USB flashing mode instead. Not available if that pin does something else.

It opens the **override** for 10 minutes. By itself that changes nothing, so a flickering supply
does no harm. While it's open, an app can remove the owner or install older or unsigned firmware.
Removing the owner closes it.

What the lights say, whichever way:

| | |
|---|---|
| 2 white flashes | the second quick switch-on: once more |
| 3 white flashes | open (with a button: let go now) |
| a short white blink every 4 seconds | still open |
| 1 second of green | the owner was removed |

Removing the owner clears only that: patterns, settings and WiFi stay. Anyone who can reach the
device can do it. That's deliberate: they could also reflash it over USB.

## How it works

`esp32/src/security.h` on the device, `src/lib/ownerKey.ts` and `src/lib/deviceSecurity.ts` in the
app, `CHARACTERISTIC_UUID_SECURITY` in between (the format is in security.h).

- **One P-256 key pair per account.** The device stores only the public half, in NVS. Nothing
  secret crosses the link, and nothing in its flash lets you impersonate the owner.
- **Challenge and response.** Each connection gets a random 16-byte challenge. The app signs it with
  the operation, the device's id and the public key, so a signature can't be reused later, on
  another device, or for another operation.
- **One gate.** `Endpoints::setGate()` is asked before any handler runs, on Bluetooth and WiFi
  alike, with the access the endpoint's row takes to read and to write; a row that says nothing is
  the owner's alone. Notifications are held back the same way, and stored characteristic values are
  emptied between connections, because NimBLE answers long reads from them without calling us.
- **Changing the level or giving the device up is signed too**, and the level is part of what's
  signed.
- **Key sync.** The key is made at the first sign-in, not when it's first needed, so every signed-in
  app already has it and can use it offline. The table (`account_keys`) can be inserted into but
  not updated, and the app reads back what the cloud kept, so two apps can't end up with different
  keys. The app won't take a device until the cloud has confirmed the key. It's fetched again at
  sign-in, at start, when the app or network comes back, and when a device doesn't recognise it.
  Signing out removes the local copy.

## What it doesn't cover

- **The link isn't encrypted.** Someone listening nearby can see what's sent, including a WiFi
  password sent to the device over Bluetooth. Ownership is proved once per connection, not per
  message, so someone able to relay or take over a live connection could use it.
- **Apps on one computer share its Bluetooth link.** While the owner's app is connected, another tab
  or app there that connects to the same device joins that link, and has the owner's access until it
  closes (seen with two Chrome tabs on macOS). The device can't tell them apart.
- **A device without an owner can be taken by whoever gets there first.** The override undoes it.
- **An open override is open to anyone in range**, for its 10 minutes: they can remove the owner, or
  install firmware on a device without one. The blinking says so.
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
