#!/usr/bin/env python3
"""Fail when a firmware image is bigger than the app slot it has to fit.

PlatformIO's "Flash: N%" line counts the program's sections, not the image the bootloader
loads (segment headers, padding, the appended hash), so it reads comfortably under 100% for an
image that does not fit. fwv0.1.180 shipped a C3 image 18 KB larger than its slot: the
bootloader refused it and the board reset forever.

usage: check_image_fits.py firmware.bin partitions.bin [--legacy-slot BYTES] [--margin BYTES]

partitions.bin is the binary table built with the image. Its smallest app slot is the limit.
--legacy-slot adds the slot size of devices still on an older table (the no-WiFi builds are
the OTA for those). --margin warns when the room left is below it.
"""
import argparse
import struct
import sys


def app_slots(table: bytes):
    slots = []
    for off in range(0, len(table) - 31, 32):
        entry = table[off:off + 32]
        if entry[:2] != b"\xaa\x50":
            break
        ptype, subtype = entry[2], entry[3]
        offset, size = struct.unpack_from("<II", entry, 4)
        name = entry[12:28].split(b"\0", 1)[0].decode(errors="replace")
        if ptype == 0:  # app
            slots.append((name, size))
    return slots


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("partitions")
    ap.add_argument("--legacy-slot", type=lambda s: int(s, 0), default=0)
    ap.add_argument("--margin", type=lambda s: int(s, 0), default=32 * 1024)
    a = ap.parse_args()

    size = len(open(a.image, "rb").read())
    slots = app_slots(open(a.partitions, "rb").read())
    if not slots:
        print(f"::error::{a.partitions} has no app partition")
        return 1
    limits = [(f"app slot '{n}'", s) for n, s in slots]
    if a.legacy_slot:
        limits.append(("legacy app slot", a.legacy_slot))
    name, limit = min(limits, key=lambda x: x[1])
    room = limit - size
    print(f"{a.image}: {size:,} bytes, {name} {limit:,} bytes, {room:,} bytes left")
    if room < 0:
        print(f"::error::{a.image} is {-room:,} bytes larger than its {name} ({limit:,} bytes). "
              "The bootloader would refuse it and the device would reset forever.")
        return 1
    if room < a.margin:
        print(f"::warning::{a.image} has only {room:,} bytes left in its {name}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
