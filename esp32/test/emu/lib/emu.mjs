// Running the firmware in esp32sim and reading what came out. No test logic here: scenarios
// (../scenarios.mjs) script a run, and assert on the Run this returns.
//
// Everything the emulator and the firmware print goes to ONE file descriptor, so the console,
// the [ble] events and the [leds] frames stay in the order they happened.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const SIM_DIR = process.env.ESP32SIM_DIR || path.join(ROOT, 'esp32/test/emu/.esp32sim');
export const OUT_DIR = process.env.EMU_OUT_DIR || path.join(ROOT, 'esp32/test/emu/out');
export const BUILD_DIR = path.join(ROOT, 'esp32/.pio/build');

// The service every ChromaBay advertises (SERVICE_UUID in main.cpp).
export const SERVICE_UUID = 'a0be83e4-8dc9-47f0-ab40-b19721d20ed1';

const CHIPS = {
  s3:    { bin: 'esp32sim',    args: ['--chip', 's3'],    rom: 'esp32s3_rev0_rom.elf', flashMb: 8, resetPoke: 'poke 60008000 80000000' },
  c3:    { bin: 'esp32sim-c3', args: [],                  rom: 'esp32c3_rev3_rom.elf', flashMb: 4, resetPoke: 'poke 60008000 80000000' },
  esp32: { bin: 'esp32sim',    args: ['--chip', 'esp32'], rom: 'esp32_rev300_rom.elf', flashMb: 4, resetPoke: 'poke 3ff48000 80000000' },
};

// Lines the emulator prints itself; everything else is the firmware's console.
const EMU_LINE = /^\[(emu|ble|leds|spi|script|irq|fn|stub)\]/;

export class TestFailure extends Error {
  constructor(message, run) { super(message); this.run = run; }
}

/** Fail with a message unless `cond`. `run` attaches the log to the report. */
export function check(cond, message, run) {
  if (!cond) throw new TestFailure(typeof message === 'function' ? message() : message, run);
}

/** The images of a PlatformIO env, or a failure that says how to build them. */
export function build(env) {
  const dir = path.join(BUILD_DIR, env);
  const files = { bootloader: 'bootloader.bin', ptable: 'partitions.bin', app: 'firmware.bin', elf: 'firmware.elf' };
  const out = {};
  for (const [k, f] of Object.entries(files)) {
    out[k] = path.join(dir, f);
    if (!fs.existsSync(out[k])) throw new TestFailure(`missing ${out[k]} — build it first: cd esp32 && pio run -e ${env}`);
  }
  return out;
}

// ---- Scripts -------------------------------------------------------------------------------

/** An esp32sim --script, in emulated seconds. BLE commands queue and run one at a time. */
export class Script {
  constructor(chip = 's3') { this.chip = chip; this.lines = []; this.attMtu = 23; }
  at(t, cmd) { this.lines.push([t, cmd]); return this; }
  connect(t) { return this.at(t, 'ble connect'); }
  discover(t) { return this.at(t, 'ble discover'); }
  read(t, handle) { return this.at(t, `ble read ${hex16(handle)}`); }
  readLong(t, handle) { return this.at(t, `ble read-long ${hex16(handle)}`); }
  subscribe(t, ccc) { return this.at(t, `ble subscribe ${hex16(ccc)}`); }
  /** Exchange MTU, offering `mtu`. Later writes may then carry up to MTU - 3 bytes (the
   *  firmware offers 517, so the result is what we offer). */
  mtu(t, mtu) { this.attMtu = mtu; return this.at(t, `ble mtu ${mtu}`); }
  write(t, handle, bytes) { return this.at(t, `ble write ${hex16(handle)} ${this.#payload(bytes)}`); }
  /** Write Command: no response, like the app's writeWithoutResponse. */
  writeCmd(t, handle, bytes) { return this.at(t, `ble write-cmd ${hex16(handle)} ${this.#payload(bytes)}`); }
  /** Hold later BLE commands until `count` notifications in all have arrived on `handle`. */
  awaitNotify(t, handle, count) { return this.at(t, `ble await-notify ${hex16(handle)} ${count}`); }
  #payload(bytes) {
    const b = toBytes(bytes);
    // One ATT write carries at most ATT_MTU - 3 bytes: 20 until an mtu exchange. Chunk before here.
    const max = this.attMtu - 3;
    if (b.length === 0 || b.length > max) throw new Error(`BLE write of ${b.length} bytes: must be 1..${max} (MTU ${this.attMtu})`);
    return Buffer.from(b).toString('hex');
  }
  /** A software system reset, as the firmware's own esp_restart() would cause. Flash survives. */
  reboot(t) { return this.at(t, CHIPS[this.chip].resetPoke); }
  text() {
    return this.lines.map((l, i) => [...l, i]).sort((a, b) => a[0] - b[0] || a[2] - b[2])
      .map(([t, c]) => `${t.toFixed(3)} ${c}`).join('\n') + '\n';
  }
}

export function hex16(h) { return '0x' + h.toString(16).padStart(4, '0'); }
export function toBytes(v) {
  if (typeof v === 'string') return new TextEncoder().encode(v);
  if (v instanceof Uint8Array) return v;
  return Uint8Array.from(v);
}

// ---- Running -------------------------------------------------------------------------------

/**
 * Run the emulator to completion.
 *   name        scenario name: the log lands in OUT_DIR/<name>.log
 *   chip        's3' | 'c3' | 'esp32'
 *   images      build(env) result; or { flashImage } for a whole-flash dump (no ELF, so no BLE);
 *               or { flashImage, app, elf }: the dump with `app` written into app0 (0x10000),
 *               i.e. new firmware on an existing device's flash
 *   flashOut    write the flash to this file when the run ends
 *   ble         virtual BLE controller (needs the ELF)
 *   board       esp32sim board model ('atech14' for the S3 LED ring)
 *   script      a Script
 *   seconds     emulated seconds to run
 *   extra       more CLI args
 *   env         more environment for the emulator (e.g. { ESP32SIM_SPI_LOG: '1' })
 */
export async function runEmu({ name, chip = 's3', images, ble = false, board, script, seconds, extra = [], flashOut, env = {} }) {
  const c = CHIPS[chip];
  const exe = path.join(SIM_DIR, 'target/release', c.bin);
  const rom = path.join(SIM_DIR, 'web/wasm/fw', c.rom);
  for (const f of [exe, rom]) {
    if (!fs.existsSync(f)) throw new TestFailure(`missing ${f} — run esp32/test/emu/setup-esp32sim.sh (or set ESP32SIM_DIR)`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const args = [...c.args, '--boot', 'rom', '--rom', rom, '--flash-mb', String(c.flashMb)];
  if (images.flashImage) {
    args.push('--flash-image', images.flashImage);
    if (images.app) args.push('--flash-at', `0x10000=${images.app}`);
    if (images.elf) args.push('--elf', images.elf);
  } else args.push('--bootloader', images.bootloader, '--ptable', images.ptable, '--app', images.app, '--elf', images.elf);
  if (flashOut) args.push('--flash-out', flashOut);
  if (ble) args.push('--ble');
  if (board) args.push('--board', board);
  // Real boards hold their buttons (GPIO42 and BOOT on the S3) up; esp32sim has no pull-ups, so
  // it reads an untouched one as pressed. A script that moves one itself is left to it.
  if (chip === 's3') {
    script ??= new Script();
    for (const pin of [42, 0]) if (!script.lines.some(([t, l]) => t <= 0.5 && l.startsWith(`gpio ${pin} `))) script.at(0.1, `gpio ${pin} 1`);
  }
  if (script && script.lines.length) {
    const sp = path.join(OUT_DIR, `${name}.script.txt`);
    fs.writeFileSync(sp, script.text());
    args.push('--script', sp);
  }
  args.push('--console', 'all', '--max-seconds', String(seconds), '--no-dump', ...extra);

  const logPath = path.join(OUT_DIR, `${name}.log`);
  const fd = fs.openSync(logPath, 'w');
  fs.writeSync(fd, `# ${exe} ${args.join(' ')}\n`);
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const p = spawn(exe, args, { stdio: ['ignore', fd, fd], env: { ...process.env, ESP32SIM_LED_LOG: '1', ESP32SIM_UDP_LOG: '1', ...env } });
    // Emulated time runs well ahead of wall time; this only catches a wedged emulator.
    const wall = setTimeout(() => p.kill('SIGKILL'), Math.max(120, seconds * 20) * 1000);
    p.on('exit', (code, sig) => { clearTimeout(wall); resolve(sig ? `signal ${sig}` : code); });
  });
  fs.closeSync(fd);
  const run = new Run(name, fs.readFileSync(logPath, 'utf8'), logPath, (Date.now() - t0) / 1000);
  check(code === 0, `esp32sim exited with ${code} (see ${logPath})`, run);
  return run;
}

// ---- Reading a run -------------------------------------------------------------------------

export class Run {
  constructor(name, text, logPath, wallSeconds) {
    this.name = name;
    this.logPath = logPath;
    this.wallSeconds = wallSeconds;
    this.lines = text.split('\n');
    this.ble = [];      // { t, kind, ... }
    this.frames = [];   // { t, n, leds: [[r,g,b] x12] } in physical ring order
    this.spi = [];      // { t, sclk, mosi, clock, bytes } GP-SPI2 transactions (ESP32SIM_SPI_LOG)
    this.udp = [];      // { t, port, bytes } datagrams the firmware sent to the gateway (ESP32SIM_UDP_LOG)
    this.resets = [];   // { t, cause, line }  chip resets, in order
    this.fn = [];       // { t, name } --trace-fn calls
    this.boots = [[]];  // console lines, one array per boot
    this.report = {};   // from the exit report
    this.stopped = false;
    // The guest's console and the emulator's own lines share one file descriptor, and the guest
    // may be mid-line when the emulator prints: "Butt[ble] t=3.2s notification ...on pin". Split
    // such lines at the emulator's markers so no [ble]/[leds] event is lost.
    for (const raw of this.lines) {
      const parts = raw.split(/(?=\[(?:ble|leds|spi|udp)\] t=)/);
      for (const line of parts) this.#parse(line);
    }
  }

  #parse(line) {
    let m;
    if ((m = line.match(/^\[leds\] t=([\d.]+) n=(\d+) (\[.*\])$/))) {
      this.frames.push({ t: +m[1], n: +m[2], leds: JSON.parse(m[3]) });
    } else if ((m = line.match(/^\[spi\] t=([\d.]+) host=\d sclk=(0x[0-9a-f]+) mosi=(0x[0-9a-f]+) clock=(0x[0-9a-f]+) ([0-9a-f]*)$/))) {
      this.spi.push({ t: +m[1], sclk: BigInt(m[2]), mosi: BigInt(m[3]), clock: parseInt(m[4], 16), bytes: Buffer.from(m[5], 'hex') });
    } else if ((m = line.match(/^\[udp\] t=([\d.]+) dport=(\d+) ([0-9a-f]*)$/))) {
      this.udp.push({ t: +m[1], port: +m[2], bytes: Buffer.from(m[3], 'hex') });
    } else if ((m = line.match(/^\[ble\] t=([\d.]+)s (.*)$/))) {
      this.ble.push(parseBle(+m[1], m[2]));
    } else if ((m = line.match(/^\[emu\] chip reset at t=([\d.]+)s: cause (0x[0-9a-f]+) \((\w+)\)/))) {
      this.resets.push({ t: +m[1], cause: m[3], line });
      this.boots.push([]);
    } else if ((m = line.match(/^\[fn\] i=\d+ t=([\d.]+)s c\d+ (\w+)\(/))) {
      this.fn.push({ t: +m[1], name: m[2] });
    } else if ((m = line.match(/^\[emu\] ring: (\d+) updates/))) {
      this.report.ringUpdates = +m[1];
    } else if (line.startsWith('[emu]') && (m = line.match(/gpio events (\d+)/))) {
      this.report.gpioEvents = +m[1];
    } else if ((m = line.match(/^\[emu\] rmt tx (\d+)/))) {
      this.report.rmtTx = +m[1];
    } else if ((m = line.match(/^\[ble\] (\d+) command\(s\) still pending/))) {
      this.report.blePending = +m[1];
    } else if (line.startsWith('[emu] stop:')) {
      this.stopped = true; // the exit report follows; none of it is the firmware's console
    } else if (!this.stopped && !EMU_LINE.test(line) && !line.startsWith('# ')) {
      this.boots[this.boots.length - 1].push(line);
    }
  }

  /** Console lines, all boots or one. */
  console(boot) { return boot === undefined ? this.boots.flat() : (this.boots[boot] || []); }
  has(text, boot) {
    const hit = (l) => (text instanceof RegExp ? text.test(l) : l.includes(text));
    return this.console(boot).some(hit) || rejoinSpliced(this.console(boot)).some(hit);
  }
  find(re, boot) { for (const l of this.console(boot)) { const m = l.match(re); if (m) return m; } return null; }
  bleOf(kind) { return this.ble.filter((e) => e.kind === kind); }

  /** The last n console lines, for a failure report. */
  tail(n = 40) { return this.console().slice(-n).join('\n'); }
}

/**
 * The console with interrupted lines put back together.
 *
 * The core's log_e() and the firmware's Serial.print() reach the same UART by different paths,
 * so an error logged mid-line lands in the middle of it, and its newline ends the first half:
 *
 *   Pattern renderer initial[  1017][E][vfs_api.cpp:105] open(): /littlefs/... does not exist
 *   ized
 *
 * The firmware said "Pattern renderer initialized"; the console just doesn't show it on one
 * line. Seen on the C3 and S3 release images, intermittently. Here a line that has an
 * ESP-IDF-style log header ("[  1017][E][") somewhere other than at its start is cut there,
 * and what came before it is joined to the next line.
 */
const SPLICED_LOG = /\[\s*\d+\]\[[EWIDV]\]\[/;
function rejoinSpliced(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = SPLICED_LOG.exec(lines[i]);
    if (m && m.index > 0 && i + 1 < lines.length) {
      out.push(lines[i].slice(0, m.index) + lines[i + 1]);
      out.push(lines[i].slice(m.index));
      i++;
    } else {
      out.push(lines[i]);
    }
  }
  return out;
}

function parseBle(t, rest) {
  let m;
  if ((m = rest.match(/^advertising (.*) data=([0-9a-f]*)$/))) {
    return { t, kind: 'advert', services: [...m[1].matchAll(/service=([0-9a-f-]+)/g)].map((x) => x[1]),
             names: [...m[1].matchAll(/name="((?:[^"\\]|\\.)*)"/g)].map((x) => unRust(x[1])), data: m[2] };
  }
  if ((m = rest.match(/^read handle=0x([0-9a-f]+) value=([0-9a-f]*) /))) return { t, kind: 'read', handle: parseInt(m[1], 16), value: Buffer.from(m[2], 'hex') };
  if ((m = rest.match(/^notification handle=0x([0-9a-f]+) value=([0-9a-f]*) /))) return { t, kind: 'notify', handle: parseInt(m[1], 16), value: Buffer.from(m[2], 'hex') };
  if ((m = rest.match(/^write complete handle=0x([0-9a-f]+)/))) return { t, kind: 'written', handle: parseInt(m[1], 16) };
  if ((m = rest.match(/^characteristic declaration=0x([0-9a-f]+) handle=0x([0-9a-f]+) properties=0x([0-9a-f]+) uuid=([0-9a-f-]+)/))) {
    return { t, kind: 'char', decl: parseInt(m[1], 16), handle: parseInt(m[2], 16), props: parseInt(m[3], 16), uuid: m[4] };
  }
  if ((m = rest.match(/^attribute handle=0x([0-9a-f]+) uuid=([0-9a-f-]+)/))) return { t, kind: 'attr', handle: parseInt(m[1], 16), uuid: m[2] };
  if ((m = rest.match(/^service start=0x([0-9a-f]+) end=0x([0-9a-f]+) uuid=([0-9a-f-]+)/))) {
    return { t, kind: 'service', start: parseInt(m[1], 16), end: parseInt(m[2], 16), uuid: m[3] };
  }
  if (rest.startsWith('connected')) return { t, kind: 'connected' };
  if (rest.startsWith('disconnected')) return { t, kind: 'disconnected' };
  if (rest.startsWith('discovery complete')) return { t, kind: 'discovered' };
  if (rest.startsWith('ATT error')) return { t, kind: 'att-error', text: rest };
  return { t, kind: 'other', text: rest };
}

// ---- RAM and images ------------------------------------------------------------------------

/** Address of a global in an ELF32 file, by its (mangled) symbol name: for a script's `poke`. */
export function symbolAddress(elfPath, name) {
  const b = fs.readFileSync(elfPath);
  const shoff = b.readUInt32LE(32), shentsize = b.readUInt16LE(46), shnum = b.readUInt16LE(48);
  const sec = (i) => { const o = shoff + i * shentsize; return { type: b.readUInt32LE(o + 4), off: b.readUInt32LE(o + 16), size: b.readUInt32LE(o + 20), link: b.readUInt32LE(o + 24) }; };
  for (let i = 0; i < shnum; i++) {
    const t = sec(i);
    if (t.type !== 2) continue; // SHT_SYMTAB
    const str = sec(t.link);
    for (let o = t.off; o < t.off + t.size; o += 16) {
      const at = str.off + b.readUInt32LE(o);
      if (b.toString('latin1', at, b.indexOf(0, at)) === name) return b.readUInt32LE(o + 4);
    }
  }
  throw new TestFailure(`no symbol ${name} in ${elfPath}`);
}

/**
 * The app image with another version in its tag (FW_VERSION_TAG, firmware_version.h), or with no
 * tag at all for null, and its checksum and SHA-256 put right: what another release would be.
 */
export function imageWithVersion(image, version) {
  const out = Buffer.from(image);
  const tag = Buffer.from('\x01CBFW=fwv', 'latin1');
  const at = out.indexOf(tag);
  if (at < 0) throw new TestFailure('the image has no version tag');
  if (version === null) for (let i = at; (i = out.indexOf('\x01CBFW=', i, 'latin1')) >= 0;) out[i] = 2;
  else {
    const from = at + 6, room = out.indexOf(0, from) - from;
    if (version.length > room) throw new TestFailure(`"${version}" is longer than the version in the image`);
    out.fill(0, from, from + room);
    out.write(version, from, 'latin1');
  }
  let o = 24, sum = 0xef;
  for (let i = 0; i < out[1]; i++) {
    const len = out.readUInt32LE(o + 4);
    for (let k = o + 8; k < o + 8 + len; k++) sum ^= out[k];
    o += 8 + len;
  }
  o |= 15;
  out[o++] = sum;
  if (out[23] === 1) createHash('sha256').update(out.subarray(0, o)).digest().copy(out, o);
  return out;
}

/** Undo Rust's {:?} string escaping (the emulator prints names that way). */
function unRust(s) {
  return s.replace(/\\u\{([0-9a-f]+)\}|\\(.)/g, (_, u, c) => {
    if (u) return String.fromCodePoint(parseInt(u, 16));
    return { 0: '\0', n: '\n', r: '\r', t: '\t' }[c] ?? c;
  });
}

// ---- Fatal output --------------------------------------------------------------------------

const FATAL = [
  /Guru Meditation/, /panic'ed/, /abort\(\) was called/, /assert failed:/, /Backtrace:/,
  /Task watchdog got triggered/, /task_wdt:/, /CORRUPT HEAP/, /Stack canary watchpoint/,
  /stack overflow/i, /Brownout detector/,
  // Watchdog boot causes. A software CPU reset is also what esp_restart() (an OTA) leaves, so it
  // is not fatal by itself: a panic says so above, and resets are counted against the expected.
  /rst:0x[0-9a-f]+ \((?:TG0WDT|TG1WDT|RTCWDT|RTC_WDT|INT_WDT|TASK_WDT|SUPER_WDT)/,
];

/**
 * No crash, watchdog or unexplained reset on the console; every scripted BLE command ran.
 *   lines           console lines to scan (default: the whole run)
 *   expectedResets  chip resets the scenario caused itself
 */
export function checkHealthy(run, { lines, expectedResets = 0 } = {}) {
  for (const l of lines ?? run.console()) {
    const bad = FATAL.find((re) => re.test(l));
    check(!bad, () => `firmware crashed or reset: "${l.trim()}"\n--- last console lines ---\n${context(run, l)}`, run);
  }
  check(run.resets.length === expectedResets,
    () => `expected ${expectedResets} chip reset(s), saw ${run.resets.length}: ${run.resets.map((r) => `t=${r.t} ${r.cause}`).join(', ') || 'none'}`, run);
  check(!run.report.blePending, () => `${run.report.blePending} scripted BLE command(s) never ran (no connection? link lost?)`, run);
  const errors = run.bleOf('att-error');
  check(errors.length === 0, () => `ATT error(s) from the device: ${errors.map((e) => `t=${e.t} ${e.text}`).join('; ')}`, run);
}

function context(run, line) {
  const all = run.console();
  const i = all.indexOf(line);
  return all.slice(Math.max(0, i - 25), i + 15).join('\n');
}
