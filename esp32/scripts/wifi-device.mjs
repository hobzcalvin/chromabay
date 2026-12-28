#!/usr/bin/env node
// Talk to a ChromaBay device over WiFi from the command line: for boards whose USB port is
// taken (a USB matrix), or that are built into something. Node 22+, no packages needed beyond
// the repo's own node_modules.
//
//   node esp32/scripts/wifi-device.mjs <host> info               device info
//   node esp32/scripts/wifi-device.mjs <host> diag               uptime, WiFi signal, recent events
//   node esp32/scripts/wifi-device.mjs <host> leds               LED strips, with their status
//   node esp32/scripts/wifi-device.mjs <host> brightness <0-255>  0 = LEDs off
//   node esp32/scripts/wifi-device.mjs <host> usb-matrix         make a USB matrix its one strip
//   node esp32/scripts/wifi-device.mjs <host> ota <firmware.bin> update it (unsigned build)
//
// One client at a time: disconnect the app first. The protocol is src/lib/wifiTransport.ts's.
import fs from 'node:fs';
import { encode, decode } from '@msgpack/msgpack';

const [host, cmd, file] = process.argv.slice(2);
if (!host || !cmd) { console.error('usage: wifi-device.mjs <host> info|diag|leds|brightness|usb-matrix|ota [value|firmware.bin]'); process.exit(2); }
// A characteristic's channel is the last byte of its UUID's first group (endpoints.h).
const CH = { INFO: 0xe7, OTA_CONTROL: 0xe8, OTA_DATA: 0xe9, OTA_STATUS: 0xea, LEDS_GET: 0xed, LEDS_SET: 0xee, BRIGHTNESS: 0xf1, DIAG: 0xff };
const WRITE = 0, READ = 1, VALUE = 2;

const ws = new WebSocket(`ws://${host}:8080`);
ws.binaryType = 'arraybuffer';
const waiting = new Map(); // channel -> [resolvers]
let onValue = () => {};
ws.onmessage = (e) => {
  const b = new Uint8Array(e.data);
  if (b[1] !== VALUE) return;
  const w = waiting.get(b[0])?.shift();
  if (w) w(b.slice(2)); else onValue(b[0], b.slice(2));
};
const die = (m) => { console.error(m); process.exit(1); };
let expectClose = false;
ws.onerror = () => expectClose || die(`can't reach ${host}:8080 (is the app connected to it?)`);
ws.onclose = () => { if (!expectClose) die('the device closed the connection'); };
await new Promise((r) => (ws.onopen = r));
const send = (ch, op, data = new Uint8Array()) => {
  const m = new Uint8Array(2 + data.length); m[0] = ch; m[1] = op; m.set(data, 2); ws.send(m);
};
const read = (ch) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`no answer on channel ${ch.toString(16)}`)), 5000);
  waiting.set(ch, [...(waiting.get(ch) ?? []), (v) => { clearTimeout(t); res(v); }]);
  send(ch, READ);
});
const text = (b) => new TextDecoder().decode(b);

if (cmd === 'info') console.log(text(await read(CH.INFO)));
else if (cmd === 'diag') console.log(JSON.parse(text(await read(CH.DIAG))));
else if (cmd === 'leds') console.log(decode(await read(CH.LEDS_GET)));
else if (cmd === 'brightness') {
  const v = Number(file);
  if (!Number.isInteger(v) || v < 0 || v > 255 || !file) die('brightness: 0 to 255');
  send(CH.BRIGHTNESS, WRITE, new Uint8Array([v]));
  await new Promise((r) => setTimeout(r, 500));
  console.log('brightness is now', JSON.parse(text(await read(CH.INFO))).bri);
} else if (cmd === 'usb-matrix') {
  const { gb } = decode(await read(CH.LEDS_GET));
  send(CH.LEDS_SET, WRITE, encode({ gb, strips: [{ cs: 75, pin: 0, clk: 0, num: 1024, co: 0, rmt: 0, w: 32, h: 32, ort: 0, gm: 100, wp: 0xffffff, de: false }] }));
  await new Promise((r) => setTimeout(r, 1500));
  console.log(decode(await read(CH.LEDS_GET)));
} else if (cmd === 'ota') {
  const img = new Uint8Array(fs.readFileSync(file));
  const t0 = Date.now(), CHUNK = 4096, WINDOW = 4;
  let sent = 0, acked = 0, shown = 0;
  await new Promise((done) => {
    const pump = () => {
      while (sent < img.length && sent - acked * CHUNK < WINDOW * CHUNK) { send(CH.OTA_DATA, WRITE, img.subarray(sent, sent + CHUNK)); sent += CHUNK; }
    };
    onValue = (ch, v) => {
      if (ch === CH.OTA_DATA) {
        acked++;
        const pct = Math.min(100, Math.floor((acked * CHUNK * 100) / img.length));
        if (pct >= shown + 20) { shown = pct - (pct % 20); console.log(`${shown}% ${((Date.now() - t0) / 1000).toFixed(1)} s`); }
        if (acked * CHUNK >= img.length) { onStatusOnly(); send(CH.OTA_CONTROL, WRITE, new TextEncoder().encode('END_OTA_UNSIGNED')); }
        else pump();
      } else if (ch === CH.OTA_STATUS) status(text(v));
    };
    const status = (s) => {
      console.log('device:', s);
      if (/SUCCESS/.test(s)) { expectClose = true; done(); }
      else if (/ERR|FAIL|REJECT|INVALID/i.test(s)) die('update failed');
    };
    const onStatusOnly = () => { onValue = (ch, v) => { if (ch === CH.OTA_STATUS) status(text(v)); }; };
    pump();
  });
}
expectClose = true;
ws.close();
setTimeout(() => process.exit(0), 200);
