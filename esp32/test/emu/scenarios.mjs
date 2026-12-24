// The firmware tests. Each scenario scripts one (or two) esp32sim runs and asserts on the
// console, the [ble] events and the decoded LED ring. See documentation/ESP32_EMULATOR.md.
//
// Times are emulated seconds from power-on. On the S3 emu build, setup() finishes at ~2.6 s
// (1.5 s of it is the R/G/B self-test), so scripts connect at 3.0.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, OUT_DIR, SERVICE_UUID, Script, build, check, checkHealthy, imageWithVersion, runEmu, symbolAddress, TestFailure } from './lib/emu.mjs';
import { p256 } from '@noble/curves/nist.js';
import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';
import { endpointTable, discovered, handlesByName, propsText, patternChunks, patternBytes, timestampSync, playlistSync, onePattern } from './lib/protocol.mjs';
import { onWire, scaledRgb, fmt, framesIn, mean, uniform, close, timeline, describeTimeline, wasmRender, RING_LEDS } from './lib/leds.mjs';

const S3 = 'esp32-s3-emu';
const C3 = 'esp32-c3-emu';
const CONNECT = 3.0;

// ---- Shared pieces -------------------------------------------------------------------------

const handleCache = new Map();

/**
 * Handles by endpoint name, from a discovery run of this build. A script is fixed before the
 * emulator starts, so handles are learnt once per build and reused; nothing is hard-coded.
 */
async function handles(env, chip = 's3') {
  if (handleCache.has(env)) return handleCache.get(env);
  const sc = new Script(chip).connect(CONNECT).discover(CONNECT + 0.1);
  const run = await runEmu({ name: `${env}-discovery`, chip, images: build(env), ble: true, script: sc, seconds: CONNECT + 1.5 });
  checkHealthy(run);
  check(run.bleOf('discovered').length === 1, 'GATT discovery never completed', run);
  const h = { run, found: discovered(run), byName: handlesByName(discovered(run)) };
  handleCache.set(env, h);
  return h;
}

function need(h, name) {
  const e = h.byName[name];
  if (!e) throw new TestFailure(`endpoint ${name} was not discovered (see the gatt scenario)`, h.run);
  return e;
}

/** Push a pattern the way the app does: one ATT write per chunk, queued in order. */
function pushPattern(sc, t, h, pattern, lib) {
  const ps = need(h, 'PATTERN_SYNC').handle;
  for (const c of patternChunks(pattern, { lib })) sc.write(t, ps, c);
}

const bootName = (run, boot = 0) => run.find(/^Device name: (.+)$/, boot)?.[1];
const consoleBrightness = (run, boot = 0) => +(run.find(/Global Brightness: (\d+)/, boot)?.[1] ?? NaN);

function adverts(run, t0, t1 = Infinity) { return run.bleOf('advert').filter((a) => a.t >= t0 && a.t < t1); }

function readsOf(run, handle, t0 = 0) { return run.bleOf('read').filter((r) => r.handle === handle && r.t >= t0); }

function oneRead(run, handle, t0, what) {
  const r = readsOf(run, handle, t0)[0];
  check(r, `no read reply for ${what} (handle 0x${handle.toString(16)}) after t=${t0}`, run);
  return r.value;
}

function json(run, buf, what) {
  try { return JSON.parse(buf.toString('utf8')); }
  catch (e) { throw new TestFailure(`${what} is not JSON (${e.message}): ${JSON.stringify(buf.toString('utf8'))}`, run); }
}

/** Expect one advertisement, carrying exactly one name, equal to `name`. */
function checkAdvertName(run, ads, name, why) {
  check(ads.length > 0, `${why}: the device did not re-advertise`, run);
  for (const a of ads) {
    check(a.services.includes(SERVICE_UUID), `${why}: advert at t=${a.t} lacks the ChromaBay service ${SERVICE_UUID}`, run);
    check(a.names.length === 1 && a.names[0] === name,
      () => `${why}: advert at t=${a.t} carries ${a.names.length} name(s) ${a.names.map((n) => JSON.stringify(n)).join(', ')}, ` +
            `expected exactly ${JSON.stringify(name)}. A second name with old bytes after a NUL is the NimBLE 1.4.3 ` +
            `scan-response bug (setName() leaves the scan response pointing at the old name) — see configureAdvertising() in main.cpp`, run);
  }
}

/** The ring's mean color per LED over [t0, t1), with enough frames to average dither out. */
function ringMean(run, t0, t1, what) {
  const fr = framesIn(run, t0, t1);
  check(fr.length >= 3, () => `${what}: only ${fr.length} LED frame(s) between t=${t0} and t=${t1} — is the strip updating?\n${describeTimeline(timeline(run, t0 - 1, t1 + 1))}`, run);
  return mean(fr);
}

function checkRing(run, got, want, tol, what, t0, t1) {
  const bad = got.map((c, i) => (close(c, want[i], tol) ? null : i)).filter((i) => i !== null);
  check(bad.length === 0, () => `${what}: ring LED(s) ${bad.join(',')} differ by more than ${tol}\n` +
    `  want ${want.map(fmt).join(' ')}\n  got  ${got.map(fmt).join(' ')}\n` +
    `ring between t=${t0 - 0.5} and ${t1 + 0.5}:\n${describeTimeline(timeline(run, t0 - 0.5, t1 + 0.5))}`, run);
}

// Patterns, as the app serializes them. `gradient` is static (no time input), so the device and
// the WASM preview must agree on every pixel regardless of clock.
const solid = (name, hue, sat = 255) =>
  onePattern(name, 'gradient', { start_hue: hue, end_hue: hue, start_sat: sat, end_sat: sat, start_val: 255, end_val: 255 });
const ramp = (name) =>
  onePattern(name, 'gradient', { angle: 0, start_hue: 0, end_hue: 255, start_sat: 255, end_sat: 160, start_val: 255, end_val: 40 });
const WIFI_SSID = 'chromabay-ci', WIFI_PASS = 'emulated-ap';

/** Art-Net OpDmx (Art-Net 4): "Art-Net\0", opcode 0x5000 LE, protocol 14, seq, physical, universe LE, length BE. */
function artnetDmx(universe, data) {
  const b = Buffer.alloc(18 + data.length);
  b.write('Art-Net\0', 0, 'latin1');
  b.writeUInt16LE(0x5000, 8); b.writeUInt16BE(14, 10);
  b.writeUInt16LE(universe, 14); b.writeUInt16BE(data.length, 16);
  Buffer.from(data).copy(b, 18);
  return b.toString('hex');
}
/** DDP data: flags V1 (|PUSH unless push is false), type RGB 8-bit, id 1 (default output), byte offset and length BE. */
function ddpPush(byteOffset, data, push = true) {
  const b = Buffer.alloc(10 + data.length);
  b[0] = push ? 0x41 : 0x40; b[2] = 0x0b; b[3] = 1;
  b.writeUInt32BE(byteOffset, 4); b.writeUInt16BE(data.length, 8);
  Buffer.from(data).copy(b, 10);
  return b.toString('hex');
}
/** A Play together beacon (play_together.h): 62 bytes, little-endian. */
function groupBeacon({ id, group = 'Home', term = 0, leaderId = id, score = 0, prefer = false, leading = false, pixels = 0, rev = 0, bri = 0, name = 'Peer' }) {
  const b = Buffer.alloc(62);
  b.write('CBGB', 0, 'latin1'); b[4] = 1; b[5] = (prefer ? 1 : 0) | (leading ? 2 : 0);
  const put48 = (o, v) => { for (let i = 0; i < 6; i++) b[o + i] = Number((BigInt(v) >> BigInt(8 * i)) & 0xffn); };
  let h = 2166136261;
  for (const c of group.toLowerCase()) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  put48(6, id); b.writeUInt32LE(h, 12); b.writeUInt32LE(term, 16); put48(20, leaderId); b.writeUInt32LE(score, 26);
  b.writeUInt16LE(pixels, 30); b.writeUInt32LE(rev, 32); b[36] = bri; b.write(name, 38, 24, 'latin1');
  return b.toString('hex');
}
function parseBeacon(buf) {
  const get48 = (o) => { let v = 0n; for (let i = 0; i < 6; i++) v |= BigInt(buf[o + i]) << BigInt(8 * i); return v; };
  return { prefer: !!(buf[5] & 1), leading: !!(buf[5] & 2), id: get48(6), term: buf.readUInt32LE(16), leaderId: get48(20),
           score: buf.readUInt32LE(26), pixels: buf.readUInt16LE(30), name: buf.subarray(38, 62).toString('latin1').replace(/\0.*$/, '') };
}
const STRIP = 64; // the default config's strip: 64 LEDs on the emu LED pin, rendered as 64x1

/** What the ring should show for a one-node pattern at brightness `bri`, per the WASM engine. */
async function expectedRing(pattern, bri) {
  const n = pattern.nodes[0];
  const px = await wasmRender(n.t, n.p, { width: STRIP, height: 1 });
  return px.slice(0, RING_LEDS).map((c) => onWire(scaledRgb(c, bri)));
}

// ---- Scenarios -----------------------------------------------------------------------------

export const scenarios = [
  {
    name: 'boot-smoke',
    what: 'S3 boots to "Setup complete" with no crash, advertises the ChromaBay service and ChromaBay_XXXX, accepts a connection',
    async run() {
      const sc = new Script().connect(CONNECT);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 5 });
      checkHealthy(run);
      check(run.has('Setup complete'), () => `never reached "Setup complete"\n${run.tail()}`, run);
      const name = bootName(run);
      check(/^ChromaBay_[0-9A-F]{4}$/.test(name ?? ''), `boot name ${JSON.stringify(name)} is not ChromaBay_XXXX`, run);
      const ads = adverts(run, 0);
      check(ads.length >= 1, 'the device never advertised', run);
      checkAdvertName(run, [ads[0]], name, 'boot advertisement');
      check(run.bleOf('connected').length === 1, 'the virtual central could not connect', run);
    },
  },

  {
    name: 'fresh-flash',
    what: 'blank flash: LittleFS formats and a default config is written; after a reboot, and again in a new emulator process from the dumped flash, it mounts without reformatting and the stored pattern still plays',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC');
      const keep = solid('EmuKeep', 96);
      const sc = new Script().connect(CONNECT).subscribe(CONNECT + 0.05, ps.ccc).write(CONNECT + 0.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, CONNECT + 0.2, h, keep, true);
      sc.reboot(6.0);
      const dump = path.join(OUT_DIR, `${this.name}.flash.bin`);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 10, flashOut: dump });
      checkHealthy(run, { expectedResets: 1 });
      check(run.resets[0].cause === 'RTC_SW_SYS_RESET', `unexpected reset cause ${run.resets[0].cause}`, run);

      for (const l of ['LittleFS mount failed — formatting', 'LittleFS formatted and mounted',
                       '[ConfigManager] No config file found. Creating default', '[ConfigManager] Default config file created successfully.',
                       '[ConfigManager] Configuration successfully loaded from /led_config.mpack', 'Setup complete']) {
        check(run.has(l, 0), `first boot on blank flash: missing "${l}"`, run);
      }
      const ack = run.bleOf('notify').find((n) => n.handle === ps.handle);
      check(ack && ack.value[0] === 0 && ack.value.subarray(1).toString() === 'EmuKeep',
        () => `no "stored" ack for the library push before the reboot (got ${ack ? ack.value.toString('hex') : 'nothing'})`, run);

      // The second boot is the one that guards "a core bump silently loses patterns" (platformio.ini).
      check(run.has('LittleFS mounted', 1), 'second boot: LittleFS did not mount', run);
      for (const l of ['LittleFS mount failed', 'formatting', 'No config file found', 'Using fallback LED configuration']) {
        check(!run.has(l, 1), `second boot: "${l}" — the flash written by the first boot was not readable, so saved patterns would be lost`, run);
      }
      check(run.has('[ConfigManager] Configuration successfully loaded from /led_config.mpack', 1), 'second boot: config not loaded', run);
      check(run.has(/\[PatternState @ boot\] libraryPatterns=1 /, 1), () => `second boot: the stored pattern is gone:\n${run.find(/\[PatternState @ boot\].*/, 1)?.[0]}`, run);
      // And it is what plays: the brightness (saved 1.5 s after the write) and the pattern both came back.
      const want = await expectedRing(keep, 255);
      const t = run.resets[0].t + 3.0;
      checkRing(run, ringMean(run, t, t + 0.6, 'after reboot'), want, 1.5, 'after the reboot the stored pattern should be playing', t, t + 0.6);

      // A cold start of the same flash in a NEW emulator process, from the image the first run
      // left behind (--flash-out): what a power cycle, or a USB flash of the same firmware, sees.
      const s3 = build(S3);
      const cold = await runEmu({ name: `${this.name}-cold`, images: { flashImage: dump, app: s3.app, elf: s3.elf }, ble: true, board: 'atech14', seconds: 4.2 });
      checkHealthy(cold);
      check(cold.has('LittleFS mounted', 0) && !cold.has('formatting', 0) && !cold.has('No config file found', 0),
        () => `cold boot of the dumped flash reformatted or lost the config:\n${cold.console(0).filter((l) => /LittleFS|ConfigManager/.test(l)).join('\n')}`, cold);
      check(cold.has(/\[PatternState @ boot\] libraryPatterns=1 /, 0), 'cold boot of the dumped flash: the stored pattern is gone', cold);
      // The first run ended within 10 s of its start, so this is a second quick power-on: two flashes first.
      check(whiteFlashes(cold, 2.5, 3.3).length === 2, () => `the second quick power-on should flash twice:\n${describeTimeline(timeline(cold, 2.5, 3.3))}`, cold);
      checkRing(cold, ringMean(cold, 3.4, 4.1, 'cold boot'), want, 1.5, 'cold boot of the dumped flash plays the stored pattern', 3.4, 4.1);
    },
  },

  {
    name: 'wled-migration',
    what: 'a board converted from WLED over the air still has WLED\'s LittleFS: ChromaBay mounts it without formatting, reports "wled":1 (feat 8), serves cfg.json and ledmap.json byte for byte over LAYOUT_GET, a long presets.json in parts, takes on WLED\'s WiFi without ever sending the password (feat 15), and retires the files on request so a reboot no longer offers them',
    async run() {
      // WLED's filesystem as an OTA conversion leaves it: WLED's files, nothing of ChromaBay's.
      const cfg = JSON.stringify({ rev: [1, 0], id: { name: 'Porch Lights' }, nw: { ins: [{ ssid: 'Home "2"', pskl: 11 }] }, ap: { ssid: 'WLED-AP' },
        hw: { led: { total: 64, ins: [{ start: 0, len: 64, pin: [8], order: 0, type: 22 }], matrix: { panels: [{ w: 8, h: 8, s: true }] } }, btn: { ins: [{ type: 2, pin: [0] }] } },
        light: { gc: { col: 2.8 } }, def: { bri: 77 }, pad: 'x'.repeat(1500) }); // > 8 BLE chunks
      // Longer than one 8 KB part.
      const presets = JSON.stringify({ 0: {}, 1: { n: 'Evening', on: true, bri: 128, seg: [{ start: 0, stop: 64, fx: 9 }], pad: 'y'.repeat(9000) } });
      const wsec = JSON.stringify({ nw: { ins: [{ psk: 'p"ss\\word1' }] }, ap: { psk: 'wled1234' } });
      const ledmap = JSON.stringify({ n: 'snake', width: 8, height: 8, map: Array.from({ length: 64 }, (_, i) => 63 - i) });
      const fsDir = path.join(OUT_DIR, `${this.name}.fs`);
      fs.rmSync(fsDir, { recursive: true, force: true });
      fs.mkdirSync(fsDir, { recursive: true });
      fs.writeFileSync(path.join(fsDir, 'cfg.json'), cfg);
      fs.writeFileSync(path.join(fsDir, 'ledmap.json'), ledmap);
      fs.writeFileSync(path.join(fsDir, 'presets.json'), presets);
      fs.writeFileSync(path.join(fsDir, 'wsec.json'), wsec);
      const part = fs.readFileSync(path.join(ROOT, 'esp32/partitions-8mb.csv'), 'utf8').split('\n')
        .map((l) => l.split(',').map((x) => x.trim())).find((r) => r[0] === 'spiffs');
      const fsOff = parseInt(part[3], 16), fsSize = parseInt(part[4], 16);
      const mk = process.env.MKLITTLEFS || path.join(process.env.HOME ?? '', '.platformio/packages/tool-mklittlefs/mklittlefs');
      check(fs.existsSync(mk), `no mklittlefs at ${mk} (pio pkg install -g --tool platformio/tool-mklittlefs, or set MKLITTLEFS)`);
      const img = path.join(OUT_DIR, `${this.name}.littlefs.bin`);
      const r = spawnSync(mk, ['-c', fsDir, '-b', '4096', '-p', '256', '-s', String(fsSize), img], { encoding: 'utf8' });
      check(r.status === 0, `mklittlefs failed: ${r.stderr || r.stdout}`);

      // A normal first boot gives a whole flash (bootloader, partition table, app); then its
      // filesystem region is swapped for WLED's.
      const s3 = build(S3);
      const base = path.join(OUT_DIR, `${this.name}.base.bin`);
      await runEmu({ name: `${this.name}-base`, images: s3, seconds: 3, flashOut: base });
      const flash = fs.readFileSync(base);
      fs.readFileSync(img).copy(flash, fsOff);
      const converted = path.join(OUT_DIR, `${this.name}.flash.bin`);
      fs.writeFileSync(converted, flash);

      const h = await handles(S3);
      const I = need(h, 'DEVICE_INFO').handle, L = need(h, 'LAYOUT_GET'), C = need(h, 'COMM_CONFIG').handle;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, L.ccc)
        .readLong(3.5, I)
        .write(3.6, L.handle, [0xf0]).write(4.6, L.handle, [0xf1])
        .write(5.2, L.handle, [0xfb, 0, 0]).write(6.6, L.handle, [0xfb, 0, 1]).write(6.9, L.handle, [0xfb, 1, 0])
        .write(7.1, L.handle, [0xfc]).write(7.4, L.handle, [0xfc]).readLong(7.6, C)
        .write(7.8, L.handle, [0xff])
        .readLong(8.2, I).reboot(8.6).connect(12.1).mtu(12.15, 517).readLong(12.6, I);
      const run = await runEmu({ name: this.name, images: { flashImage: converted, app: s3.app, elf: s3.elf }, ble: true, board: 'atech14', script: sc, seconds: 13.1 });
      checkHealthy(run, { expectedResets: 1 });
      check(run.has('LittleFS mounted', 0) && !run.has('formatting', 0),
        () => `WLED's filesystem was not mounted as is:\n${run.console(0).filter((l) => /LittleFS|WLED/.test(l)).join('\n')}`, run);
      check(run.has("[WLED] Found WLED's cfg.json", 0), 'the firmware did not notice WLED\'s cfg.json', run);

      const before = json(run, oneRead(run, I, 3.5, 'device info'), 'device info');
      check(before.feat >= 8 && before.wled === 1, () => `device info before import: ${JSON.stringify(before)}`, run);

      // Reassemble each answer: [u16 totalLen][u16 offset][bytes] frames, in arrival order.
      const frames = run.bleOf('notify').filter((n) => n.handle === L.handle);
      const answers = [];
      let cur = null;
      for (const f of frames) {
        const total = f.value.readUInt16LE(0), off = f.value.readUInt16LE(2);
        if (total === 0) { answers.push(Buffer.alloc(0)); continue; }
        if (!cur || off === 0) { cur = { buf: Buffer.alloc(total), got: 0 }; answers.push(cur); }
        f.value.copy(cur.buf, off, 4); cur.got += f.value.length - 4;
      }
      const text = (a) => (a && a.buf ? a.buf.toString('utf8') : '');
      check(answers.length === 8, `expected eight answers (cfg, ledmap, presets in two parts, no gaps file, WiFi twice, retire ack), got ${answers.length}`, run);
      check(answers[0].got === cfg.length && text(answers[0]) === cfg, () => `cfg.json came back as ${answers[0].got} bytes, differing from the ${cfg.length} on flash`, run);
      check(text(answers[1]) === ledmap, 'ledmap.json came back different', run);
      check(answers[2].got === 8192 && text(answers[2]) + text(answers[3]) === presets, () => `presets.json came back as ${answers[2].got} + ${answers[3].got} bytes, differing from the ${presets.length} on flash`, run);
      check(answers[4].length === 0, 'a file WLED never made was not answered with nothing', run);
      check(answers[5].buf?.[0] === 1 && answers[6].buf?.[0] === 0, 'WiFi: expected "kept", then "already set"', run);
      const comm = json(run, oneRead(run, C, 7.6, 'settings'), 'settings');
      check(comm.ssid === 'Home "2"' && !!comm.hasPass && comm.mode === 'ble', () => `settings after taking WLED's WiFi: ${JSON.stringify(comm)}`, run);
      check(!run.bleOf('notify').some((n) => n.value.includes('ss\\word1')) && !run.console(0).some((l) => l.includes('word1')), 'the WiFi password left the device', run);
      check(answers[7].length === 0, 'the retire request was not acknowledged with an empty answer', run);
      check(run.has('[WLED] Imported files retired', 0), 'the device did not log retiring the files', run);

      const after = json(run, oneRead(run, I, 8.2, 'device info after retiring'), 'device info');
      check(after.wled === undefined, `device info still offers WLED's files after retiring: ${JSON.stringify(after)}`, run);
      const rebooted = json(run, oneRead(run, I, 12.6, 'device info after reboot'), 'device info');
      check(rebooted.wled === undefined && !run.has("[WLED] Found WLED's cfg.json", 1), 'after a reboot WLED\'s files are offered again', run);
    },
  },

  {
    name: 'gatt',
    what: 'every endpoint in main.cpp\'s ENDPOINTS table is served, with the table\'s properties, and nothing else is',
    async run() {
      const h = await handles(S3);
      const run = h.run;
      const table = endpointTable();
      check(table.length === 32, `ENDPOINTS has ${table.length} rows; this test (and the notes) expect 32 — update both if that changed on purpose`, run);
      const ours = [...h.found.values()].filter((c) => c.service === SERVICE_UUID);
      const problems = [];
      // Two rows on one UUID share a Wi-Fi channel and NimBLE serves both, so a client sees whichever it finds first.
      const seen = new Map();
      for (const e of table) {
        if (seen.has(e.uuid)) problems.push(`${e.name} reuses ${seen.get(e.uuid)}'s UUID ${e.uuid}`);
        seen.set(e.uuid, e.name);
      }
      for (const e of table) {
        const d = h.found.get(e.uuid);
        if (!d) problems.push(`missing: ${e.name} ${e.uuid}`);
        else if (d.service !== SERVICE_UUID) problems.push(`${e.name} is outside the ChromaBay service (${d.service})`);
        else if (d.props !== e.props) problems.push(`${e.name}: table says ${propsText(e.props)}, device serves ${propsText(d.props)}`);
        if (d && (e.props & 0x30) && !d.ccc) problems.push(`${e.name} notifies but has no CCC descriptor to subscribe with`);
      }
      for (const c of ours) if (!table.some((e) => e.uuid === c.uuid)) problems.push(`extra characteristic ${c.uuid} (props ${propsText(c.props)}) not in ENDPOINTS`);
      check(problems.length === 0, () => `GATT table and ENDPOINTS disagree:\n  ${problems.join('\n  ')}`, run);
      check(ours.length === table.length, `served ${ours.length} characteristics, ENDPOINTS has ${table.length}`, run);
    },
  },

  {
    name: 'roundtrip',
    what: 'brightness, device name (incl. the short-rename advert regression), device info, comm config and button pin round-trip; name, brightness and button pin survive a reboot',
    async run() {
      const h = await handles(S3);
      const B = need(h, 'BRIGHTNESS').handle, N = need(h, 'DEVICE_NAME').handle, I = need(h, 'DEVICE_INFO').handle;
      const C = need(h, 'COMM_CONFIG').handle, P = need(h, 'BUTTON_PIN').handle;
      const RENAMES = [[4.2, 'EmuLight'], [4.8, 'Kitchen_Lamp_42'], [5.4, 'Lamp']]; // long→short, short→long, long→short
      const REBOOT = 7.5, RECONNECT = 11.5;
      const sc = new Script().connect(CONNECT)
        .read(3.1, B).write(3.2, B, [0x50]).read(3.4, B)
        .readLong(3.5, I).readLong(3.7, C)
        .write(3.8, P, '17').read(4.0, P);
      for (const [t, n] of RENAMES) sc.write(t, N, n).read(t + 0.4, N);
      sc.readLong(5.9, I).reboot(REBOOT).connect(RECONNECT).read(RECONNECT + 0.1, N).read(RECONNECT + 0.2, B).read(RECONNECT + 0.3, P);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: RECONNECT + 1 });
      checkHealthy(run, { expectedResets: 1 });
      const boot0 = bootName(run, 0);

      const bri = readsOf(run, B);
      check(bri.length === 3, `expected 3 brightness reads, got ${bri.length}`, run);
      check(bri[0].value[0] === 20, `default brightness read ${bri[0].value[0]}, expected 20 (the default config)`, run);
      check(bri[1].value[0] === 0x50, `brightness after writing 80 reads ${bri[1].value[0]}`, run);

      const info = json(run, oneRead(run, I, 3.5), 'device info');
      check(typeof info.fw_ver === 'string' && /^fwv\d/.test(info.fw_ver), `device info fw_ver ${JSON.stringify(info.fw_ver)}`, run);
      check(info.chip === 'esp32s3' && info.name === boot0 && Number.isInteger(info.feat),
        () => `device info fields: ${JSON.stringify(info)} (want chip esp32s3, name ${boot0}, integer feat)`, run);
      const comm = json(run, oneRead(run, C, 3.7), 'comm config');
      check(comm.mode === 'ble' && 'rtproto' in comm && 'rgbtest' in comm, () => `comm config: ${JSON.stringify(comm)}`, run);
      check(oneRead(run, P, 3.8).toString() === '17', 'button pin did not read back as 17', run);

      RENAMES.forEach(([t, n], i) => {
        check(oneRead(run, N, t).toString() === n, `name read after renaming to ${n}: ${oneRead(run, N, t).toString()}`, run);
        checkAdvertName(run, adverts(run, t, RENAMES[i + 1]?.[0] ?? REBOOT), n, `rename ${boot0 && i === 0 ? boot0 : RENAMES[i - 1][1]} → ${n}`);
      });
      const info2 = json(run, oneRead(run, I, 5.9), 'device info after renames');
      check(info2.name === 'Lamp', `device info name after rename: ${info2.name}`, run);

      // After the reboot: persisted, and advertised under the new name from the start.
      check(bootName(run, 1) === 'Lamp', `after reboot the device booted as ${bootName(run, 1)}`, run);
      check(consoleBrightness(run, 1) === 0x50, `after reboot brightness is ${consoleBrightness(run, 1)}, expected 80 (saved 1.5 s after the write)`, run);
      check(run.has('Button pin: 17', 1), 'button pin 17 not restored after reboot', run);
      checkAdvertName(run, adverts(run, REBOOT, RECONNECT), 'Lamp', 'advertising after reboot');
      check(oneRead(run, N, RECONNECT).toString() === 'Lamp', 'name read after reboot', run);
      check(oneRead(run, B, RECONNECT + 0.15)[0] === 0x50, 'brightness read after reboot', run);
      check(oneRead(run, P, RECONNECT + 0.25).toString() === '17', 'button pin read after reboot', run);
    },
  },

  {
    name: 'selftest',
    what: 'the power-on R, G, B test frames reach a dithered strip, in order, ~0.5 s each, then black (bug: they used to go out black)',
    async run() {
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', seconds: 3.2 });
      checkHealthy(run);
      const bri = consoleBrightness(run);
      check(bri === 20, `default config brightness ${bri}, expected 20`, run);
      check(run.has(/Settings: .*rgbtest=1/), 'the R/G/B test is off in the default settings — this scenario needs it on', run);
      // CRGB::Red, ::Green (FastLED's is 0x008000) and ::Blue, at the default brightness, as the wire carries them.
      const want = [['red', [255, 0, 0]], ['green', [0, 128, 0]], ['blue', [0, 0, 255]]].map(([n, c]) => [n, onWire(scaledRgb(c, bri))]);
      const tl = timeline(run, 0, 3.2);
      const lit = tl.filter((r) => r.uniform && r.uniform.some((v) => v > 0));
      const story = () => `ring during boot:\n${describeTimeline(tl)}`;
      check(lit.length >= 3, () => `expected 3 colored test frames, saw ${lit.length} — on a dithered strip they used to be overwritten with black\n${story()}`, run);
      want.forEach(([n, c], i) => {
        check(close(lit[i].uniform, c, 1), () => `test frame ${i + 1} should be ${n} = ${fmt(c)} on the wire, got ${fmt(lit[i].uniform)}\n${story()}`, run);
        const next = tl[tl.indexOf(lit[i]) + 1];
        const held = next ? next.t0 - lit[i].t0 : Infinity;
        check(held > 0.4 && held < 0.65, () => `test frame ${n} held ${held.toFixed(3)} s, expected ~0.5\n${story()}`, run);
      });
      const after = tl[tl.indexOf(lit[2]) + 1];
      check(after && after.uniform && after.uniform.every((v) => v === 0), () => `after the blue frame the ring should go black\n${story()}`, run);
    },
  },

  {
    name: 'pattern',
    what: 'a pattern pushed over BLE in the app\'s wire format (MessagePack, 20-byte chunks) plays, pixel for pixel what the app\'s WASM preview renders',
    async run() {
      const h = await handles(S3);
      const a = solid('EmuSolid', 32), b = ramp('EmuRamp');
      const sc = new Script().connect(CONNECT).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, a, false);
      pushPattern(sc, 5.2, h, b, false);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 7.2 });
      checkHealthy(run);
      check(!run.has('Failed to load pattern'), 'the device rejected a pushed pattern', run);
      checkRing(run, ringMean(run, 4.4, 5.0, 'solid'), await expectedRing(a, 255), 1.5, 'solid pattern vs WASM', 4.4, 5.0);
      checkRing(run, ringMean(run, 6.4, 7.0, 'ramp'), await expectedRing(b, 255), 1.5, 'gradient ramp vs WASM (first 12 of 64 pixels)', 6.4, 7.0);
    },
  },

  {
    name: 'pattern-heap',
    what: 'device info "ph" is the heap the current pattern holds (its operators and the buffers they take on their first frame): a Fluid pattern reports more than a solid one, and swapping back frees what it reported, so free heap + ph is what the app can count on for a different pattern',
    async run() {
      const h = await handles(S3);
      const I = need(h, 'DEVICE_INFO').handle;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, solid('EmuSmall', 32), false);
      sc.readLong(4.0, I);
      pushPattern(sc, 4.2, h, onePattern('EmuFluid', 'fluid', { rain: 1 }), false);
      sc.readLong(5.0, I);
      pushPattern(sc, 5.2, h, solid('EmuSmall2', 96), false);
      sc.readLong(6.0, I);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 6.4 });
      checkHealthy(run);
      const [small, fluid, back] = [4.0, 5.0, 6.0].map((t) => json(run, oneRead(run, I, t, 'device info'), 'device info'));
      check([small, fluid, back].every((i) => typeof i.ph === 'number'), () => `device info lacks "ph": ${JSON.stringify(small)}`, run);
      check(small.ph < 2048, () => `a one-node solid pattern holds ${small.ph} B`, run);
      check(fluid.ph > small.ph + 1024, () => `a Fluid pattern should hold more than a solid one: ${fluid.ph} vs ${small.ph}`, run);
      // What Fluid held comes back when it goes (within a few hundred bytes of other traffic).
      const freed = back.heap - fluid.heap, reported = fluid.ph - back.ph;
      check(Math.abs(freed - reported) < Math.max(512, reported * 0.2),
        () => `swapping Fluid out freed ${freed} B but it reported holding ${reported} B more than the solid pattern`, run);
    },
  },

  {
    name: 'pattern-sync',
    what: 'an animated pattern (start hue swept by a sawtooth automation) after a TIMESTAMP_SYNC: every frame the device shows is the WASM preview\'s frame at the synced clock, within one steady offset',
    async run() {
      const h = await handles(S3);
      const MOD = { s: 2, lo: 0, hi: 255, pr: 4, sd: 7 }; // SAWTOOTH 0..255 every 4 s
      const p = onePattern('EmuSweep', 'gradient', { start_hue: 0, end_hue: 160, start_sat: 255, end_sat: 255, start_val: 255, end_val: 255 });
      p.nodes[0].m = { start_hue: MOD };
      const TS = 4.0, FRAME_MS = 1000;   // synced clock = 1000 ms at the sync: hue 64 → 255 over the next 3 s
      const sc = new Script().connect(CONNECT).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, p, false);
      sc.write(TS, need(h, 'TIMESTAMP_SYNC').handle, timestampSync(FRAME_MS));
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 7.0 });
      checkHealthy(run);
      const tSync = run.bleOf('written').find((w) => w.handle === need(h, 'TIMESTAMP_SYNC').handle)?.t;
      check(tSync, 'timestamp write never completed', run);

      // One device frame = one run of dither sub-frames; its mean is what the renderer produced.
      const runs = [];
      for (const f of framesIn(run, tSync + 0.3, tSync + 2.8)) {
        const last = runs.at(-1);
        if (last && last.frames.at(-1).leds.every((c, i) => close(c, f.leds[i], 1))) last.frames.push(f);
        else runs.push({ t: f.t, frames: [f] });
      }
      check(runs.length >= 30, `only ${runs.length} distinct frames in 2.5 s of an animated pattern`, run);
      const cache = new Map();
      const render = async (ms) => {
        if (!cache.has(ms)) cache.set(ms, (await wasmRender('gradient', p.nodes[0].p, { width: STRIP, timestampMs: ms, mods: p.nodes[0].m })).slice(0, RING_LEDS).map(onWire));
        return cache.get(ms);
      };
      const offsets = [];
      for (const r of runs.slice(1, -1)) {          // first and last may be cut by the window
        const got = mean(r.frames);
        const clock = Math.round(FRAME_MS + (r.t - tSync) * 1000); // the synced clock when it went out
        let best = { err: Infinity, dt: 0 };
        for (let dt = -150; dt <= 20; dt++) {      // rendered a little before it is shown
          const want = await render(clock + dt);
          const err = Math.max(...got.flatMap((c, i) => c.map((v, k) => Math.abs(v - want[i][k]))));
          if (err < best.err) best = { err, dt };
        }
        check(best.err <= 2, () => `device frame at t=${r.t.toFixed(3)} (synced ${clock} ms) matches no WASM frame within 150 ms (best error ${best.err.toFixed(1)} at ${best.dt} ms):\n  got ${got.map(fmt).join(' ')}`, run);
        offsets.push(best.dt);
      }
      const spread = Math.max(...offsets) - Math.min(...offsets);
      check(spread <= 60, `frame-to-clock offset wanders by ${spread} ms (${Math.min(...offsets)}..${Math.max(...offsets)}); the device is not following the synced clock`, run);
    },
  },

  {
    name: 'brightness',
    what: 'changing brightness while a pattern plays scales the ring output (255 → 64 → 8 → 0)',
    async run() {
      const h = await handles(S3);
      const B = need(h, 'BRIGHTNESS').handle;
      const white = solid('EmuWhite', 0, 0);
      const sc = new Script().connect(CONNECT).write(3.1, B, [255]);
      pushPattern(sc, 3.2, h, white, false);
      const steps = [[255, 4.2], [64, 5.0], [8, 5.8], [0, 6.6]];
      for (const [v, t] of steps.slice(1)) sc.write(t, B, [v]);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 7.4 });
      checkHealthy(run);
      for (const [v, t] of steps) {
        if (v === 0) {
          // Off: the strip is sent black and then left alone — no frames needed to stay dark.
          const dark = (f) => f.leds.every((c) => c.every((x) => x === 0));
          const last = run.frames.at(-1);
          check(last.t >= t && dark(last) && framesIn(run, t + 0.1, Infinity).every(dark),
            () => `at brightness 0 the ring should go (and stay) black\n${describeTimeline(timeline(run, t - 0.5, Infinity))}`, run);
          continue;
        }
        const want = await expectedRing(white, v);
        checkRing(run, ringMean(run, t + 0.3, t + 0.7, `brightness ${v}`), want, 1, `at brightness ${v}`, t + 0.3, t + 0.7);
      }
    },
  },

  {
    name: 'playlist',
    what: 'two library patterns, a timestamp sync and a 2 s playlist: the ring alternates between them on real-time boundaries (the epoch in the sync, not the app\'s frame clock)',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC'), T = need(h, 'TIMESTAMP_SYNC').handle;
      const A = solid('Cycle_A', 0), B = solid('Cycle_B', 160);
      // The frame clock is deliberately out of step with real time: the cycle must follow the
      // epoch (1 s into a 2 s slot at the sync), whatever the app's page clock says.
      const TS = 5.0, FRAME_MS = 777, INTERVAL = 2000, EPOCH_INTO_SLOT = 1000;
      const EPOCH = Date.UTC(2026, 0, 1) + EPOCH_INTO_SLOT;
      const sc = new Script().connect(CONNECT).subscribe(3.05, ps.ccc).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, A, true);
      pushPattern(sc, 3.2, h, B, true);
      sc.write(TS, T, timestampSync(FRAME_MS, EPOCH)).write(TS + 0.1, need(h, 'PLAYLIST_SYNC').handle, playlistSync(true, INTERVAL, 0));
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 11.6 });
      checkHealthy(run);

      const acks = run.bleOf('notify').filter((n) => n.handle === ps.handle).map((n) => `${n.value[0]}:${n.value.subarray(1)}`);
      check(acks.join(' ') === '0:Cycle_A 0:Cycle_B', `library acks: ${acks.join(' ') || 'none'} (want 0:Cycle_A 0:Cycle_B)`, run);
      check(run.has(`Cycle control: ON, ${INTERVAL} ms`), 'the playlist write was not applied', run);
      const tSync = run.bleOf('written').find((w) => w.handle === T)?.t;
      check(tSync, 'timestamp write never completed', run);

      // index = (epoch ms / interval) % 2; Date.UTC(2026, 0, 1) is an even number of 2 s slots, so
      // A until the epoch reaches the next boundary (1 s after the sync), then B, A, B.
      const [ca, cb] = [(await expectedRing(A, 255))[0], (await expectedRing(B, 255))[0]];
      const tl = timeline(run, TS + 0.15, 11.6, 2).filter((r) => r.uniform);
      const story = () => `ring after the playlist started:\n${describeTimeline(timeline(run, TS + 0.15, 11.6, 2))}`;
      const which = (c) => (close(c, ca, 2) ? 'A' : close(c, cb, 2) ? 'B' : null);
      const seq = [];
      for (const r of tl) { const w = which(r.uniform); if (w && seq.at(-1)?.w !== w) seq.push({ w, t: r.t0 }); }
      check(seq.map((s) => s.w).join('') === 'ABAB', () => `expected the ring to go A ${fmt(ca)}, B ${fmt(cb)}, A, B; saw ${seq.map((s) => s.w).join('') || 'neither'}\n${story()}`, run);
      for (let i = 1; i <= 3; i++) {
        const at = tSync + (INTERVAL * i - EPOCH_INTO_SLOT) / 1000; // when real time crosses boundary i
        const got = seq[i].t;
        check(Math.abs(got - at) < 0.15,
          () => `switch ${i} at t=${got.toFixed(3)}, expected t=${at.toFixed(3)} (real-time boundary ${i})\n${story()}`, run);
      }
    },
  },

  {
    name: 'cycle-list',
    what: 'an app-sent cycle list (A, C, B) on a device holding only A and B: it steps A → (C missing: keeps A) → B on real-time boundaries, and device info reports the cycle and what\'s playing',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC'), T = need(h, 'TIMESTAMP_SYNC').handle, C = need(h, 'LIBRARY_CMD').handle, I = need(h, 'DEVICE_INFO').handle;
      const A = solid('List_A', 0), B = solid('List_B', 160);
      const TS = 5.0, INTERVAL = 2000, EPOCH = Date.UTC(2026, 0, 1) + 1000; // slot 0 (A) ends 1 s after the sync
      const body = Buffer.from(['List_A', 'List_C', 'List_B'].join('\n'));
      const chunk = (off, n) => { const b = Buffer.alloc(5 + n); b[0] = 2; b.writeUInt16LE(body.length, 1); b.writeUInt16LE(off, 3); body.copy(b, 5, off, off + n); return b; };
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, A, true);
      pushPattern(sc, 3.2, h, B, true);
      sc.awaitNotify(3.2, ps.handle, 2)
        .write(TS, T, timestampSync(1, EPOCH))
        .write(TS + 0.05, C, chunk(0, 8)).write(TS + 0.06, C, chunk(8, body.length - 8)) // two chunks
        .write(TS + 0.1, need(h, 'PLAYLIST_SYNC').handle, playlistSync(true, INTERVAL, 0))
        .readLong(TS + 0.5, I);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 11.0 });
      checkHealthy(run);
      check(run.has('Cycle list: 3 name(s)'), 'the cycle list was not applied', run);
      const info = json(run, oneRead(run, I, TS + 0.5), 'device info');
      check(info.feat >= 11 && info.cyc === 1 && info.cyci === INTERVAL && info.pat === 'List_A' && info.live === 0,
        () => `device info while cycling: ${JSON.stringify(info)}`, run);
      const tSync = run.bleOf('written').find((w) => w.handle === T)?.t;
      const [ca, cb] = [(await expectedRing(A, 255))[0], (await expectedRing(B, 255))[0]];
      const which = (c) => (close(c, ca, 2) ? 'A' : close(c, cb, 2) ? 'B' : null);
      const seq = [];
      for (const r of timeline(run, TS + 0.2, 11.0, 2).filter((r) => r.uniform)) { const w = which(r.uniform); if (w && seq.at(-1)?.w !== w) seq.push({ w, t: r.t0 }); }
      const story = () => `ring:\n${describeTimeline(timeline(run, TS + 0.2, 11.0, 2))}`;
      // Slots from the sync: A (to +1 s), C (+1..+3: not stored, A stays), B (+3..+5), A (+5..).
      check(seq.map((s) => s.w).join('') === 'ABA', () => `expected A, then A held through the missing C, then B, then A; saw ${seq.map((s) => s.w).join('')}\n${story()}`, run);
      check(Math.abs(seq[1].t - (tSync + 3)) < 0.15, () => `B started at t=${seq[1].t.toFixed(3)}, expected ${(tSync + 3).toFixed(3)}\n${story()}`, run);
      check(run.has("Cycle hold: 'List_C' is not stored here"), 'no hold logged for the missing pattern', run);
    },
  },

  {
    name: 'playing-state',
    what: 'a Live pattern: device info says what is playing and that it is Live only, LIBRARY_DUMP 0x01 sends back just that pattern, and the advertisement carries the brightness and its name hash (format 2)',
    async run() {
      const h = await handles(S3);
      const D = need(h, 'LIBRARY_DUMP'), I = need(h, 'DEVICE_INFO').handle;
      const live = solid('Live_Now', 90);
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, D.ccc);
      pushPattern(sc, 3.2, h, live, false);
      // A rename re-advertises at once (the emulator can't disconnect on the S3), and the new
      // advertisement must carry what's playing.
      sc.readLong(3.8, I).write(3.9, D.handle, [1]).write(5.0, need(h, 'DEVICE_NAME').handle, Buffer.from('Lamp'));
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 6.5 });
      checkHealthy(run);
      const info = json(run, oneRead(run, I, 3.8), 'device info');
      check(info.pat === 'Live_Now' && info.live === 1 && info.cyc === 0, () => `device info: ${JSON.stringify(info)}`, run);
      const frames = run.bleOf('notify').filter((n) => n.handle === D.handle).map((n) => n.value);
      check(frames.length >= 2 && frames.at(-1)[0] === 0xff, () => `current-pattern dump: ${frames.length} frames, no sentinel`, run);
      const total = frames[0].readUInt16LE(1);
      const buf = Buffer.alloc(total);
      for (const f of frames.slice(0, -1)) { check(f[0] === 0, `current-pattern dump sent index ${f[0]}`, run); f.copy(buf, f.readUInt16LE(3), 5); }
      check(Buffer.from(patternBytes(live, false)).equals(buf), () => `dumped current pattern differs:\n  sent ${Buffer.from(patternBytes(live, false)).toString('hex')}\n  got  ${buf.toString('hex')}`, run);
      // FNV-1a 32 of the name, as the app computes it (advertState.ts).
      let hash = 2166136261;
      for (const b of Buffer.from('Live_Now')) { hash ^= b; hash = Math.imul(hash, 16777619) >>> 0; }
      // Format 2: [len 9][0xff][company 0xffff][format][flags][brightness][hash, low 24 bits].
      const want = Buffer.alloc(10);
      want[0] = 9; want[1] = 0xff; want.writeUInt16LE(0xffff, 2); want[4] = 2; want[5] = 2; want[6] = info.bri;
      want.writeUIntLE(hash & 0xffffff, 7, 3);
      const ads = adverts(run, 5.0);
      check(ads.length > 0, 'no advertisement after the rename', run);
      check(ads.at(-1).data.includes(want.toString('hex')), () => `advert ${ads.at(-1).data} lacks manufacturer data ${want.toString('hex')} (format 2, Live, brightness ${info.bri}, hash of Live_Now)`, run);
      check(ads.at(-1).services.includes(SERVICE_UUID), 'advert lost the service UUID', run);
    },
  },

  {
    name: 'button-cycle',
    what: 'the button (GPIO42 on the S3) while cycling: a double click moves the cycle on one pattern and keeps cycling; a long press turns cycling off; each notifies BUTTON_EVENT',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC'), T = need(h, 'TIMESTAMP_SYNC').handle, E = need(h, 'BUTTON_EVENT'), I = need(h, 'DEVICE_INFO').handle;
      const A = solid('Btn_A', 0), B = solid('Btn_B', 160);
      const PIN = 'gpio 42';
      const sc = new Script().at(0.5, `${PIN} 1`).connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).subscribe(3.1, E.ccc)
        .write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, A, true);
      pushPattern(sc, 3.2, h, B, true);
      sc.awaitNotify(3.2, ps.handle, 2)
        .write(5.0, T, timestampSync(1, Date.UTC(2026, 0, 1) + 1000))                 // slot 0 of a 60 s cycle: A
        .write(5.1, need(h, 'PLAYLIST_SYNC').handle, playlistSync(true, 60000, 0))
        .at(6.0, `${PIN} 0`).at(6.06, `${PIN} 1`).at(6.16, `${PIN} 0`).at(6.22, `${PIN} 1`) // double click
        .at(7.5, `${PIN} 0`).at(8.6, `${PIN} 1`)                                          // long press
        .readLong(9.0, I);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 9.5 });
      checkHealthy(run);
      check(run.has('Button pin: 42'), 'the S3 build did not set up its default button on GPIO42', run);
      const events = run.bleOf('notify').filter((n) => n.handle === E.handle).map((n) => n.value.toString('utf8'));
      check(events.join(' ') === 'next cycle', `BUTTON_EVENT notifications: ${events.join(' ') || 'none'} (want "next cycle")`, run);
      const [ca, cb] = [(await expectedRing(A, 255))[0], (await expectedRing(B, 255))[0]];
      const story = () => `ring:\n${describeTimeline(timeline(run, 5.0, 9.5, 2))}`;
      checkRing(run, ringMean(run, 5.5, 5.9, 'before the double click'), Array(RING_LEDS).fill(ca), 2, 'cycling, before the button (A)', 5.5, 5.9);
      checkRing(run, ringMean(run, 6.6, 7.4, 'after the double click'), Array(RING_LEDS).fill(cb), 2, 'after a double click while cycling (B)', 6.6, 7.4);
      check(run.has('Button: long press -> cycling OFF'), () => `the long press did not turn cycling off\n${story()}`, run);
      const info = json(run, oneRead(run, I, 9.0), 'device info');
      check(info.cyc === 0 && info.pat === 'Btn_B', () => `device info after the long press: ${JSON.stringify(info)}`, run);
      check(!run.has('Button: brightness'), 'a click was also taken as a single click (brightness step)', run);
    },
  },

  {
    name: 'library-dump',
    what: 'patterns stored over PATTERN_SYNC come back byte for byte from LIBRARY_DUMP (MTU 517, the app\'s [idx][total][offset] reassembly, done sentinel)',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC'), D = need(h, 'LIBRARY_DUMP');
      const pats = [solid('Dump_A', 10), ramp('Dump_B'), solid('Dump_C', 200, 90)];
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).subscribe(3.1, D.ccc);
      for (const p of pats) pushPattern(sc, 3.2, h, p, true);
      sc.awaitNotify(3.2, ps.handle, pats.length).write(3.2, D.handle, [0]);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 8 });
      checkHealthy(run);
      const frames = run.bleOf('notify').filter((n) => n.handle === D.handle).map((n) => n.value);
      check(frames.length && frames.at(-1)[0] === 0xff, () => `no done sentinel from LIBRARY_DUMP (${frames.length} frames)`, run);
      const bufs = new Map();
      for (const f of frames.slice(0, -1)) {
        const idx = f[0], total = f.readUInt16LE(1), off = f.readUInt16LE(3);
        if (!bufs.has(idx)) bufs.set(idx, { buf: Buffer.alloc(total), got: 0 });
        const e = bufs.get(idx);
        f.copy(e.buf, off, 5);
        e.got += f.length - 5;
      }
      check(bufs.size === pats.length, `dump returned ${bufs.size} patterns, ${pats.length} were stored`, run);
      const want = new Map(pats.map((p) => [p.meta.name, Buffer.from(patternBytes(p, true))]));
      for (const [idx, e] of bufs) {
        check(e.got === e.buf.length, `pattern ${idx}: ${e.got} of ${e.buf.length} bytes arrived`, run);
        const got = msgpackDecode(e.buf);
        const w = want.get(got?.meta?.name);
        check(w, `dump returned an unknown pattern ${JSON.stringify(got?.meta)}`, run);
        check(w.equals(e.buf), () => `pattern ${got.meta.name} differs from what was pushed:\n  sent ${w.toString('hex')}\n  got  ${e.buf.toString('hex')}`, run);
      }
      check(run.has(`[LibDump] sent ${pats.length}/${pats.length} patterns`), 'the device did not report the whole dump sent', run);
    },
  },

  {
    name: 'library-cmd-queue',
    what: 'three LIBRARY_CMD deletes written back to back (before the loop runs) are all applied, in order: none overwrites another',
    async run() {
      const h = await handles(S3);
      const ps = need(h, 'PATTERN_SYNC'), D = need(h, 'LIBRARY_DUMP'), C = need(h, 'LIBRARY_CMD').handle;
      const pats = ['Q_A', 'Q_B', 'Q_C', 'Q_D'].map((n, i) => solid(n, 40 * i));
      const del = (name) => Buffer.concat([Buffer.from([1]), Buffer.from(name)]);
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).subscribe(3.1, D.ccc);
      for (const p of pats) pushPattern(sc, 3.2, h, p, true);
      sc.awaitNotify(3.2, ps.handle, pats.length)
        .write(3.3, C, del('Q_A')).write(3.3, C, del('Q_C')).write(3.3, C, del('Q_D'))
        .write(3.8, D.handle, [0]);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 6 });
      checkHealthy(run);
      const deletes = run.console().map((l) => l.slice(l.indexOf('Library delete'))).filter((l) => l.startsWith('Library delete'));
      check(deletes.join(' | ') === "Library delete 'Q_A' — 3 remaining | Library delete 'Q_C' — 2 remaining | Library delete 'Q_D' — 1 remaining",
        () => `deletes applied: ${deletes.join(' | ') || 'none'}`, run);
      check(run.has('[LibDump] sent 1/1 patterns'), 'the library does not hold exactly the one pattern left', run);
    },
  },

  {
    name: 'stream',
    what: 'over Wi-Fi (esp32sim\'s virtual AP), Art-Net and DDP frames reach a dithered strip as raw values scaled by global brightness, a DDP frame split over two packets shows only once its PUSH arrives (never half old, half new), then the pattern resumes after the stream timeout (bug 1, streaming half)',
    async run() {
      const h = await handles(S3);
      const BRI = 128;
      const shown = solid('EmuStreamBase', 96);
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [BRI]);
      pushPattern(sc, 3.2, h, shown, false); // becomes the boot pattern once saved, so it plays on the Wi-Fi boot
      // After the brightness (1.5 s settle) and the pattern (2 s debounce) are saved, switch transport: the device reboots
      // into Wi-Fi mode and joins the virtual AP given by --wifi below.
      sc.write(6.0, need(h, 'COMM_CONFIG').handle, msgpackEncode({ mode: 'wifi', ssid: WIFI_SSID, pass: WIFI_PASS, rtproto: 5, rtto: 2 }));
      const art = Array.from({ length: RING_LEDS }, (_, i) => [20 * i + 10, 250 - 20 * i, (37 * i) & 0xff]);
      const ddp = Array.from({ length: 6 }, (_, i) => [200, 30 * i, 255 - 40 * i]);
      const T_ART = 11.0, T_DDP = 12.0, DDP_AT = 4;
      sc.at(T_ART, `udp 6454 ${artnetDmx(0, art.flat())}`);
      sc.at(T_DDP, `udp 4048 ${ddpPush(DDP_AT * 3, ddp.flat())}`);
      // One frame in two packets, 0.4 s apart: the first without PUSH must wait for the second.
      // The sender set PUSH at T_DDP, so it is in sync mode; the device holds an unfinished
      // frame up to 0.5 s.
      const T_SPLIT = 12.6, T_PUSH = 13.0;
      const splitA = [[255, 0, 0], [255, 0, 0], [255, 0, 0]], splitB = [[0, 0, 255], [0, 0, 255], [0, 0, 255]];
      sc.at(T_SPLIT, `udp 4048 ${ddpPush(0, splitA.flat(), false)}`);
      sc.at(T_PUSH, `udp 4048 ${ddpPush(3 * 3, splitB.flat())}`);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 16.6,
                                 extra: ['--wifi', `ssid=${WIFI_SSID},psk=${WIFI_PASS}`] });
      checkHealthy(run, { expectedResets: 1 });
      for (const l of ['[WiFi] connected: 10.0.2.15', 'Transport: WiFi/TCP', '[RtStream] started proto=5']) {
        check(run.has(l, 1), () => `Wi-Fi boot: missing "${l}"\n${run.console(1).slice(-25).join('\n')}`, run);
      }
      check(!run.has('could not receive data'), 'the stream loop polled a UDP socket it never opened (EBADF on every pass)', run);
      check(consoleBrightness(run, 1) === BRI, `Wi-Fi boot brightness ${consoleBrightness(run, 1)}, expected ${BRI}`, run);
      const wire = (c) => onWire(scaledRgb(c, BRI));
      checkRing(run, ringMean(run, T_ART + 0.2, T_ART + 0.8, 'Art-Net'), art.map(wire), 1, 'Art-Net frame (raw x brightness, no gamma)', T_ART + 0.2, T_ART + 0.8);
      const afterDdp = art.map((c, i) => (i >= DDP_AT && i < DDP_AT + ddp.length ? ddp[i - DDP_AT] : c));
      checkRing(run, ringMean(run, T_DDP + 0.2, T_DDP + 0.55, 'DDP'), afterDdp.map(wire), 1, `DDP frame at pixel ${DDP_AT}`, T_DDP + 0.2, T_DDP + 0.55);
      checkRing(run, ringMean(run, T_SPLIT + 0.05, T_SPLIT + 0.35, 'half a DDP frame'), afterDdp.map(wire), 1,
                'the first packet of a split DDP frame stays hidden until its PUSH', T_SPLIT + 0.05, T_SPLIT + 0.35);
      const afterSplit = afterDdp.map((c, i) => (i < 3 ? splitA[i] : i < 6 ? splitB[i - 3] : c));
      checkRing(run, ringMean(run, T_PUSH + 0.2, T_PUSH + 0.8, 'the whole DDP frame'), afterSplit.map(wire), 1,
                'both packets of the split frame show together at PUSH', T_PUSH + 0.2, T_PUSH + 0.8);
      // Before the stream, and rtto = 2 s after its last packet, the boot pattern plays.
      const pattern = await expectedRing(shown, BRI);
      checkRing(run, ringMean(run, T_ART - 1.0, T_ART - 0.2, 'before the stream'), pattern, 1.5, 'the boot pattern before streaming', T_ART - 1.0, T_ART - 0.2);
      checkRing(run, ringMean(run, T_PUSH + 2.6, T_PUSH + 3.2, 'after the stream timeout'), pattern, 1.5, 'the pattern is back 2 s after the stream stops', T_PUSH + 2.6, T_PUSH + 3.2);
    },
  },

  {
    name: 'net-strip',
    what: 'network strips send their pixels over Wi-Fi: DDP with PUSH on the last packet, Art-Net one universe per 170 pixels plus ArtSync, both at the rendered colour times brightness; the target and protocol survive the reboot into Wi-Fi mode; on Bluetooth they stay silent and say so',
    async run() {
      const h = await handles(S3);
      const SET = need(h, 'LED_CONFIG_SET').handle, GET = need(h, 'LED_CONFIG_GET').handle;
      const BRI = 128, GW = '10.0.2.2';
      const wired = { cs: 22, pin: 8, num: STRIP, co: 2, rmt: 0, w: STRIP, h: 1, ort: 0, gm: 100, wp: 0xffffff, de: false };
      const net = (o) => ({ co: 0, rmt: 0, h: 1, ort: 0, gm: 100, wp: 0xffffff, de: false, pin: 0, ...o });
      const DDP_N = 20, ART_N = 200, DDP_OFF = 7, ART_UNI = 3;
      const cfg = { gb: BRI, strips: [
        wired,
        net({ cs: 70, num: DDP_N, w: DDP_N, host: GW, noff: DDP_OFF }),            // DDP, default port
        net({ cs: 71, num: ART_N, w: ART_N, host: GW, port: 6454, noff: ART_UNI }), // Art-Net, two universes
      ] };
      const shown = solid('EmuNetRed', 0);
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [BRI]);
      pushPattern(sc, 3.2, h, shown, false);
      sc.write(3.6, SET, msgpackEncode(cfg)).readLong(4.6, GET);
      sc.write(6.0, need(h, 'COMM_CONFIG').handle, msgpackEncode({ mode: 'wifi', ssid: WIFI_SSID, pass: WIFI_PASS }));
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 13,
                                 extra: ['--wifi', `ssid=${WIFI_SSID},psk=${WIFI_PASS}`] });
      checkHealthy(run, { expectedResets: 1 });

      // On Bluetooth: saved and read back, with a status that says there is no Wi-Fi to send on.
      const got = msgpackDecode(oneRead(run, GET, 4.6, 'LED config on Bluetooth'));
      const s = got.strips || [];
      check(s.length === 3 && s[1].host === GW && s[1].noff === DDP_OFF && s[2].port === 6454 && s[2].noff === ART_UNI,
        () => `LED config read back: ${JSON.stringify(s)}`, run);
      check(s[1].drv === 'net' && s[1].nst === 'nolink', () => `network strip on a Bluetooth boot: drv=${s[1].drv} nst=${s[1].nst}`, run);
      check(!run.udp.some((u) => u.t < 6.0), 'a network strip sent packets on a Bluetooth boot', run);

      // On Wi-Fi: the renderer's frame goes out on both.
      check(run.has('Transport: WiFi/TCP', 1), 'no Wi-Fi boot', run);
      const want = await wasmRender(shown.nodes[0].t, shown.nodes[0].p, { width: DDP_N, height: 1 });
      const scaled = want.map((c) => scaledRgb(c, BRI));
      const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);

      const ddp = run.udp.filter((u) => u.port === 4048);
      check(ddp.length > 20, `only ${ddp.length} DDP packets on Wi-Fi`, run);
      const d = ddp[ddp.length - 1].bytes;
      check((d[0] & 0xc1) === 0x41 && d[2] === 0x0b && d[3] === 1, () => `DDP header ${d.subarray(0, 10).toString('hex')}: want v1|PUSH, RGB8, id 1`, run);
      check(d.readUInt32BE(4) === DDP_OFF * 3 && d.readUInt16BE(8) === DDP_N * 3 && d.length === 10 + DDP_N * 3,
        () => `DDP offset ${d.readUInt32BE(4)} length ${d.readUInt16BE(8)}; want ${DDP_OFF * 3} / ${DDP_N * 3}`, run);
      for (let i = 0; i < DDP_N; i++) {
        const px = [d[10 + i * 3], d[11 + i * 3], d[12 + i * 3]];
        check(close(px, scaled[i]), () => `DDP pixel ${i} ${px}; want ${scaled[i]} (rendered x brightness ${BRI})`, run);
      }

      const art = run.udp.filter((u) => u.port === 6454 && u.bytes.subarray(0, 8).toString('latin1') === 'Art-Net\0');
      const dmx = art.filter((u) => u.bytes.readUInt16LE(8) === 0x5000);
      const sync = art.filter((u) => u.bytes.readUInt16LE(8) === 0x5200);
      check(dmx.length > 20 && sync.length > 10, `Art-Net: ${dmx.length} OpDmx, ${sync.length} OpSync`, run);
      const lastSync = sync[sync.length - 1].t;
      const frame = dmx.filter((u) => u.t <= lastSync).slice(-2);
      const unis = frame.map((u) => u.bytes.readUInt16LE(14));
      const lens = frame.map((u) => u.bytes.readUInt16BE(16));
      check(unis[0] === ART_UNI && unis[1] === ART_UNI + 1 && lens[0] === 510 && lens[1] === (ART_N - 170) * 3,
        () => `Art-Net frame universes ${unis} lengths ${lens}; want ${ART_UNI},${ART_UNI + 1} and 510,${(ART_N - 170) * 3}`, run);
      const red = scaledRgb([255, 0, 0], BRI);
      const first = [...frame[0].bytes.subarray(18, 21)];
      check(close(first, scaled[0]) || close(first, red), () => `Art-Net first pixel ${first}; want about ${scaled[0]}`, run);
    },
  },

  {
    name: 'net-budget',
    what: 'networked strips share a send budget: over 4,000 pixels at 40 fps they all drop to 30 frames a second, together (the same frames), and the read-back says so',
    async run() {
      const h = await handles(S3);
      const SET = need(h, 'LED_CONFIG_SET').handle, GET = need(h, 'LED_CONFIG_GET').handle;
      const GW = '10.0.2.2';
      const net = (o) => ({ co: 0, rmt: 0, h: 1, ort: 0, gm: 100, wp: 0xffffff, de: false, pin: 0, cs: 70, host: GW, noff: 0, ...o });
      const SMALL = 20, BIG = 4600; // 4,620 px: x40 is over 160,000 px/s, x30 is under
      const cfg = { gb: 255, strips: [
        { cs: 22, pin: 8, num: STRIP, co: 2, rmt: 0, w: STRIP, h: 1, ort: 0, gm: 100, wp: 0xffffff, de: false },
        net({ num: SMALL, w: SMALL }),
        net({ num: BIG, w: BIG, port: 4050 }),
      ] };
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, solid('EmuBudget', 160), false);
      sc.write(3.6, SET, msgpackEncode(cfg)).readLong(4.6, GET);
      sc.write(6.0, need(h, 'COMM_CONFIG').handle, msgpackEncode({ mode: 'wifi', ssid: WIFI_SSID, pass: WIFI_PASS }));
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 14,
                                 extra: ['--wifi', `ssid=${WIFI_SSID},psk=${WIFI_PASS}`] });
      checkHealthy(run, { expectedResets: 1 });
      const got = msgpackDecode(oneRead(run, GET, 4.6, 'LED config'));
      check(got.strips?.[1]?.nfps === 30 && got.strips?.[2]?.nfps === 30, () => `read-back nfps: ${got.strips?.map((x) => x.nfps)}; want 30`, run);

      const T0 = 10, T1 = 14;
      const small = run.udp.filter((u) => u.port === 4048 && u.t >= T0 && u.t < T1);
      const bigPush = run.udp.filter((u) => u.port === 4050 && u.t >= T0 && u.t < T1 && (u.bytes[0] & 0x01));
      const fps = small.length / (T1 - T0);
      check(fps > 20 && fps <= 31, `the small strip sent ${fps.toFixed(1)} frames/s; want about 30 (held to the budget)`, run);
      check(Math.abs(bigPush.length - small.length) <= 1, `the strips sent different frames: ${small.length} small, ${bigPush.length} big`, run);
    },
  },

  {
    name: 'mixed-shapes',
    what: 'a matrix and a long line together: render buffers fit the largest single strip, not the widest times the tallest, so every strip runs; a networked strip too big for memory is held and reported "nomem" while the rest keep going',
    async run() {
      const h = await handles(S3);
      const SET = need(h, 'LED_CONFIG_SET').handle, GET = need(h, 'LED_CONFIG_GET').handle;
      const net = (o) => ({ co: 0, rmt: 0, ort: 0, gm: 100, wp: 0xffffff, de: false, pin: 0, cs: 70, host: '10.0.2.2', noff: 0, ...o });
      const own = { cs: 22, pin: 8, num: STRIP, co: 2, rmt: 0, w: STRIP, h: 1, ort: 0, gm: 100, wp: 0xffffff, de: false };
      const matrix = net({ num: 400, w: 20, h: 20 });
      // 2000 x 20 = 40,000 pixels a lane is 480 KB; 2,000 is 24 KB.
      const fits = { gb: 255, strips: [own, matrix, net({ num: 2000, w: 2000, h: 1, port: 4050 })] };
      // 16,000 pixels need 192 KB of lanes, more than is left on this chip.
      const tooBig = { gb: 255, strips: [own, matrix, net({ num: 16000, w: 16000, h: 1, port: 4051 })] };
      const pattern = solid('EmuShapes', 160);
      for (const [label, cfg, held] of [['fits', fits, false], ['too big', tooBig, true]]) {
        const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
        pushPattern(sc, 3.2, h, pattern, false);
        sc.write(3.6, SET, msgpackEncode(cfg)).readLong(4.6, GET);
        sc.write(6.0, need(h, 'COMM_CONFIG').handle, msgpackEncode({ mode: 'wifi', ssid: WIFI_SSID, pass: WIFI_PASS }));
        const run = await runEmu({ name: `${this.name}-${held ? 'big' : 'fits'}`, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 13,
                                   extra: ['--wifi', `ssid=${WIFI_SSID},psk=${WIFI_PASS}`] });
        checkHealthy(run, { expectedResets: 1 });
        const nst = msgpackDecode(oneRead(run, GET, 4.6, 'LED config')).strips?.map((x) => x.nst);
        check((nst?.[2] === 'nomem') === held && nst?.[1] !== 'nomem', () => `${label}: strip status ${JSON.stringify(nst)}`, run);
        checkRing(run, ringMean(run, 4.6, 5.4, label), await expectedRing(pattern, 255), 1.5, `${label}: the device's own strip still shows the pattern`, 4.6, 5.4);
        const sent = (port) => run.udp.filter((u) => u.port === port && u.t >= 10 && u.t < 13).length;
        check(sent(4048) > 30, `${label}: the matrix got only ${sent(4048)} packets in 3 s`, run);
        check(held ? sent(4051) === 0 : sent(4050) > 30, `${label}: the long strip got ${sent(held ? 4051 : 4050)} packets in 3 s`, run);
      }
    },
  },

  {
    name: 'play-together',
    what: 'Play together: a device hears a preferred leader\'s beacon, follows it (beacons name the leader), shows the leader\'s DDP stream although its own streaming is off, takes the group brightness, and plays its own pattern again once the leader is gone; then, with a weaker peer, it leads (beacons say so, with a newer term), fetches the peer\'s layout document over HTTP and streams the peer\'s strip to it as DDP. Find over BLE answers at once that there is no network to search',
    async run() {
      const h = await handles(S3);
      const BRI = 128, GROUP_BRI = 200;
      const shown = solid('EmuGroupGreen', 96);
      const F = need(h, 'NET_FIND');
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [BRI]);
      pushPattern(sc, 3.2, h, shown, false);
      // Find over BLE has no network to search: it answers at once, saying so.
      sc.subscribe(4.0, F.ccc).write(4.1, F.handle, [...Buffer.from('scan')]).read(4.5, F.handle);
      sc.write(6.0, need(h, 'COMM_CONFIG').handle, msgpackEncode({ mode: 'wifi', ssid: WIFI_SSID, pass: WIFI_PASS, rtproto: 0, pt: true, ptgrp: 'Home' }));
      const LEADER = 0xaaaaaaaaaaaan, FOLLOWER = 0x000000000011n;
      // Phase A, 10-13 s: a preferred leader beacons and streams.
      for (let t = 10.0; t < 13.0; t += 0.5) sc.at(+t.toFixed(2), `udp 4049 ${groupBeacon({ id: LEADER, term: 5, prefer: true, leading: true, score: 9999, bri: GROUP_BRI, name: 'FakeLeader' })}`);
      const blue = Array.from({ length: RING_LEDS }, () => [0, 0, 255]);
      for (let t = 11.0; t < 13.0; t += 0.25) sc.at(+t.toFixed(2), `udp 4048 ${ddpPush(0, blue.flat())}`);
      // Phase B, 18-26 s: a weak peer that isn't leading. The device leads, fetches the peer's
      // layout document from 10.0.2.2:8081 (the emulator's NAT puts the gateway on this host's
      // loopback, where the test serves it), and streams the peer's strip to it.
      const PEER_REV = 7;
      for (let t = 18.0; t < 26.0; t += 0.5) sc.at(+t.toFixed(2), `udp 4049 ${groupBeacon({ id: FOLLOWER, term: 0, score: 1, rev: PEER_REV, pixels: 20, name: 'FakeFollower' })}`);
      // A 5×4 strip with a custom layout (cells reversed), as a ChromaBay's /layout.mpk has it.
      const peerMap = Buffer.alloc(20 * 2);
      for (let k = 0; k < 20; k++) peerMap.writeInt16LE(19 - k, k * 2);
      const peerDoc = Buffer.from(msgpackEncode({ v: 1, id: Number(FOLLOWER), strips: [{ num: 20, w: 5, h: 4, ort: 0, lw: 5, lh: 4, map: peerMap }] }));
      const docRequests = [];
      const http = await import('node:http');
      const server = http.createServer((req, res) => {
        docRequests.push(req.url);
        if (req.url === '/layout.mpk') { res.writeHead(200, { 'Content-Type': 'application/msgpack', 'Content-Length': peerDoc.length }); res.end(peerDoc); }
        else { res.writeHead(404); res.end(); }
      });
      await new Promise((ok, fail) => { server.once('error', fail); server.listen(8081, '127.0.0.1', ok); });
      let run;
      try {
        run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 26.5,
                             extra: ['--wifi', `ssid=${WIFI_SSID},psk=${WIFI_PASS}`, '--net', 'nat'] });
      } finally {
        server.close();
      }
      checkHealthy(run, { expectedResets: 1 });
      const findNote = run.bleOf('notify').find((n) => n.handle === F.handle);
      const fn = findNote && JSON.parse(findNote.value);
      check(fn && fn.link === false && fn.scanning === false, `Find over BLE should answer at once with link:false, got ${findNote?.value}`, run);
      const findRead = run.bleOf('read').find((r) => r.handle === F.handle);
      check(findRead && Array.isArray(JSON.parse(findRead.value).found), `reading Find: ${findRead?.value}`, run);
      check(run.has('[Group] follower, following FakeLeader', 1), () => `never followed the leader\n${run.console(1).filter((l) => l.includes('[Group]')).join('\n')}`, run);
      check(run.has('[Group] leader', 1), () => `never led\n${run.console(1).filter((l) => l.includes('[Group]')).join('\n')}`, run);

      const mine = run.udp.filter((u) => u.port === 4049).map((u) => ({ t: u.t, ...parseBeacon(u.bytes) }));
      check(mine.length > 8, `only ${mine.length} beacons sent`, run);
      const during = mine.filter((b) => b.t > 11 && b.t < 13);
      check(during.length && during.every((b) => b.leaderId === LEADER && !b.leading), () => `beacons while following: ${JSON.stringify(during, (k, v) => typeof v === 'bigint' ? v.toString(16) : v)}`, run);
      const leading = mine.filter((b) => b.t > 20 && b.t < 22);
      check(leading.length && leading.every((b) => b.leading && b.leaderId === b.id && b.term > 5),
        () => `beacons while leading: ${JSON.stringify(leading, (k, v) => typeof v === 'bigint' ? v.toString(16) : v)}`, run);

      // Leading: it fetched the peer's document and streams the peer's 20 pixels to it.
      check(docRequests.includes('/layout.mpk'), () => `the leader never fetched the peer's layout document (requests: ${JSON.stringify(docRequests)})`, run);
      check(run.has('[Group] leading: 1 runtime strip(s) for 1 follower(s)', 1),
        () => `no runtime strip for the peer\n${run.console(1).filter((l) => l.includes('[Group]')).join('\n')}`, run);
      const toPeer = run.udp.filter((u) => u.port === 4048 && u.t > 20 && u.t < 26);
      check(toPeer.length >= 10, `only ${toPeer.length} DDP packets to the peer while leading`, run);
      const bad = toPeer.find((u) => u.bytes.length !== 10 + 60 || (u.bytes[0] & 0x01) !== 1 || u.bytes.readUInt32BE(4) !== 0 || u.bytes.readUInt16BE(8) !== 60);
      check(!bad, () => `a DDP packet to the peer isn't one PUSHed frame of 20 pixels at offset 0: ${bad.bytes.subarray(0, 16).toString('hex')}`, run);
      const px = toPeer.at(-1).bytes.subarray(10);
      check([...Array(20).keys()].every((i) => px[i * 3] === px[0] && px[i * 3 + 1] === px[1] && px[i * 3 + 2] === px[2]) && px[1] > 100 && px[1] > px[0] && px[1] > px[2],
        `the peer's frame should be the solid green pattern at full strength (the peer applies brightness): ${px.toString('hex')}`, run);

      // The leader's stream shows at the group brightness; the device's own streaming is off.
      const wire = (c) => onWire(scaledRgb(c, GROUP_BRI));
      checkRing(run, ringMean(run, 12.2, 12.9, 'leader stream'), blue.map(wire), 1.5, 'the leader\'s DDP frame at the group brightness', 12.2, 12.9);
      // Leader gone (beacons stop at 13, the stream too): its own pattern again within ~2 s of the stream.
      const pattern = await expectedRing(shown, GROUP_BRI);
      checkRing(run, ringMean(run, 15.6, 16.4, 'after the leader left'), pattern, 1.5, 'its own pattern once the leader\'s stream stops', 15.6, 16.4);
    },
  },

  {
    name: 'audio-input',
    what: 'AUDIO_CONFIG: a mic pin that clashes with the button is refused with a reason; the simulated input drives an Audio node (Beat) so the LEDs pulse at 120 bpm; settings survive a reboot',
    async run() {
      const h = await handles(S3);
      const A = need(h, 'AUDIO_CONFIG').handle, I = need(h, 'DEVICE_INFO').handle;
      const B = need(h, 'BRIGHTNESS').handle, P = need(h, 'BUTTON_PIN').handle;
      const T_SIM = 4.0, REBOOT = 7.6, RECONNECT = 11.5;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517)
        .write(3.1, B, [200]).write(3.2, P, '17')
        .write(3.4, A, msgpackEncode({ en: 1, type: 1, sd: 17, ws: 5, sck: 6 }))
        .readLong(3.7, A).readLong(3.75, I)
        .write(3.76, A, msgpackEncode({ sd: 27 })).readLong(3.78, A) // S3 flash bus
        .write(3.8, A, msgpackEncode({ type: 250, gain: 90 }));
      pushPattern(sc, T_SIM, h, onePattern('EmuAudio', 'audio', { mode: 4 }), false);
      // A slider drag: several live patches, no restart; the last value must reach flash.
      sc.readLong(4.4, A);
      for (let i = 0; i < 5; i++) sc.write(5.0 + i * 0.12, A, msgpackEncode({ gain: 100 + i * 5 }));
      sc.readLong(5.7, A).reboot(REBOOT).connect(RECONNECT).mtu(RECONNECT + 0.05, 517).readLong(RECONNECT + 0.3, A);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: RECONNECT + 0.8 });
      checkHealthy(run, { expectedResets: 1 });

      const info = json(run, oneRead(run, I, 3.75), 'device info');
      check(info.audio === 1, () => `device info lacks "audio":1: ${JSON.stringify(info)}`, run);
      const clash = json(run, oneRead(run, A, 3.7), 'audio config (pin clash)');
      check(clash.en === 1 && clash.sd === 17 && clash.run === 0 && /GPIO 17 is used/.test(clash.status),
        () => `a mic on the button's GPIO should be refused with a reason: ${JSON.stringify(clash)}`, run);

      const flash = json(run, oneRead(run, A, 3.78), 'audio config (flash pin)');
      check(flash.run === 0 && /GPIO 27 can't be used/.test(flash.status), () => `a mic on the flash bus should be refused: ${JSON.stringify(flash)}`, run);

      const sim = json(run, oneRead(run, A, 4.4), 'audio config (simulated)');
      check(typeof sim.lvl === 'number', () => `audio config should report the input level: ${JSON.stringify(sim)}`, run);
      check(sim.type === 250 && sim.run === 1 && sim.status === 'simulated' && sim.gain === 90 && sim.bands.length === 16,
        () => `simulated input not running: ${JSON.stringify(sim)}`, run);

      // Beat mode: the whole strip flashes on each beat and fades, so brightness swings hard
      // and peaks ~0.5 s apart (120 bpm on the device clock).
      const fr = framesIn(run, T_SIM + 0.5, REBOOT - 0.1);
      check(fr.length >= 20, `only ${fr.length} LED frames while the Audio node ran`, run);
      const lum = fr.map((f) => f.leds.reduce((a, c) => a + c[0] + c[1] + c[2], 0) / f.leds.length);
      const hi = Math.max(...lum), lo = Math.min(...lum);
      check(hi > 60 && lo < hi * 0.3, () => `LEDs should pulse with the beat: brightness ${lo.toFixed(1)}..${hi.toFixed(1)}`, run);
      const peaks = fr.filter((f, i) => i > 0 && i < fr.length - 1 && lum[i] > hi * 0.7 && lum[i] >= lum[i - 1] && lum[i] >= lum[i + 1]).map((f) => f.t);
      const gaps = peaks.slice(1).map((t, i) => t - peaks[i]).filter((g) => g > 0.2);
      const meanGap = gaps.reduce((a, g) => a + g, 0) / (gaps.length || 1);
      check(gaps.length >= 3 && Math.abs(meanGap - 0.5) < 0.08, () => `beat peaks at ${peaks.map((t) => t.toFixed(2)).join(', ')} (mean gap ${meanGap.toFixed(3)} s, want 0.5)`, run);

      const live = json(run, oneRead(run, A, 5.7), 'audio config after live gain changes');
      check(live.gain === 120 && live.run === 1 && live.status === 'simulated', () => `live gain changes: ${JSON.stringify(live)}`, run);
      const starts = run.console(0).filter((l) => l.startsWith('[Audio] simulated (type')).length;
      check(starts === 1, `capture started ${starts} times in the first boot; live gain changes should not restart it`, run);

      const after = json(run, oneRead(run, A, RECONNECT + 0.3), 'audio config after reboot');
      check(after.en === 1 && after.type === 250 && after.sd === 27 && after.gain === 120 && after.run === 1,
        () => `audio settings after reboot: ${JSON.stringify(after)}`, run);
    },
  },

  {
    name: 'security',
    what: 'the owner: taken with a signed request, kept over a power loss; another connection gets only the short device info and nothing it writes gets through (OTA included) until it signs the challenge; another account\'s key is refused; a silent connection is dropped; the owner gives it up',
    async run() {
      const s = await sec();
      const { X, I, B, D, C, O, N } = s;
      const own = await s.signedRun({ name: 'security-claim', seconds: 8.5, flashOut: s.flash('claimed') }, [
        { t: 3.2, op: 1, key: OWNER, bad: true },
        { t: 5.0, op: 1, key: OWNER, after: (sc) => sc.readLong(6.4, X).readLong(6.5, D).readLong(6.6, C) },
      ], (sc) => sc.connect(CONNECT).mtu(3.05, 517).write(3.1, B, [77]).readLong(3.15, I));
      checkHealthy(own);
      const fresh = json(own, oneRead(own, I, 3.15, 'device info'), 'device info');
      check(fresh.feat >= 16 && fresh.sec === undefined && fresh.acc === undefined && fresh.lock === undefined, () => `a fresh device: ${JSON.stringify(fresh)}`, own);
      check(s.status(own, 5.0).res === 'badsig' && s.status(own, 5.0).sec === 0 && s.status(own, 5.0).lvl === 4, 'a claim with a bad signature was accepted', own);
      const claimed = s.status(own, 6.4);
      check(claimed.sec === 1 && claimed.acc === 4 && claimed.lvl === 0 && claimed.own === hex(pubOf(OWNER)).slice(0, 16)
        && claimed.btn === 42 && claimed.boot === 0 && claimed.ovr === 0, () => `after the claim: ${JSON.stringify(claimed)}`, own);
      check(oneRead(own, D, 6.5, 'diagnostics').length > 0 && oneRead(own, C, 6.6, 'comm config').length > 0, 'the owner lost access right after securing', own);

      // The emulator's central can't hang up, so the "other" connection comes after a power loss.
      const a = await s.signedRun({ name: 'security-locked', images: s.on('claimed'), seconds: 8.2 }, [
        { t: 3.6, op: 2, key: STRANGER, after: (sc) => sc.read(4.9, B) },
        { t: 5.6, op: 2, key: OWNER, after: (sc) => sc.readLong(7.0, X).read(7.1, B).read(7.2, N).readLong(7.3, C).write(7.4, B, [50]).read(7.9, B) },
      ], (sc) => sc.connect(CONNECT).mtu(3.05, 517)
        .readLong(3.1, X).readLong(3.12, I).readLong(3.14, C).readLong(3.16, D).read(3.18, B).read(3.2, N)
        .write(3.22, B, [3]).write(3.24, N, 'Stolen').write(3.26, O, 'START_OTA').write(3.28, O, 'END_OTA_UNSIGNED')
        .write(3.3, X, [1, 9]).write(3.45, X, [4, 0])); // nonsense; a reset with the override closed
      checkHealthy(a);
      const locked = s.status(a, 3.1);
      check(locked.sec === 1 && locked.acc === 0 && locked.nonce !== claimed.nonce, () => `a new connection should have to prove itself: ${JSON.stringify(locked)}`, a);
      const short = json(a, oneRead(a, I, 3.12, 'locked info'), 'locked info');
      check(short.lock === 1 && short.sec === 1 && short.id === s.id && Object.keys(short).sort().join() === 'chip,feat,fw_ver,hw_ver,id,lock,mode,name,sec', () => `locked device info: ${JSON.stringify(short)}`, a);
      for (const [t, e, n] of [[3.14, C, 'COMM_CONFIG'], [3.16, D, 'DIAGNOSTICS'], [3.18, B, 'BRIGHTNESS'], [3.2, N, 'DEVICE_NAME'], [4.9, B, 'BRIGHTNESS (after another key)']])
        check(oneRead(a, e, t, n).length === 0, `${n} was readable without proof: ${oneRead(a, e, t, n).toString('hex')}`, a);
      const leaked = a.bleOf('notify').filter((n) => n.t < 5.6 && ![X, I].includes(n.handle));
      check(leaked.length === 0, () => `notified without proof: ${leaked.map((n) => n.handle).join()}`, a);
      check(!a.has(/OTA[: _]/), 'an update command got through without proof', a);
      check(s.status(a, 3.6).res === 'closed' && s.status(a, 3.6).sec === 1, () => `the owner was removable with the override closed: ${JSON.stringify(s.status(a, 3.6))}`, a);
      check(s.status(a, 5.6).res === 'badsig' && s.status(a, 5.6).acc === 0, 'another key was accepted', a);
      check(s.status(a, 7.0).acc === 4, 'the owner\'s key was refused', a);
      check(oneRead(a, B, 7.1, 'brightness')[0] === 77 && oneRead(a, N, 7.2, 'name').toString() !== 'Stolen', 'a write got through without proof', a);
      check(oneRead(a, B, 7.9, 'brightness')[0] === 50, 'the owner can\'t write after proving it', a);
      const stack = [...own.console(), ...a.console()].map((l) => l.match(/never below (\d+) B free/)).filter(Boolean).map((m) => +m[1]);
      check(stack.length >= 4 && Math.min(...stack) > 2048, () => `loop stack left while checking signatures: ${stack.join()}`, a);

      const [b, c] = await Promise.all([
        runEmu({ name: 'security-silent', images: s.on('claimed'), ble: true, board: 'atech14', seconds: 24.5, script: new Script().connect(CONNECT) }),
        s.signedRun({ name: 'security-released', images: s.on('claimed'), seconds: 7.4 }, [
          { t: 3.2, op: 2, key: OWNER },
          { t: 5.0, op: 3, key: OWNER, after: (sc) => sc.readLong(6.9, I) },
        ], (sc) => sc.connect(CONNECT).mtu(3.05, 517)),
      ]);
      checkHealthy(b);
      const gone = b.bleOf('disconnected')[0]?.t;
      check(gone > 22 && gone < 25, `a connection that may do nothing should be dropped after 20 s, was at ${gone}`, b);
      checkHealthy(c);
      check(json(c, oneRead(c, I, 6.9, 'info after release'), 'info').sec === undefined, 'the owner could not give it up', c);
    },
  },

  {
    name: 'security-levels',
    what: 'what everyone but the owner may do, level by level (play, patterns, settings), each including the one before; the owner changes the level; nobody else can update the firmware at any of them',
    async run() {
      const s = await sec();
      const { h, X, I, B, C, O, N } = s;
      const ps = need(h, 'PATTERN_SYNC'), L = need(h, 'LIBRARY_CMD').handle, OD = need(h, 'OTA_DATA'), OS = need(h, 'OTA_STATUS');
      const kept = solid('Lvl_Kept', 0), live = solid('Lvl_Live', 160), mine = solid('Lvl_Mine', 80);
      // Claimed at "play" with one pattern on it; the owner then moves it to the others.
      const base = await s.signedRun({ name: 'security-level-1', seconds: 6.4, flashOut: s.flash('level1') }, [{ t: 4.6, op: 1, arg: 1, key: OWNER }], (sc) => {
        sc.connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).write(3.1, B, [77]);
        pushPattern(sc, 3.2, h, kept, true);
      });
      checkHealthy(base);
      const move = (lvl) => s.signedRun({ name: `security-level-${lvl}`, images: s.on('level1'), seconds: 6.4, flashOut: s.flash(`level${lvl}`) }, [
        { t: 3.2, op: 2, key: OWNER }, { t: 4.6, op: 5, arg: lvl, key: OWNER, after: (sc) => sc.readLong(6.1, X) },
      ], (sc) => sc.connect(CONNECT).mtu(3.05, 517));
      for (const [lvl, r] of (await Promise.all([2, 3].map(async (l) => [l, await move(l)])))) {
        checkHealthy(r);
        check(s.status(r, 6.1).lvl === lvl && s.status(r, 6.1).acc === 4, () => `after moving to level ${lvl}: ${JSON.stringify(s.status(r, 6.1))}`, r);
      }
      const visit = async (lvl) => {
        const sc = new Script().connect(CONNECT).mtu(3.05, 517).subscribe(3.1, ps.ccc).subscribe(3.1, OD.ccc).subscribe(3.1, OS.ccc)
          .readLong(3.15, I).readLong(3.2, C).write(3.25, B, [90]);
        pushPattern(sc, 3.3, h, live, false);
        pushPattern(sc, 3.8, h, mine, true);
        sc.write(4.6, L, Buffer.concat([Buffer.from([1]), Buffer.from('Lvl_Kept')])).write(4.7, N, 'Guest')
          .writeCmd(4.8, OD.handle, new Uint8Array(100)).write(4.9, O, 'END_OTA').write(4.95, X, [5, 3, ...new Uint8Array(64)])
          .read(5.4, B).read(5.5, N).readLong(5.6, X).readLong(5.7, I).subscribe(5.8, need(h, 'LIBRARY_DUMP').ccc).write(5.8, need(h, 'LIBRARY_DUMP').handle, [0]);
        return [lvl, await runEmu({ name: `security-guest-${lvl}`, images: s.on(`level${lvl}`), ble: true, board: 'atech14', script: sc, seconds: 7.2 })];
      };
      for (const [lvl, r] of await Promise.all([1, 2, 3].map(visit))) {
        checkHealthy(r);
        const info = json(r, oneRead(r, I, 3.15, 'info'), 'info'), after = json(r, oneRead(r, I, 5.7, 'info'), 'info');
        check(info.sec === 1 && info.acc === lvl && info.lock === undefined && info.pat !== undefined, () => `level ${lvl}: device info ${JSON.stringify(info)}`, r);
        // Play, at every level.
        check(oneRead(r, B, 5.4, 'brightness')[0] === 90 && after.pat === 'Lvl_Live', () => `level ${lvl}: can't play (brightness ${oneRead(r, B, 5.4, 'b')[0]}, pattern ${after.pat})`, r);
        // Patterns: storing is answered either way, so the app isn't left waiting.
        const acks = r.bleOf('notify').filter((n) => n.handle === ps.handle).map((n) => `${n.value[0]}${n.value.subarray(1)}`);
        check(acks.join() === (lvl >= 2 ? '0Lvl_Mine' : '1Lvl_Mine'), `level ${lvl}: storing a pattern answered "${acks.join()}"`, r);
        const dump = Buffer.concat(r.bleOf('notify').filter((n) => n.handle === need(h, 'LIBRARY_DUMP').handle).map((n) => n.value)).toString('latin1');
        check(dump.includes('Lvl_Mine') === (lvl >= 2) && dump.includes('Lvl_Kept') === (lvl < 2), `level ${lvl}: the library is wrong after adding one and deleting one`, r);
        // Settings.
        check((oneRead(r, C, 3.2, 'settings').length > 0) === (lvl >= 3), `level ${lvl}: settings ${lvl >= 3 ? 'not ' : ''}readable`, r);
        check((oneRead(r, N, 5.5, 'name').toString() === 'Guest') === (lvl >= 3), `level ${lvl}: the name ${lvl >= 3 ? 'could not' : 'could'} be changed`, r);
        // Never: firmware, or the level itself.
        check(!r.has(/OTA/) && !r.bleOf('notify').some((n) => n.handle === OD.handle || n.handle === OS.handle), `level ${lvl}: an update got through`, r);
        check(s.status(r, 5.6).res === 'notauth' && s.status(r, 5.6).lvl === lvl, () => `level ${lvl}: ${JSON.stringify(s.status(r, 5.6))}`, r);
      }
    },
  },

  {
    name: 'security-override',
    what: 'the one thing that takes someone at the device: three quick power-ons, or the button or BOOT held for 5 s from power-on, open the override and say so on the LEDs; short, late and stuck presses and slow power cycles don\'t; it changes nothing by itself, removes the owner when asked, once, and runs out',
    async run() {
      const s = await sec();
      const { X, I } = s;
      checkHealthy(await s.signedRun({ name: 'security-ovr-claim', seconds: 11, flashOut: s.flash('ovr') }, [{ t: 3.2, op: 1, key: OWNER }], (sc) => sc.connect(CONNECT).mtu(3.05, 517)));
      const status = (r, t) => s.status(r, t);
      const boot = (name, from, seconds, script, flashOut) => runEmu({ name, images: s.on(from), ble: true, board: 'atech14', seconds, script, flashOut: flashOut && s.flash(flashOut) });

      // Holding. Each press ends well before the connection that looks at the result.
      const look = (sc, t) => sc.connect(t).mtu(t + 0.05, 517).readLong(t + 0.1, X);
      const presses = {
        button:  { sc: new Script().at(0.05, 'gpio 42 0').at(9, 'gpio 42 1'), t: 10, opens: true },  // already down as the power comes on
        later:   { sc: new Script().at(4, 'gpio 42 0').at(11, 'gpio 42 1'), t: 12, opens: true },
        boot:    { sc: new Script().at(4, 'gpio 0 0').at(11, 'gpio 0 1'), t: 12, opens: true },
        short:   { sc: new Script().at(4, 'gpio 42 0').at(7.5, 'gpio 42 1'), t: 9, opens: false },
        late:    { sc: new Script().at(12, 'gpio 42 0').at(19, 'gpio 42 1'), t: 20, opens: false },
        stuck:   { sc: new Script().at(0.05, 'gpio 42 0'), t: 12, opens: false },
        noBoot:  { sc: new Script().at(0.05, 'gpio 0 0').at(9, 'gpio 0 1'), t: 10, opens: false },  // never was up: not a button
      };
      const held = await Promise.all(Object.entries(presses).map(async ([k, p]) =>
        [k, p, await boot(`security-hold-${k}`, 'ovr', p.t + 0.7, look(p.sc, p.t))]));
      for (const [k, p, r] of held) {
        checkHealthy(r);
        const st = status(r, p.t);
        check((st.ovr > 590 && st.ovr <= 600) === p.opens && (p.opens || st.ovr === 0), `hold "${k}": override ${st.ovr} s, should ${p.opens ? '' : 'not '}be open`, r);
        check(st.sec === 1 && st.acc === 0, `hold "${k}" changed more than the override: ${JSON.stringify(st)}`, r);
        const flashes = whiteFlashes(r, 2.7, k === 'late' ? 19 : p.t - 0.5);
        const want = { button: 3, later: 3, boot: 3, stuck: 3 }[k] ?? 0; // stuck: told to let go, but nobody does
        check(flashes.filter((f) => f.s > 0.1).length === want, () => `hold "${k}": ${flashes.length} white flashes, want ${want}\n${describeTimeline(timeline(r, 2.7, p.t))}`, r);
        check(p.opens ? !r.has('long press') : true, `hold "${k}" also counted as a long press`, r);
      }

      // Three quick power-ons. A boot that lasts (12 s) starts the count again.
      let from = 'ovr';
      const powers = [[1, 0], [12, 0], [1, 0], [1, 0], [7.2, 1]];
      for (const [i, [secs, opens]] of powers.entries()) {
        const sc = new Script();
        if (opens) look(sc, 5).write(5.2, X, [4, 0]).readLong(6.0, X).readLong(6.1, I).write(6.2, X, [4, 0]).readLong(6.9, X);
        const r = await boot(`security-power-${i}`, from, secs, sc, `power${i}`);
        checkHealthy(r);
        check(r.has('override open (power)') === !!opens, `power-on ${i + 1} ${opens ? 'did not open' : 'opened'} the override`, r);
        if (opens) {
          check(whiteFlashes(r, 2.4, 4.6).filter((f) => f.s > 0.1).length === 3, () => `the third power-on should flash 3 times:\n${describeTimeline(timeline(r, 2.4, 4.6))}`, r);
          check(status(r, 5.1).sec === 1 && status(r, 5.1).ovr > 590, 'three power-ons removed the owner by themselves, or are not reported', r);
          const done = status(r, 6.0);
          check(done.sec === 0 && done.res === 'ok' && done.ovr === 0 && done.acc === 4, () => `after removing the owner: ${JSON.stringify(done)}`, r);
          check(json(r, oneRead(r, I, 6.1, 'info'), 'info').sec === undefined, 'device info still says it has an owner', r);
          check(timeline(r, 5.2, 6.6).some((x) => x.uniform && isGreen(x.uniform) && x.t1 - x.t0 > 0.8), () => `no long green flash for "done":\n${describeTimeline(timeline(r, 5.2, 6.6))}`, r);
        }
        from = `power${i}`;
      }
      // The second of a run flashes twice: "keep going".
      const second = await boot('security-power-second', 'power2', 4.2, new Script());
      check(whiteFlashes(second, 2.4, 4.2).filter((f) => f.s > 0.1).length === 2, () => `the second quick power-on should flash twice:\n${describeTimeline(timeline(second, 2.4, 4.2))}`, second);

      // Open, it blinks now and then; it closes by itself (its clock is moved on by 10 minutes).
      const start = symbolAddress(build(S3).elf, '_ZN8Security16gOverrideStartMsE');
      const out = await boot('security-power-expire', 'power3', 22, look(new Script().connect(4).mtu(4.05, 517).readLong(4.1, X)
        .at(13.5, `poke ${start.toString(16)} ${((14000 - 600000) >>> 0).toString(16)}`).readLong(15, X).write(15.1, X, [4, 0]).readLong(15.8, X), 16).at(16.5, 'gpio 0 1'));
      const blinks = whiteFlashes(out, 4.6, 13.4), quiet = whiteFlashes(out, 14.5, 22);
      check(blinks.length >= 2 && blinks.every((f) => f.s < 0.12), () => `while open it should blink every ~4 s: ${blinks.length} in 9 s\n${describeTimeline(timeline(out, 4.6, 13.4))}`, out);
      check(status(out, 4.1).ovr > 590 && status(out, 15).ovr === 0 && quiet.length === 0, 'the override did not run out', out);
      check(status(out, 15.8).res === 'closed' && status(out, 15.8).sec === 1, 'the owner was removable after it ran out', out);
    },
  },

  {
    name: 'motion-input',
    what: 'MOTION_CONFIG / POWER_CONFIG on a board without the sensor: nothing assumed, a pin clash refused with a reason, the simulated sensor drives a Sand node (the pile slides back and forth along the strip), the current limiter engages; settings survive a reboot',
    async run() {
      const h = await handles(S3);
      const M = need(h, 'MOTION_CONFIG').handle, W = need(h, 'POWER_CONFIG').handle, I = need(h, 'DEVICE_INFO').handle;
      const B = need(h, 'BRIGHTNESS').handle, P = need(h, 'BUTTON_PIN').handle;
      const T_SAND = 4.0, REBOOT = 8.6, RECONNECT = 12.5;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517)
        .readLong(3.1, M).readLong(3.12, W).readLong(3.14, I)
        .write(3.2, B, [200]).write(3.25, P, '17')
        .write(3.4, M, msgpackEncode({ en: 1, sda: 17, scl: 18 })).readLong(3.7, M)
        .write(3.8, M, msgpackEncode({ sim: 1, tap: 70 })).readLong(3.95, M);
      pushPattern(sc, T_SAND, h, onePattern('EmuSand', 'sand', { amount: 0.5, colors: 1 }), false);
      sc.write(7.6, W, msgpackEncode({ maxma: 100 })).readLong(8.2, W);
      sc.reboot(REBOOT).connect(RECONNECT).mtu(RECONNECT + 0.05, 517).readLong(RECONNECT + 0.3, M).readLong(RECONNECT + 0.35, W);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: RECONNECT + 0.8 });
      checkHealthy(run, { expectedResets: 1 });

      const m0 = json(run, oneRead(run, M, 3.1), 'motion config (fresh)');
      check(m0.en === 0 && m0.board === 0 && m0.run === 0, () => `no sensor here, so motion should be off and the board not recognised: ${JSON.stringify(m0)}`, run);
      const w0 = json(run, oneRead(run, W, 3.12), 'power config (fresh)');
      check(w0.bpin === -1 && w0.sled === -1 && w0.maxma === 0, () => `no battery / status light / limit assumed off the board: ${JSON.stringify(w0)}`, run);
      const info = json(run, oneRead(run, I, 3.14), 'device info');
      check(info.motion === 1 && info.power === 1 && info.board === undefined, () => `device info: ${JSON.stringify(info)}`, run);

      const clash = json(run, oneRead(run, M, 3.7), 'motion config (pin clash)');
      check(clash.run === 0 && /GPIO 17 is used/.test(clash.status), () => `a sensor on the button's GPIO should be refused: ${JSON.stringify(clash)}`, run);
      const sim = json(run, oneRead(run, M, 3.95), 'motion config (simulated)');
      check(sim.run === 1 && sim.sim === 1 && sim.status === 'simulated' && sim.tap === 70, () => `simulated sensor: ${JSON.stringify(sim)}`, run);

      // Sand on the 64-pixel strip: 32 grains (half of it), sliding with the simulated rocking.
      // The emulated board shows the first 12 LEDs, so those fill up when the pile slides to
      // that end and empty when it slides away.
      const fr = framesIn(run, T_SAND + 0.6, 7.5);
      check(fr.length >= 30, `only ${fr.length} LED frames while Sand ran`, run);
      const lit = fr.map((f) => f.leds.filter((c) => c[0] + c[1] + c[2] > 0).length);
      const ring = fr[0]?.leds.length ?? 0;
      check(ring > 0 && Math.max(...lit) === ring && Math.min(...lit) <= 1,
        () => `the pile should slide in and out of view with the rocking: lit counts ${lit.filter((_, i) => i % 40 === 0).join(' ')}`, run);
      const lim = json(run, oneRead(run, W, 8.2), 'power config (100 mA limit)');
      check(lim.maxma === 100 && lim.abl < 255 && lim.ma <= 100, () => `the current limiter should cap a 100 mA budget: ${JSON.stringify(lim)}`, run);

      const m1 = json(run, oneRead(run, M, RECONNECT + 0.3), 'motion config after reboot');
      check(m1.en === 1 && m1.sim === 1 && m1.run === 1 && m1.tap === 70, () => `motion settings after reboot: ${JSON.stringify(m1)}`, run);
      const w1 = json(run, oneRead(run, W, RECONNECT + 0.35), 'power config after reboot');
      check(w1.maxma === 100, () => `power settings after reboot: ${JSON.stringify(w1)}`, run);
    },
  },

  {
    name: 'diagnostics',
    what: 'DIAGNOSTICS (for problem reports) returns the device\'s state and a timestamped ring of what it just did: connect, brightness received and applied, pattern received and shown; its id matches device info',
    async run() {
      const h = await handles(S3);
      const D = need(h, 'DIAGNOSTICS').handle, I = need(h, 'DEVICE_INFO').handle, B = need(h, 'BRIGHTNESS').handle;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, B, [80]);
      pushPattern(sc, 3.3, h, solid('EmuDiag', 50), false);
      sc.readLong(4.0, I).readLong(4.1, D);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 4.6 });
      checkHealthy(run);
      const info = json(run, oneRead(run, I, 4.0), 'device info');
      check(/^[0-9a-f]{12}$/.test(info.id ?? '') && info.feat >= 7, () => `device info id/feat: ${JSON.stringify(info)}`, run);
      const diagRaw = oneRead(run, D, 4.1);
      check(diagRaw.length <= 512, `diagnostics is ${diagRaw.length} bytes; a BLE read carries at most 512, so the app would get it cut off`, run);
      const diag = json(run, diagRaw, 'diagnostics');
      check(diag.id === info.id, `diagnostics id ${diag.id} != device info id ${info.id}`, run);
      check(diag.bri === 80 && diag.bri_pending === 0 && diag.pattern === 'EmuDiag' && diag.mode === 'ble',
        () => `diagnostics state: ${JSON.stringify({ ...diag, events: undefined })}`, run);
      const ev = diag.events.map(([, t]) => t);
      const story = () => `events:\n  ${diag.events.map(([ms, t]) => `${ms} ${t}`).join('\n  ')}`;
      const order = ['boot ok', 'ble connect', 'bri rx 80', 'bri set 80', 'pat rx', 'pat show EmuDiag'];
      let at = -1;
      for (const want of order) {
        const i = ev.findIndex((t, k) => k > at && t.startsWith(want));
        check(i > at, () => `diagnostics events lack "${want}" after "${order[order.indexOf(want) - 1] ?? 'start'}"\n${story()}`, run);
        at = i;
      }
      check(diag.events.every(([ms], i) => i === 0 || ms >= diag.events[i - 1][0]), () => `event times go backwards\n${story()}`, run);
      check(diag.notes >= diag.events.length, 'notes counter below the events returned', run);
    },
  },

  {
    name: 'diagnostics-full',
    what: 'with the event ring full (well over 512 bytes of JSON), DIAGNOSTICS over BLE still fits one read: the newest events, still valid JSON',
    async run() {
      const h = await handles(S3);
      const D = need(h, 'DIAGNOSTICS').handle, B = need(h, 'BRIGHTNESS').handle;
      const sc = new Script().connect(CONNECT).mtu(3.05, 517);
      // Each write leaves two notes (bri rx / bri set): 30 writes overfill the 40-entry ring.
      for (let i = 0; i < 30; i++) sc.write(3.1 + i * 0.04, B, [100 + i]);
      sc.readLong(4.6, D);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 5.0 });
      checkHealthy(run);
      const raw = oneRead(run, D, 4.6);
      check(raw.length <= 512, `diagnostics is ${raw.length} bytes; a BLE read carries at most 512`, run);
      const diag = json(run, raw, 'diagnostics with a full ring');
      check(diag.notes >= 60, `notes counter ${diag.notes}, expected at least 60`, run);
      check(diag.events.length >= 8 && diag.events.length < 40, `kept ${diag.events.length} events; expected the newest that fit`, run);
      const last = diag.events[diag.events.length - 1][1];
      check(/^bri (rx|set) 129$/.test(last), `the newest event should be the last brightness (129), got "${last}"`, run);
    },
  },

  {
    name: 'content-gen',
    what: 'device info reports content generations (feat 9): storing a custom layout bumps only "glay", a library pattern only "glib", and the live brightness is reported as "bri" — so the app can reuse its cached config/layouts/library when nothing changed; LAYOUT_GET 0xF8 answers with the layout document (feat 13), the new layout in it',
    async run() {
      const h = await handles(S3);
      const I = need(h, 'DEVICE_INFO').handle, B = need(h, 'BRIGHTNESS').handle, L = need(h, 'LAYOUT_SET').handle, G = need(h, 'LAYOUT_GET');
      // Strip 0: a 2x2 layout, LEDs 0..3. Body = [u8 strip][u16 W][u16 H][u16 count][count x i16].
      const body = [0, 2, 0, 2, 0, 4, 0, 0, 0, 1, 0, 2, 0, 3, 0];
      const frame = [body.length & 0xff, body.length >> 8, 0, 0, ...body];
      const sc = new Script().connect(CONNECT).mtu(3.05, 517).write(3.1, B, [77]);
      sc.readLong(3.4, I).write(3.6, L, frame).readLong(4.2, I);
      sc.subscribe(4.25, G.ccc).write(4.3, G.handle, [0xf8]);
      pushPattern(sc, 4.4, h, solid('EmuGen', 40), true);
      sc.readLong(5.2, I);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 5.6 });
      checkHealthy(run);
      const a = json(run, oneRead(run, I, 3.4), 'device info (before)');
      const b = json(run, oneRead(run, I, 4.2), 'device info (after layout)');
      const c = json(run, oneRead(run, I, 5.2), 'device info (after library)');
      const gens = (x) => `cfg ${x.gcfg} lay ${x.glay} lib ${x.glib}`;
      check(a.feat >= 9 && [a.gcfg, a.glay, a.glib].every(Number.isInteger), () => `device info lacks generations: ${JSON.stringify(a)}`, run);
      check(a.bri === 77, () => `device info bri ${a.bri}, want 77`, run);
      check(b.glay === a.glay + 1 && b.gcfg === a.gcfg && b.glib === a.glib, () => `after a layout: ${gens(a)} -> ${gens(b)} (want only lay +1)`, run);
      check(c.glib > b.glib && c.gcfg === b.gcfg && c.glay === b.glay, () => `after a library pattern: ${gens(b)} -> ${gens(c)} (want only lib up)`, run);

      // The layout document: every strip in one answer, framed [u16 total][u16 offset][bytes].
      const frames = run.bleOf('notify').filter((n) => n.handle === G.handle);
      check(frames.length > 0, 'no answer to LAYOUT_GET 0xF8', run);
      const total = frames[0].value.readUInt16LE(0);
      const doc = Buffer.alloc(total);
      let got = 0;
      for (const f of frames) { f.value.copy(doc, f.value.readUInt16LE(2), 4); got += f.value.length - 4; }
      check(total > 0 && got === total, `layout document: ${got} of ${total} bytes`, run);
      const d = msgpackDecode(doc);
      const s0 = d.strips?.[0];
      const map = s0?.map && [...Array(s0.map.length / 2).keys()].map((k) => Buffer.from(s0.map).readInt16LE(k * 2));
      check(c.feat >= 13 && d.v === 1 && d.strips.length >= 1 && s0.lw === 2 && s0.lh === 2 && JSON.stringify(map) === '[0,1,2,3]',
        () => `layout document: ${JSON.stringify(d, (k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : typeof v === 'bigint' ? v.toString() : v))}`, run);
    },
  },

  {
    name: 'blink-calibration',
    what: 'Blink Pins toggles the LED data pin for 10 s and restores the strip; calibration flashes steady and structured-light frames and stops',
    async run() {
      const h = await handles(S3);
      const K = need(h, 'CALIBRATION').handle;
      const shown = solid('EmuShown', 64);
      const sc = new Script().connect(CONNECT).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, shown, false);
      sc.write(4.0, need(h, 'BLINK_PINS').handle, [1]);
      sc.write(14.6, K, [1, 0xff, 40, 2]);    // start, all strips, level 40, mode 2 = steady all-on
      sc.write(15.4, K, [1, 0xff, 40, 1]);    // mode 1 = full structured-light sequence
      sc.write(17.4, K, [0]);                 // stop
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: 18.4 });
      checkHealthy(run);
      check(run.has('[Blink] START 1 pin(s)'), 'Blink Pins did not start', run);
      check(run.has('[Blink] END, LED output restored'), 'Blink Pins did not end after its 10 s', run);
      const during = framesIn(run, 4.3, 13.8);
      check(during.length === 0, `the LED driver kept sending frames while the pin was being blinked (${during.length} frames)`, run);
      // 1 s on / 1 s off for 10 s, by GPIO (the RMT output is torn down): the board sees the edges.
      check((run.report.gpioEvents ?? 0) >= 9, `only ${run.report.gpioEvents} GPIO edges on the LED pin during Blink Pins, expected ~10`, run);
      const want = await expectedRing(shown, 255);
      checkRing(run, ringMean(run, 14.1, 14.55, 'after blink'), want, 1.5, 'after Blink Pins the pattern is back', 14.1, 14.55);

      check(run.has(/\[Calib\] START strip=255 bits=6 bright=40 mode=2/) && run.has(/\[Calib\] START strip=255 bits=6 bright=40 mode=1/), 'calibration did not start both modes', run);
      const steady = ringMean(run, 14.9, 15.35, 'calibration steady');
      checkRing(run, steady, Array(RING_LEDS).fill([40, 40, 40]), 1, 'calibration mode 2 (steady all-on at level 40)', 14.9, 15.35);
      // Mode 1: an all-on frame, then frame b lights LED i iff bit b of i. Look for each bit pattern.
      const seen = new Set();
      for (const f of framesIn(run, 15.5, 17.35)) {
        const on = f.leds.map((c) => c.every((v) => v >= 30));
        const off = f.leds.map((c) => c.every((v) => v <= 1));
        if (!on.every((x, i) => x || off[i])) continue;
        const key = on.map((x) => (x ? 1 : 0)).join('');
        for (let b = 0; b < 4; b++) if (key === Array.from({ length: RING_LEDS }, (_, i) => (i >> b) & 1).join('')) seen.add(`bit${b}`);
        if (on.every(Boolean)) seen.add('all');
      }
      check(['all', 'bit0', 'bit1', 'bit2', 'bit3'].every((k) => seen.has(k)),
        () => `structured-light frames seen: ${[...seen].join(', ') || 'none'} (want all, bit0..bit3)\n${describeTimeline(timeline(run, 15.5, 17.35))}`, run);
      check(run.has('[Calib] STOP'), 'calibration did not stop', run);
      checkRing(run, ringMean(run, 17.8, 18.3, 'after calibration'), want, 1.5, 'after calibration stops the pattern is back', 17.8, 18.3);
      check((run.report.rmtTx ?? 0) > 100, `RMT transmitted only ${run.report.rmtTx} frames`, run);
    },
  },

  {
    name: 'ota-unsigned',
    what: 'a full BLE OTA the way the app streams it (MTU 517, 500-byte write-without-response chunks, 8 in flight, paced by the device\'s acks) after three quick power-ons, END_OTA_UNSIGNED: the device reboots into the new slot and marks it valid',
    async run() {
      const h = await handles(S3);
      const image = fs.readFileSync(build(S3).app);
      const sc = otaScript(h, image);
      const end = sc.lastT;
      sc.write(end, need(h, 'OTA_CONTROL').handle, 'END_OTA_UNSIGNED');
      const run = await runEmu({ name: this.name, images: await overrideOnNextBoot(), ble: true, board: 'atech14', script: sc, seconds: otaSeconds(image) + 8 });
      checkHealthy(run, { expectedResets: 1 });
      otaReboot.set(S3, run.resets[0].t);
      checkOtaTransfer(run, h, image);
      const status = otaStatus(run, h);
      check(status.includes('OTA_UNSIGNED_ACCEPTED') && status.includes('OTA_SUCCESS_REBOOTING'),
        () => `OTA status notifications: ${status.join(', ') || 'none'} (want OTA_UNSIGNED_ACCEPTED, OTA_SUCCESS_REBOOTING)`, run);
      // The new slot boots, checks itself and cancels the rollback.
      check(run.has('Boot: running app0 at 0x10000', 0), 'the first boot was not from app0', run);
      check(run.has('Boot: running app1 at 0x290000', 1), () => `after the OTA the device did not boot the new slot (app1):\n${run.find(/Boot: running.*/, 1)?.[0]}`, run);
      for (const l of ['Boot: Firmware PENDING VERIFICATION', 'All systems OK - marking firmware as valid', 'Setup complete']) {
        check(run.has(l, 1), () => `after the OTA reboot: missing "${l}"\n${run.console(1).slice(-30).join('\n')}`, run);
      }
      check(!run.has('Boot: Firmware PENDING VERIFICATION', 0), 'the first boot was already pending verification', run);
    },
  },

  {
    name: 'ota-rollback',
    what: 'an OTA whose new image never finishes its first boot (reset 1.5 s in, before "All systems OK") is rolled back by the bootloader to the previous slot',
    async run() {
      const h = await handles(S3);
      const image = fs.readFileSync(build(S3).app);
      // esp32sim is deterministic, so the reboot comes at the same emulated time as in a plain
      // unsigned OTA of this build: measure it (or reuse ota-unsigned's), then cut the next boot short.
      const tReboot = await otaRebootTime(h, image);
      const sc = otaScript(h, image);
      sc.write(sc.lastT, need(h, 'OTA_CONTROL').handle, 'END_OTA_UNSIGNED');
      sc.reboot(tReboot + 1.5);
      const run = await runEmu({ name: this.name, images: await overrideOnNextBoot(), ble: true, board: 'atech14', script: sc, seconds: tReboot + 6 });
      checkHealthy(run, { expectedResets: 2 });
      check(Math.abs(run.resets[0].t - tReboot) < 0.001, `the OTA reboot moved (t=${run.resets[0].t}, measured ${tReboot}): is the emulator still deterministic?`, run);
      check(run.has('Boot: running app1 at 0x290000', 1) && run.has('Boot: Firmware PENDING VERIFICATION', 1),
        'the interrupted boot was not the new, pending image', run);
      check(!run.has('marking firmware as valid', 1), 'the new image was marked valid before the interruption — reset earlier', run);
      check(run.has('Boot: running app0 at 0x10000', 2), () => `after the interrupted first boot the bootloader did not roll back to app0:\n${run.find(/Boot: running.*/, 2)?.[0]}`, run);
      check(!run.has('PENDING VERIFICATION', 2) && run.has('Setup complete', 2), 'the rolled-back image did not boot normally', run);
    },
  },

  {
    name: 'ota-bad-signature',
    what: 'the same transfer finalized with END_OTA and a wrong signature is refused (OTA_ERR_SIG_INVALID) and the device keeps running the old image',
    async run() {
      const h = await handles(S3);
      const image = fs.readFileSync(build(S3).app);
      const sc = otaScript(h, image);
      const end = sc.lastT;
      sc.write(end, need(h, 'OTA_SIGNATURE').handle, new Uint8Array(64).fill(0x5a));
      sc.write(end, need(h, 'OTA_CONTROL').handle, 'END_OTA');
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, board: 'atech14', script: sc, seconds: otaSeconds(image) + 6 });
      checkHealthy(run);
      checkOtaTransfer(run, h, image);
      const status = otaStatus(run, h);
      check(status.includes('OTA_SIG_RECEIVED') && status.includes('OTA_ERR_SIG_INVALID') && !status.includes('OTA_SUCCESS_REBOOTING'),
        () => `OTA status notifications: ${status.join(', ') || 'none'} (want OTA_SIG_RECEIVED then OTA_ERR_SIG_INVALID, and no reboot)`, run);
      check(run.resets.length === 0, 'the device rebooted after a refused update', run);
    },
  },

  {
    name: 'ota-signed-upgrade',
    what: 'a signed image of a newer version, with nobody at the device (test key; the emu build trusts it), is verified, installed and booted',
    async run() {
      const h = await handles(S3);
      const image = releaseImage('fwv0.1.201');
      const sc = otaScript(h, image);
      sc.write(sc.lastT, need(h, 'OTA_SIGNATURE').handle, signImage(image)).write(sc.lastT, need(h, 'OTA_CONTROL').handle, 'END_OTA');
      const run = await runEmu({ name: this.name, images: runningRelease('fwv0.1.200'), ble: true, board: 'atech14', script: sc, seconds: otaSeconds(image) + 8 });
      checkHealthy(run, { expectedResets: 1 });
      check(otaStatus(run, h).includes('OTA_SUCCESS_REBOOTING'), () => `OTA status: ${otaStatus(run, h).join(', ')}`, run);
      check(run.has('Boot: running app1 at 0x290000', 1) && run.has('All systems OK - marking firmware as valid', 1), 'the upgrade did not boot', run);
    },
  },

  {
    name: 'ota-rules',
    what: 'signed updates only go up, and unsigned ones are refused, unless the override is open: an older release, one from before versions were tagged, and an unsigned image',
    async run() {
      const h = await handles(S3);
      const S = need(h, 'OTA_SIGNATURE').handle, O = need(h, 'OTA_CONTROL').handle;
      // Refusals come before the signature check, so the start of an image (with the tag) will do.
      const head = (v) => { const im = releaseImage(v); return im.subarray(0, Math.max(im.indexOf('\x01CBFW=fwv', 0, 'latin1'), 0) + 4000); };
      const tries = [['older', head('fwv0.1.199'), true], ['untagged', releaseImage(null).subarray(0, 20000), true], ['unsigned', head('fwv0.1.201'), false]];
      const more = [['same', head('fwv0.1.200'), true], ['newer', head('fwv0.1.201'), true]];
      // Spaced out: a new update within a few ms of the last one's end resets NimBLE's host in the
      // emulator (rc=12; so does ABORT_OTA, and did before any of this). The app never does that.
      const script = (list) => {
        const sc = new Script().connect(4.5).mtu(4.55, 517).subscribe(4.6, need(h, 'OTA_DATA').ccc).subscribe(4.6, need(h, 'OTA_STATUS').ccc);
        const D = need(h, 'OTA_DATA').handle;
        let acks = 0, t = 4.7;
        for (const [, im, signed] of list) {
          for (let k = 0; k * OTA_CHUNK < im.length; k++) {
            sc.awaitNotify(t, D, Math.max(0, acks - OTA_WINDOW + 1)).writeCmd(t, D, im.subarray(k * OTA_CHUNK, (k + 1) * OTA_CHUNK));
            acks++;
          }
          sc.awaitNotify(t, D, acks);
          if (signed) sc.write(t, S, new Uint8Array(64).fill(0x5a));
          sc.write(t, O, signed ? 'END_OTA' : 'END_OTA_UNSIGNED');
          t += im.length / 15_000 + 2.5;
        }
        sc.lastT = t;
        return sc;
      };
      const start = (name, images, list) => { const sc = script(list); return runEmu({ name, images, ble: true, board: 'atech14', script: sc, seconds: sc.lastT }); };
      const [shut, open] = await Promise.all([
        start('ota-rules-shut', runningRelease('fwv0.1.200'), [...tries, ...more]),
        start('ota-rules-open', { ...(await overrideOnNextBoot()), app: runningRelease('fwv0.1.200').app }, tries),
      ]);
      const verdict = (run) => otaStatus(run, h).filter((x) => !['OTA_STARTED_READY', 'OTA_SIG_RECEIVED'].includes(x));
      checkHealthy(shut);
      check(verdict(shut).join() === 'OTA_ERR_DOWNGRADE,OTA_ERR_DOWNGRADE,OTA_ERR_UNSIGNED_BLOCKED,OTA_ERR_SIG_INVALID,OTA_ERR_SIG_INVALID', () => `override shut: ${verdict(shut).join(', ')}`, shut);
      const v = verdict(open);
      check(v[0] === 'OTA_ERR_SIG_INVALID' && v[1] === 'OTA_ERR_SIG_INVALID' && v[2] === 'OTA_UNSIGNED_ACCEPTED' && !v.some((x) => /DOWNGRADE|BLOCKED/.test(x)), () => `override open: ${v.join(', ')}`, open);
    },
  },

  {
    name: 'c3-boot',
    what: 'ESP32-C3 (single core, RISC-V) boots with BLE, advertises, connects and serves device info',
    async run() {
      const h = await handles(C3, 'c3');
      const I = need(h, 'DEVICE_INFO').handle;
      const sc = new Script('c3').connect(CONNECT).readLong(CONNECT + 0.1, I);
      const run = await runEmu({ name: this.name, chip: 'c3', images: build(C3), ble: true, script: sc, seconds: 5 });
      checkHealthy(run);
      check(run.has('Setup complete') && run.has('Cores: 1'), () => `C3 did not finish setup as a single-core chip\n${run.tail()}`, run);
      const name = bootName(run);
      checkAdvertName(run, adverts(run, 0).slice(0, 1), name, 'C3 boot advertisement');
      const info = json(run, oneRead(run, I, CONNECT), 'C3 device info');
      check(info.chip === 'esp32c3' && info.name === name, () => `C3 device info: ${JSON.stringify(info)}`, run);
    },
  },

  {
    name: 'apa102-spi',
    what: 'APA102 strips use hardware SPI on the pins they are wired to, at the configured clock, with valid frames; a second 4-wire strip and one on pins that cannot drive an output fall back to bit-bang; the SPI clock setting survives a reboot',
    async run() {
      const h = await handles(S3);
      const SET = need(h, 'LED_CONFIG_SET').handle, GET = need(h, 'LED_CONFIG_GET').handle;
      const N = 40, DATA = 15, CLOCK = 16, KHZ = 4000;
      const strip = (o) => ({ cs: 25, co: 0, rmt: 0, ort: 0, gm: 100, wp: 0xffffff, de: false, h: 1, ...o });
      // Order matters: the unusable-pin strip (clock and data on one pin) comes first and must
      // not take the SPI peripheral.
      const cfg = { gb: 255, strips: [
        strip({ pin: 21, clk: 21, num: 4, w: 4 }),                     // clock and data on one pin
        strip({ pin: DATA, clk: CLOCK, num: N, w: N, khz: KHZ }),      // gets hardware SPI
        strip({ pin: 17, clk: 18, num: 8, w: 8 }),                     // SPI already taken
      ] };
      const T_CFG = 3.6, REBOOT = 6.0, RECONNECT = 9.5;
      const sc = new Script().connect(CONNECT).mtu(CONNECT + 0.05, 517).write(3.1, need(h, 'BRIGHTNESS').handle, [255]);
      pushPattern(sc, 3.2, h, solid('EmuRed', 0), false);
      sc.write(T_CFG, SET, msgpackEncode(cfg)).readLong(4.6, GET)
        .reboot(REBOOT).connect(RECONNECT).mtu(RECONNECT + 0.05, 517).readLong(RECONNECT + 0.2, GET);
      const run = await runEmu({ name: this.name, images: build(S3), ble: true, script: sc, seconds: RECONNECT + 0.8,
                                 env: { ESP32SIM_SPI_LOG: '1' } });
      checkHealthy(run, { expectedResets: 1 });

      // What the device says about each strip, before and after the reboot.
      for (const [t0, when] of [[4.6, 'after the save'], [RECONNECT, 'after the reboot']]) {
        const got = msgpackDecode(oneRead(run, GET, t0, `LED config ${when}`));
        const s = got.strips || [];
        check(s.length === 3, () => `${when}: ${s.length} strips read back: ${JSON.stringify(got)}`, run);
        check(s[0].drv === 'bitbang' && s[1].drv === 'spi' && s[2].drv === 'bitbang',
          () => `${when}: drivers ${s.map((x) => x.drv).join(', ')}; expected bitbang (bad pins), spi, bitbang (SPI taken)`, run);
        check(s[1].khz === KHZ && s[0].khz === 0, () => `${when}: khz ${s.map((x) => x.khz).join(', ')}; expected 0, ${KHZ}, 0`, run);
      }
      check(run.has(`LED strip (data ${DATA}, clock ${CLOCK}): hardware SPI at ${KHZ} kHz`), 'no "hardware SPI" line for the SPI strip', run);
      check(run.has('LED strip (data 21, clock 21): these pins can\'t carry hardware SPI; using bit-bang'), 'no fallback line for the unusable pins', run);
      check(run.has('LED strip (data 17, clock 18): hardware SPI is taken by another 4-wire strip; using bit-bang'), 'no fallback line for the second strip', run);

      // Every SPI transaction after the save went out on the strip's own pins, at its clock.
      const tx = run.spi.filter((x) => x.t > T_CFG && x.t < REBOOT);
      check(tx.length > 0, 'no SPI transactions after the LED config was saved', run);
      const wrongPins = tx.filter((x) => x.sclk !== 1n << BigInt(CLOCK) || x.mosi !== 1n << BigInt(DATA));
      check(!wrongPins.length, () => `SPI routed to sclk=0x${wrongPins[0].sclk.toString(16)} mosi=0x${wrongPins[0].mosi.toString(16)}; expected GPIO ${CLOCK}/${DATA}`, run);
      const hz = (c) => (c >>> 31) ? 80e6 : 80e6 / ((((c >>> 18) & 0xf) + 1) * (((c >>> 12) & 0x3f) + 1));
      const rates = [...new Set(tx.map((x) => hz(x.clock)))];
      check(rates.length === 1 && Math.abs(rates[0] - KHZ * 1000) <= KHZ * 1000 * 0.05,
        () => `SPI clock ${rates.map((r) => (r / 1e6).toFixed(3) + ' MHz').join(', ')}; expected ${KHZ / 1000} MHz`, run);

      // Decode the APA102 stream: start frame (4 x 0x00), N pixels of [0xE0|level, B, G, R],
      // then reset + end frames of zeros: at least N/2 more clock edges so the last pixel latches.
      const stream = Buffer.concat(tx.map((x) => x.bytes));
      const frames = [];
      for (let i = 0; i + 4 + N * 4 <= stream.length; i++) {
        if (stream.readUInt32BE(i) !== 0 || (stream[i + 4] & 0xe0) !== 0xe0) continue;
        const px = [];
        for (let k = 0; k < N; k++) {
          const o = i + 4 + k * 4;
          if ((stream[o] & 0xe0) !== 0xe0) break;
          px.push({ level: stream[o] & 0x1f, rgb: [stream[o + 3], stream[o + 2], stream[o + 1]] });
        }
        if (px.length !== N) continue;
        const tail = stream.subarray(i + 4 + N * 4, i + 4 + N * 4 + 4 + Math.ceil(N / 16));
        frames.push({ px, tailOk: tail.length === 4 + Math.ceil(N / 16) && tail.every((b) => b === 0) });
        i += 3 + N * 4;
      }
      check(frames.length >= 10, `only ${frames.length} whole APA102 frames of ${N} pixels on the wire (${stream.length} bytes)`, run);
      check(frames.every((f) => f.tailOk), 'an APA102 frame was not followed by its reset + end frame', run);
      const last = frames.at(-1).px;
      const bad = last.findIndex((p) => p.level !== 31 || !(p.rgb[0] >= 200 && p.rgb[1] <= 8 && p.rgb[2] <= 8));
      check(bad < 0, () => `pixel ${bad} of the last frame is level ${last[bad].level} rgb ${fmt(last[bad].rgb)}; expected full-level red (the pattern)`, run);
    },
  },

  {
    name: 'c3-override',
    what: 'the C3\'s BOOT button (GPIO9) held for 5 s after power-on opens the override',
    async run() {
      const X = need(await handles(C3, 'c3'), 'SECURITY').handle;
      const sc = new Script('c3').at(0.1, 'gpio 9 1').at(4, 'gpio 9 0').at(10, 'gpio 9 1').connect(11).mtu(11.05, 517).readLong(11.1, X);
      const run = await runEmu({ name: this.name, chip: 'c3', images: build(C3), ble: true, script: sc, seconds: 11.8 });
      checkHealthy(run);
      const st = json(run, oneRead(run, X, 11.1, 'security status'), 'security status');
      check(st.boot === 9 && st.ovr > 590 && run.has('override open (button)'), () => `after holding BOOT: ${JSON.stringify(st)}`, run);
    },
  },

  {
    name: 'esp32-boot',
    what: 'classic ESP32 boots through LittleFS, config, LEDs and the renderer to the NimBLE init (esp32sim has no classic BLE controller)',
    async run() {
      const run = await runEmu({ name: this.name, chip: 'esp32', images: build('esp32dev'), seconds: 4,
                                 extra: ['--no-reboot', '--trace-fn', 'btdm_rom_ref_init$'] });
      checkClassicToBleInit(run, 'esp32dev build');
      check(run.fn.some((f) => f.name === 'btdm_rom_ref_init'),
        'the run never reached the BT controller init — whatever stopped it was not the documented emulator gap', run);
    },
  },

  {
    name: 'release-images',
    what: 'the published factory images (gh-pages manifest) boot to the NimBLE init on S3, C3 and ESP32',
    async run() {
      const url = process.env.RELEASE_MANIFEST_URL || 'https://chromabay.app/firmware/esp32/chromabay-manifest.json';
      const manifest = await (await fetchOk(url)).json();
      const dir = path.join(OUT_DIR, 'release', manifest.version);
      fs.mkdirSync(dir, { recursive: true });
      const chips = { 'ESP32': 'esp32', 'ESP32-S3': 's3', 'ESP32-C3': 'c3' };
      const seen = [];
      for (const b of manifest.builds) {
        const chip = chips[b.chipFamily];
        if (!chip) throw new TestFailure(`manifest has a chip family this test does not know: ${b.chipFamily}`);
        const part = b.parts.find((p) => p.offset === 0);
        const file = path.join(dir, `${chip}-factory.bin`);
        if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(await (await fetchOk(part.path)).arrayBuffer()));
        const run = await runEmu({ name: `${this.name}-${chip}`, chip, images: { flashImage: file }, seconds: 4,
                                   extra: chip === 'esp32' ? ['--no-reboot'] : [] });
        check(run.has(`ChromaBay ${manifest.version} starting`), `${b.chipFamily} factory image did not print "ChromaBay ${manifest.version} starting"`, run);
        if (chip === 'esp32') checkClassicToBleInit(run, `${manifest.version} factory image`);
        else {
          // No ELF, so no virtual BLE: the firmware waits in NimBLEDevice::init for a controller.
          checkHealthy(run);
          checkBootToBleInit(run, `${b.chipFamily} ${manifest.version} factory image`);
        }
        seen.push(b.chipFamily);
      }
      check(seen.length === 3, `manifest lists ${seen.join(', ')}; expected ESP32, ESP32-S3 and ESP32-C3`);
    },
  },

  {
    name: 'fw-version',
    what: 'host unit test of the "upgrades only" version check (esp32/test/fw_version_test.cpp)',
    async run() {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const exe = path.join(OUT_DIR, 'fw_version_test');
      const cc = spawnSync(process.env.CXX || 'c++', ['-std=c++11', '-O1', '-Wall', path.join(ROOT, 'esp32/test/fw_version_test.cpp'), '-o', exe], { encoding: 'utf8' });
      check(cc.status === 0, `fw_version_test.cpp did not compile:\n${cc.stderr}`);
      const r = spawnSync(exe, { encoding: 'utf8' });
      check(r.status === 0, `fw_version_test failed:\n${r.stdout.slice(-2000)}`);
    },
  },

  {
    name: 'lane-repack',
    what: 'host unit test of the lane re-packer (esp32/test/lane_repack_test.cpp)',
    async run() {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const exe = path.join(OUT_DIR, 'lane_repack_test');
      const cc = spawnSync(process.env.CXX || 'c++', ['-std=c++17', '-O1', '-Wall', path.join(ROOT, 'esp32/test/lane_repack_test.cpp'), '-o', exe], { encoding: 'utf8' });
      check(cc.status === 0, `lane_repack_test.cpp did not compile:\n${cc.stderr}`);
      const r = spawnSync(exe, { encoding: 'utf8' });
      fs.writeFileSync(path.join(OUT_DIR, 'lane-repack.log'), r.stdout + r.stderr);
      const fails = r.stdout.split('\n').filter((l) => l.startsWith('FAIL'));
      check(r.status === 0, `lane_repack_test failed (${fails.length} checks):\n${fails.join('\n') || r.stdout.slice(-2000)}`);
    },
  },

  {
    name: 'audio',
    what: 'host unit test of the audio analyzer and audio automation (esp32/test/audio_test.cpp)',
    async run() {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const exe = path.join(OUT_DIR, 'audio_test');
      const cc = spawnSync(process.env.CXX || 'c++', ['-std=c++17', '-O1', '-Wall', path.join(ROOT, 'esp32/test/audio_test.cpp'), '-o', exe], { encoding: 'utf8' });
      check(cc.status === 0, `audio_test.cpp did not compile:\n${cc.stderr}`);
      const r = spawnSync(exe, { encoding: 'utf8' });
      fs.writeFileSync(path.join(OUT_DIR, 'audio.log'), r.stdout + r.stderr);
      const fails = r.stdout.split('\n').filter((l) => l.startsWith('FAIL'));
      check(r.status === 0, `audio_test failed (${fails.length} checks):\n${fails.join('\n') || r.stdout.slice(-2000)}`);
    },
  },

  {
    name: 'motion',
    what: 'host unit test of motion reactivity: mount, processor, simulation, motion shapes, Sand / Fluid / Motion / G-Force nodes (esp32/test/motion_test.cpp)',
    async run() {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const exe = path.join(OUT_DIR, 'motion_test');
      const cc = spawnSync(process.env.CXX || 'c++', ['-std=c++17', '-O1', '-Wall', '-DESP32_BUILD', '-I' + path.join(ROOT, 'esp32/test/host'),
        path.join(ROOT, 'esp32/test/motion_test.cpp'), '-o', exe], { encoding: 'utf8' });
      check(cc.status === 0, `motion_test.cpp did not compile:\n${cc.stderr}`);
      const r = spawnSync(exe, { encoding: 'utf8' });
      fs.writeFileSync(path.join(OUT_DIR, 'motion.log'), r.stdout + r.stderr);
      const fails = r.stdout.split('\n').filter((l) => l.startsWith('FAIL'));
      check(r.status === 0, `motion_test failed (${fails.length} checks):\n${fails.join('\n') || r.stdout.slice(-2000)}`);
    },
  },
  {
    name: 'sk9822-hd',
    what: 'host unit test of the SK9822 per-pixel 5-bit current level split (esp32/test/sk9822_hd_test.cpp)',
    async run() {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const exe = path.join(OUT_DIR, 'sk9822_hd_test');
      const cc = spawnSync(process.env.CXX || 'c++', ['-std=c++17', '-O1', '-Wall', path.join(ROOT, 'esp32/test/sk9822_hd_test.cpp'), '-o', exe], { encoding: 'utf8' });
      check(cc.status === 0, `sk9822_hd_test.cpp did not compile:\n${cc.stderr}`);
      const r = spawnSync(exe, { encoding: 'utf8' });
      fs.writeFileSync(path.join(OUT_DIR, 'sk9822-hd.log'), r.stdout + r.stderr);
      const fails = r.stdout.split('\n').filter((l) => l.startsWith('FAIL'));
      check(r.status === 0, `sk9822_hd_test failed (${fails.length} checks):\n${fails.join('\n') || r.stdout.slice(-2000)}`);
    },
  },
];

// ---- Owner and override ----------------------------------------------------------------------

const OWNER = new Uint8Array(32).fill(7), STRANGER = new Uint8Array(32).fill(9);
const pubOf = (k) => p256.getPublicKey(k, false).slice(1);
const hex = (b) => Buffer.from(b).toString('hex');

/** What the security scenarios share: handles, the device's id, flash images, signed requests. */
let secShared;
function sec() {
  return secShared ??= (async () => {
    const h = await handles(S3);
    const images = build(S3);
    const X = need(h, 'SECURITY').handle, I = need(h, 'DEVICE_INFO').handle;
    const first = await runEmu({ name: 'security-id', images, ble: true, board: 'atech14', script: new Script().connect(CONNECT).mtu(3.05, 517).readLong(3.1, I), seconds: 3.6 });
    const id = json(first, oneRead(first, I, 3.1, 'device info'), 'device info').id;
    const flash = (n) => path.join(OUT_DIR, `security-${n}.flash`);
    const on = (n) => ({ flashImage: flash(n), app: images.app, elf: images.elf });
    const status = (run, t) => json(run, oneRead(run, X, t, `security status at ${t}`), 'security status');
    const request = ({ op, arg = 0, key, bad }, nonce) => {
      const pub = pubOf(op === 1 ? key : OWNER);
      const m = Buffer.concat([Buffer.from('ChromaBay-sec-v1'), Buffer.from([op, arg]), Buffer.from(id), Buffer.from(nonce, 'hex'), Buffer.from(pub)]);
      const sig = p256.sign(m, key, { prehash: true, format: 'compact' });
      if (bad) sig[40] ^= 1;
      return Buffer.concat([Buffer.from([op, arg]), op === 1 ? Buffer.from(pub) : Buffer.alloc(0), Buffer.from(sig)]);
    };
    // A script is fixed before the emulator starts, but a signature needs the challenge. The
    // emulated chip's random numbers are the same every run, so: run up to each signature, learn
    // that challenge, and run again with it signed.
    const signedRun = async (opts, requests, start) => {
      const nonces = [];
      for (;;) {
        const sc = new Script();
        start(sc);
        let last = 0;
        for (let i = 0; i <= nonces.length && i < requests.length; i++) {
          const r = requests[i];
          sc.readLong(r.t, X);
          last = r.t;
          if (i < nonces.length) { sc.write(r.t + 0.1, X, request(r, nonces[i])); r.after?.(sc); }
        }
        const done = nonces.length === requests.length;
        const run = await runEmu({ images, ...opts, script: sc, ble: true, board: 'atech14', seconds: done ? opts.seconds : last + 0.4 });
        if (done) return run;
        nonces.push(status(run, requests[nonces.length].t).nonce);
      }
    };
    const N = (n) => need(h, n).handle;
    return { h, id, X, I, B: N('BRIGHTNESS'), D: N('DIAGNOSTICS'), C: N('COMM_CONFIG'), O: N('OTA_CONTROL'), N: N('DEVICE_NAME'), flash, on, status, signedRun };
  })();
}

/** The device's own white flashes on the ring: [{ t, s: how long }]. */
function whiteFlashes(run, t0, t1) {
  return timeline(run, t0, t1, 6).filter((x) => x.uniform && Math.min(...x.uniform) > 20 && Math.max(...x.uniform) - Math.min(...x.uniform) < 12)
    .map((x) => ({ t: x.t0, s: x.t1 - x.t0 }));
}
function isGreen(c) { const [r, g, b] = onWire(c); return g > 20 && r < 5 && b < 5; }

/** Images of a device that has been switched on twice, briefly: the next power-on opens the override. */
let twicePowered;
function overrideOnNextBoot() {
  return twicePowered ??= (async () => {
    const im = build(S3), at = (i) => path.join(OUT_DIR, `power-twice-${i}.flash`);
    await runEmu({ name: 'power-twice-1', images: im, seconds: 1, flashOut: at(1) });
    await runEmu({ name: 'power-twice-2', images: { flashImage: at(1), app: im.app, elf: im.elf }, seconds: 1, flashOut: at(2) });
    return { flashImage: at(2), app: im.app, elf: im.elf };
  })();
}

/** This build as release `version` (null: from before versions were tagged). */
const releaseImage = (version) => imageWithVersion(fs.readFileSync(build(S3).app), version);
function runningRelease(version) {
  const app = path.join(OUT_DIR, `release-${version}.bin`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(app, releaseImage(version));
  return { ...build(S3), app };
}
/** With the private half of the emulator builds' FIRMWARE_PUBLIC_KEY (firmware_version.h). */
const signImage = (image) => p256.sign(image, new Uint8Array(32).fill(0x11), { prehash: true, format: 'compact' });

// ---- OTA ------------------------------------------------------------------------------------

// What the app does (streamFirmwareOverBle in src/lib/ble.ts): 500-byte chunks written without
// response, at most OTA_WINDOW = 8 unacknowledged, each acked by a notify on OTA_DATA.
const OTA_CHUNK = 500, OTA_WINDOW = 8;
// Emulated time for the transfer: the paced link moves ~21 KB/s (1.3 MB took ~60 s), so the
// budget follows the image rather than a fixed figure that a growing image outruns.
const otaSeconds = (image) => Math.ceil(image.length / 18_000) + 10;

function otaScript(h, image) {
  const data = need(h, 'OTA_DATA'), st = need(h, 'OTA_STATUS');
  const sc = new Script().connect(CONNECT).mtu(CONNECT + 0.05, 517)
    .subscribe(CONNECT + 0.1, data.ccc).subscribe(CONNECT + 0.1, st.ccc);
  const t = CONNECT + 0.2;
  const chunks = Math.ceil(image.length / OTA_CHUNK);
  for (let k = 0; k < chunks; k++) {
    if (k >= OTA_WINDOW) sc.awaitNotify(t, data.handle, k - OTA_WINDOW + 1); // room in the window
    sc.writeCmd(t, data.handle, image.subarray(k * OTA_CHUNK, (k + 1) * OTA_CHUNK));
  }
  sc.awaitNotify(t, data.handle, chunks); // every chunk acked
  sc.lastT = t;                           // BLE commands queue, so the finalize goes at the same time
  return sc;
}

const otaReboot = new Map();
async function otaRebootTime(h, image) {
  if (!otaReboot.has(S3)) {
    const sc = otaScript(h, image);
    sc.write(sc.lastT, need(h, 'OTA_CONTROL').handle, 'END_OTA_UNSIGNED');
    const run = await runEmu({ name: 'ota-reboot-timing', images: await overrideOnNextBoot(), ble: true, board: 'atech14', script: sc, seconds: otaSeconds(image) + 4 });
    check(run.resets.length === 1, 'measuring the OTA reboot: the device did not reboot', run);
    otaReboot.set(S3, run.resets[0].t);
  }
  return otaReboot.get(S3);
}

function otaStatus(run, h) {
  const st = need(h, 'OTA_STATUS').handle;
  return run.bleOf('notify').filter((n) => n.handle === st).map((n) => n.value.toString());
}

function checkOtaTransfer(run, h, image) {
  const acks = run.bleOf('notify').filter((n) => n.handle === need(h, 'OTA_DATA').handle).length;
  const chunks = Math.ceil(image.length / OTA_CHUNK);
  check(run.bleOf('other').every((e) => !/exceeds ATT_MTU/.test(e.text)), 'a chunk did not fit the negotiated MTU', run);
  check(run.ble.some((e) => e.kind === 'other' && e.text === 'mtu 517'), 'the MTU exchange did not reach 517', run);
  check(acks === chunks, () => `the device acked ${acks} of ${chunks} chunks (${image.length} bytes)\n${run.tail(15)}`, run);
  check(run.has('First OTA data packet received. Starting OTA process...'), 'the OTA never started', run);
}

// ---- Boot-to-NimBLE checks (no BLE controller) ---------------------------------------------

// setup() prints these on the way to NimBLEDevice::init; "Button pin:" is the last line before it.
const PRE_BLE = ['LittleFS formatted and mounted', '[ConfigManager] Default config file created successfully.',
                 'LED strips: 1', 'Pattern renderer initialized', 'Device name: ChromaBay_', 'Button pin:'];

function checkBootToBleInit(run, what) {
  for (const l of PRE_BLE) check(run.has(l, 0), () => `${what}: never printed "${l}" on the way to the NimBLE init\n${run.tail()}`, run);
}

/**
 * The classic ESP32 gets to NimBLEDevice::init and then faults inside the BT controller's ROM
 * init (btdm_rom_ref_init): esp32sim's virtual controller covers S3/C3/C6 only. Everything up to
 * that point must be clean; the fault after it is the emulator gap, written up in the notes.
 */
function checkClassicToBleInit(run, what) {
  checkBootToBleInit(run, what);
  const lines = run.console(0);
  const cut = lines.findIndex((l) => l.startsWith('Button pin:'));
  checkHealthy(run, { lines: lines.slice(0, cut + 1), expectedResets: run.resets.length });
  check(run.resets.length <= 1, `${what}: ${run.resets.length} resets with --no-reboot`, run);
}

async function fetchOk(url) {
  const r = await fetch(url);
  if (!r.ok) throw new TestFailure(`GET ${url}: HTTP ${r.status}`);
  return r;
}
