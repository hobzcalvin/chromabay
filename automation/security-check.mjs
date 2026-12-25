#!/usr/bin/env node
// The owner and access levels (documentation/SECURITY.md) on a REAL device, over WiFi or Bluetooth.
//
//   node automation/security-check.mjs --name=ChromaBay_ED30 --id=<12 hex> --host=192.168.x.x
//   node automation/security-check.mjs --name=ChromaBay_ED30 --id=<12 hex> --ble [--seen-as=<name>]
//     [--restart='<command that power-cycles or resets it>']   also check that it's all kept
//     [--release-only]                                         undo a run that was cut short
//
// Name and id must both match what the device says, and it must have no owner, or nothing is
// written. The key is made for the run and kept in $SECURITY_CHECK_KEY (default: the temp folder)
// until the owner is removed again, so a run that dies can be undone. Never commit it.
// --ble drives the Chrome started by cft-launch.sh, on any https page that isn't the app itself:
//   automation/cft-launch.sh https://chromabay.app/privacy/
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { p256 } from '@noble/curves/nist.js';
import { onePattern, patternChunks } from '../esp32/test/emu/lib/protocol.mjs';

const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const has = (n) => process.argv.includes(`--${n}`);
const NAME = arg('name'), ID = arg('id'), HOST = arg('host'), RESTART = arg('restart');
if (!NAME || !/^[0-9a-f]{12}$/.test(ID ?? '') || !HOST === !has('ble')) {
  console.error('usage: security-check.mjs --name=<exact> --id=<12 hex> (--host=<ip> | --ble) [--restart=<cmd>] [--release-only]');
  process.exit(2);
}
const GUEST = `Guest_${ID.slice(-4)}`; // what the guest renames it to
const KEY_FILE = process.env.SECURITY_CHECK_KEY || path.join(os.tmpdir(), `chromabay-security-check-${ID}.key`);

const CH = { INFO: 'e7', OTA_CONTROL: 'e8', OTA_DATA: 'e9', OTA_STATUS: 'ea', PATTERN: 'ec', BRI: 'f1', NAME: 'f2',
             LIB_CMD: 'f8', DUMP: 'f9', COMM: 'fa', DIAG: 'e1', SEC: 'df' };
const main = fs.readFileSync(new URL('../esp32/src/main.cpp', import.meta.url), 'utf8');
CH.DIAG = main.match(/CHARACTERISTIC_UUID_DIAGNOSTICS\s+"a0be83(..)/)[1];
const uuid = (c) => `a0be83${c}-8dc9-47f0-ab40-b19721d20ed1`;
const NOTIFY = [CH.OTA_DATA, CH.OTA_STATUS, CH.PATTERN, CH.DUMP];
const text = (b) => Buffer.from(b).toString(), bytes = (s) => new Uint8Array(Buffer.from(s));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
const check = (ok, what, detail = '') => {
  ok ? passed++ : failed++;
  console.log(`${ok ? ' PASS' : ' FAIL'}  ${what}${ok || !detail ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
};

// ---- Links: { read, write, got: Map(channel → frames), closed: Promise, close } ---------------
async function wifiLink() {
  const ws = new WebSocket(`ws://${HOST}:8080/`);
  ws.binaryType = 'arraybuffer';
  const got = new Map(), waiting = new Map();
  const closed = new Promise((r) => ws.addEventListener('close', r));
  ws.addEventListener('message', (e) => {
    const b = new Uint8Array(e.data), c = b[0].toString(16);
    if (b.length < 2 || b[1] !== 2) return;
    const q = waiting.get(c);
    if (q?.length) q.shift()(b.slice(2));
    else (got.get(c) ?? got.set(c, []).get(c)).push(b.slice(2));
  });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('connect timeout')), 8000);
    ws.addEventListener('open', () => { clearTimeout(t); res(); });
    ws.addEventListener('error', () => { clearTimeout(t); rej(new Error('connect failed')); });
  });
  const send = (c, op, d = []) => ws.send(Uint8Array.from([parseInt(c, 16), op, ...d]));
  return {
    got, closed,
    write: async (c, d) => { send(c, 0, d); await sleep(30); },
    read: (c) => new Promise((res, rej) => {
      const q = waiting.get(c) ?? waiting.set(c, []).get(c);
      const t = setTimeout(() => { q.splice(q.indexOf(take), 1); rej(new Error(`no answer reading ${c}`)); }, 5000);
      const take = (v) => { clearTimeout(t); res(v); };
      q.push(take);
      send(c, 1);
    }),
    close: async () => { ws.close(); await Promise.race([closed, sleep(2000)]); await sleep(500); },
  };
}

let blePage = null;
async function bleOpenPage() {
  const { chromium } = await import('playwright');
  const ctx = (await chromium.connectOverCDP('http://127.0.0.1:9334')).contexts()[0];
  const from = ctx.pages().find((p) => p.url().startsWith('https://'));
  if (!from) throw new Error('open an https page with cft-launch.sh first');
  // A tab of our own: one that has been through a lost link keeps handles that no longer work.
  const page = await ctx.newPage();
  await page.goto(from.url());
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('DeviceAccess.enable');
  let answered = false;
  // Exactly this one, never another. macOS keeps showing the GUEST name of an earlier run for a while; connect() checks the id.
  const names = [NAME, GUEST, arg('seen-as')].filter(Boolean);
  cdp.on('DeviceAccess.deviceRequestPrompted', async ({ id, devices }) => {
    const d = devices.find((x) => names.includes((x.name || '').trim()));
    if (d && !answered) { answered = true; await cdp.send('DeviceAccess.selectPrompt', { id, deviceId: d.id }); }
  });
  await page.bringToFront();
  const shown = new Set();
  cdp.on('DeviceAccess.deviceRequestPrompted', ({ devices }) => devices.forEach((d) => shown.add(d.name)));
  const giveUp = setTimeout(() => {
    console.error(`${names.join(' / ')} isn't in range, or this computer remembers it by another name (--seen-as=<name>). Seen: ${[...shown].join(', ') || 'none'}`);
    process.exit(1);
  }, 40000);
  const r = await cdp.send('Runtime.evaluate', { userGesture: true, awaitPromise: true, returnByValue: true, expression: `(async () => {
    window.__dev = await navigator.bluetooth.requestDevice({ filters: ${JSON.stringify(names.map((name) => ({ name })))}, optionalServices: ['${uuid('e4')}'] });
    return window.__dev.name; })()` });
  clearTimeout(giveUp);
  if (r.exceptionDetails) throw new Error(`Bluetooth chooser: ${r.exceptionDetails.exception?.description}`);
  return page;
}
async function dropTab() { await blePage?.close().catch(() => {}); blePage = null; }
async function bleLink() {
  blePage ??= await bleOpenPage();
  const page = blePage, got = new Map();
  const setup = page.evaluate(async ([svc, chars, notify]) => {
    window.__got = []; window.__gone = false; window.__step = 'connect';
    __dev.addEventListener('gattserverdisconnected', () => { window.__gone = true; }, { once: true });
    const s = await (await __dev.gatt.connect()).getPrimaryService(svc);
    window.__ch = {};
    for (const [c, u] of chars) { __step = `find ${c}`; __ch[c] = await s.getCharacteristic(u); }
    for (const c of notify) {
      __step = `subscribe ${c}`;
      __ch[c].oncharacteristicvaluechanged = (e) => __got.push([c, [...new Uint8Array(e.target.value.buffer)]]);
      await __ch[c].startNotifications();
    }
  }, [uuid('e4'), Object.values(CH).map((c) => [c, uuid(c)]), NOTIFY]);
  // The browser sometimes never answers one of these; start over rather than wait for the device to hang up.
  let timer;
  const stuck = new Promise((_, rej) => { timer = setTimeout(async () => {
    setup.catch(() => {});
    const step = await page.evaluate(() => { __dev.gatt.disconnect(); return __step; }).catch(() => '?');
    rej(new Error(`stuck at "${step}"`));
  }, 10000); });
  try { await Promise.race([setup, stuck]); } finally { clearTimeout(timer); }
  let open = true;
  const pump = async () => {
    for (const [c, d] of await page.evaluate(() => window.__got.splice(0))) (got.get(c) ?? got.set(c, []).get(c)).push(Uint8Array.from(d));
  };
  const closed = (async () => { while (open && !(await page.evaluate(() => window.__gone))) { await pump(); await sleep(200); } })();
  return {
    got, closed,
    write: (c, d) => page.evaluate(([k, v]) => __ch[k].writeValueWithResponse(Uint8Array.from(v)).catch((e) => { if (k !== 'e9') throw e; return __ch[k].writeValueWithoutResponse(Uint8Array.from(v)); }), [c, [...d]]),
    read: async (c) => Uint8Array.from(await page.evaluate(async (k) => [...new Uint8Array((await __ch[k].readValue()).buffer)], c)),
    close: async () => { open = false; await page.evaluate(() => __dev.gatt.disconnect()); await sleep(1000); },
  };
}
let connectedAt = 0;
async function connect() {
  let last;
  for (let i = 0; i < 4; i++) {
    let l;
    try {
      l = HOST ? await wifiLink() : await bleLink();
      const info = JSON.parse(text(await l.read(CH.INFO)));
      if (info.name !== NAME && info.name !== GUEST || info.id !== ID) {
        console.error(`REFUSING: this is "${info.name}" (${info.id}), not "${NAME}" (${ID})`);
        process.exit(3);
      }
      connectedAt = Date.now();
      return Object.assign(l, { info });
    } catch (e) { last = e; console.log(`  (connecting again: ${e.message.split('\n')[0]})`); await l?.close().catch(() => {}); await dropTab(); await sleep(1500); }
  }
  throw last;
}

// ---- Requests ----------------------------------------------------------------------------------
const OP = { claim: 1, auth: 2, release: 3, reset: 4, level: 5 };
const pubOf = (k) => p256.getPublicKey(k, false).slice(1);
const status = async (l) => JSON.parse(text(await l.read(CH.SEC)));
async function request(l, op, { key, level = 0, owner = key, bad = false, raw } = {}) {
  const before = await status(l);
  let req = raw;
  if (!req) {
    const pub = pubOf(owner);
    const m = Buffer.concat([Buffer.from('ChromaBay-sec-v1'), Buffer.from([op, level]), Buffer.from(ID), Buffer.from(before.nonce, 'hex'), pub]);
    const sig = p256.sign(m, key, { prehash: true, format: 'compact' });
    if (bad) sig[40] ^= 1;
    req = [op, level, ...(op === OP.claim ? pub : []), ...sig];
  }
  await l.write(CH.SEC, req);
  for (const end = Date.now() + 8000; Date.now() < end;) {
    await sleep(150);
    const now = await status(l);
    if (now.nonce !== before.nonce) return now;
  }
  throw new Error(`no answer to security request ${op}`);
}
const solid = (name, hue) => onePattern(name, 'gradient', { start_hue: hue, end_hue: hue, start_sat: 255, end_sat: 255, start_val: 255, end_val: 255 });
const push = async (l, p, lib) => { for (const c of patternChunks(p, { lib, maxWrite: 180 })) await l.write(CH.PATTERN, c); await sleep(500); };
const library = async (l) => { l.got.set(CH.DUMP, []); await l.write(CH.DUMP, [0]); await sleep(2500); return Buffer.concat(l.got.get(CH.DUMP)).toString('latin1'); };
const remove = (l, name) => l.write(CH.LIB_CMD, [1, ...bytes(name)]);
const quiet = async (l, c) => { try { return (await l.read(c)).length; } catch (e) { return `error: ${e.message}`; } };

async function guest(lvl) {
  const l = await connect(), at = `level ${lvl}`;
  check(l.info.sec === 1 && l.info.acc === lvl && l.info.lock === undefined && l.info.pat !== undefined, `${at}: device info says what it may do`, l.info);
  const bri = 40 + lvl;
  await l.write(CH.BRI, [bri]);
  await push(l, solid('Lvl_Live', 160), false);
  await push(l, solid('Lvl_Mine', 80), true);
  await sleep(500);
  const acks = (l.got.get(CH.PATTERN) ?? []).map((a) => `${a[0]}${text(a.slice(1))}`);
  await remove(l, 'Lvl_Kept');
  await l.write(CH.NAME, bytes(GUEST));
  await l.write(CH.OTA_DATA, new Uint8Array(100));
  await l.write(CH.OTA_CONTROL, bytes('ABORT_OTA'));
  await sleep(1000);
  const info = JSON.parse(text(await l.read(CH.INFO))), lib = await library(l);
  check((await l.read(CH.BRI))[0] === bri, `${at}: may set the brightness`);
  check(info.pat === 'Lvl_Live', `${at}: may show a pattern`, info.pat);
  check(acks.includes(lvl >= 2 ? '0Lvl_Mine' : '1Lvl_Mine'), `${at}: storing a pattern is ${lvl >= 2 ? 'accepted' : 'answered as refused'}`, acks);
  check(lib.includes('Lvl_Mine') === lvl >= 2 && lib.includes('Lvl_Kept') === lvl < 2, `${at}: may ${lvl >= 2 ? '' : 'not '}add and remove patterns`);
  const [comm, diag] = [await quiet(l, CH.COMM), await quiet(l, CH.DIAG)];
  check(lvl >= 3 ? comm > 0 && diag > 0 : comm === 0 && diag === 0, `${at}: may ${lvl >= 3 ? '' : 'not '}read settings and problem reports`, { comm, diag });
  check((text(await l.read(CH.NAME)) === GUEST) === lvl >= 3, `${at}: may ${lvl >= 3 ? '' : 'not '}rename it`);
  check(!l.got.get(CH.OTA_DATA)?.length && !l.got.get(CH.OTA_STATUS)?.length, `${at}: may not update the firmware`);
  const st = await request(l, OP.level, { raw: [OP.level, 3, ...new Uint8Array(64)] });
  check(st.res === 'notauth' && st.lvl === lvl, `${at}: may not change the level`, st);
  await l.close();
}

// ---- The run -------------------------------------------------------------------------------------
let key, before;
async function undo() {
  const l = await connect();
  if ((await status(l)).sec) {
    if ((await status(l)).acc !== 4) await request(l, OP.auth, { key });
    const st = await request(l, OP.release, { key });
    check(st.sec === 0 && st.res === 'ok' && st.acc === 4 && st.lvl === 4, 'the owner gives it up', st);
  }
  for (const n of ['Lvl_Kept', 'Lvl_Live', 'Lvl_Mine']) await remove(l, n);
  if (before) await l.write(CH.BRI, [before.bri]);
  await l.write(CH.NAME, bytes(NAME)); // a run cut short may have left the guest's
  await sleep(700);
  const info = JSON.parse(text(await l.read(CH.INFO)));
  check(info.sec === undefined && info.name === NAME, 'left without an owner, and with its own name', info);
  await l.close();
  if (info.sec === undefined) fs.rmSync(KEY_FILE, { force: true });
  if (before?.pat && info.pat !== before.pat) console.log(`note: it was playing "${before.pat}", now "${info.pat}"`);
}

async function run() {
  let l = await connect();
  console.log(`${l.info.name} ${l.info.id} ${l.info.chip} ${l.info.fw_ver} heap ${l.info.heap}, over ${HOST ? 'WiFi' : 'Bluetooth'}`);
  if (!(l.info.feat >= 16)) throw new Error(`firmware feat ${l.info.feat}: no security in it`);
  if (l.info.sec) throw new Error('it has an owner already: not touching it');
  before = { bri: (await l.read(CH.BRI))[0], pat: l.info.pat };
  key = p256.utils.randomSecretKey();
  const stranger = p256.utils.randomSecretKey();
  fs.writeFileSync(KEY_FILE, Buffer.from(key).toString('hex'), { mode: 0o600 });

  await push(l, solid('Lvl_Kept', 0), true);
  let st = await request(l, OP.claim, { key, bad: true });
  check(st.res === 'badsig' && st.sec === 0 && st.lvl === 4, 'a claim with a bad signature is refused', st);
  await sleep(1100);
  st = await request(l, OP.claim, { key });
  const own = Buffer.from(pubOf(key)).toString('hex').slice(0, 16);
  check(st.res === 'ok' && st.sec === 1 && st.acc === 4 && st.lvl === 0 && st.own === own, 'a signed claim is accepted, others may do nothing', st);
  check((await quiet(l, CH.DIAG)) > 0 && (await quiet(l, CH.COMM)) > 0, 'the owner keeps access after the claim');
  await l.close();

  if (RESTART) { execSync(RESTART, { stdio: 'inherit' }); await sleep(HOST ? 12000 : 6000); }
  l = await connect();
  st = await status(l);
  check(st.sec === 1 && st.acc === 0 && st.own === own, `${RESTART ? 'after a restart' : 'reconnected'}: it has its owner, and this isn't them yet`, st);
  const short = (i) => i.lock === 1 && Object.keys(i).sort().join() === 'chip,feat,fw_ver,hw_ver,id,lock,mode,name,sec';
  check(short(l.info), 'only the short device info', l.info);
  const open = {};
  for (const n of ['COMM', 'DIAG', 'BRI', 'NAME']) open[n] = await quiet(l, CH[n]);
  check(Object.values(open).every((n) => n === 0), 'nothing else is readable', open);
  await l.write(CH.BRI, [3]); await l.write(CH.NAME, bytes(GUEST)); await l.write(CH.OTA_CONTROL, bytes('ABORT_OTA'));
  st = await request(l, OP.reset, { raw: [OP.reset, 0] });
  check(st.res === 'closed' && st.sec === 1, 'its owner can\'t be removed with the override closed', st);
  st = await request(l, OP.auth, { key: stranger, owner: key });
  check(st.res === 'badsig' && st.acc === 0, 'another key is refused', st);
  // Over WiFi the device repeats its info every 5 s to keep the link alive: the short one is fine.
  // It also pushes the security status in answer to our own requests, which anyone may read.
  const sent = [...l.got].flatMap(([c, fs]) => fs.filter((f) => c !== CH.SEC && !(c === CH.INFO && short(JSON.parse(text(f))))).map((f) => `${c}: ${text(f).slice(0, 80)}`));
  check(!sent.length, 'nothing else was sent to it meanwhile', sent);
  await sleep(1100);
  st = await request(l, OP.auth, { key });
  check(st.res === 'ok' && st.acc === 4, 'the owner\'s key is accepted', st);
  check((await l.read(CH.BRI))[0] === before.bri && text(await l.read(CH.NAME)) === NAME, 'nothing written before that got through');

  for (const lvl of [1, 2, 3]) {
    st = await request(l, OP.level, { key, level: lvl });
    check(st.res === 'ok' && st.lvl === lvl, `the owner sets level ${lvl}`, st);
    await l.close();
    await guest(lvl);
    l = await connect();
    await request(l, OP.auth, { key });
    if (lvl === 3) await l.write(CH.NAME, bytes(NAME)); // the guest renamed it
  }
  st = await request(l, OP.level, { key, level: 0 });
  check(st.lvl === 0, 'the owner sets level 0 again', st);
  await l.close();

  l = await connect();
  const t0 = Date.now();
  await Promise.race([l.closed, sleep(26000)]);
  const s = (Date.now() - t0) / 1000;
  check(s > 15 && s < 24, `a connection that may do nothing is dropped after 20 s (${s.toFixed(1)} s)`);
  await l.close().catch(() => {});
}

let error;
if (has('release-only')) key = Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex');
else try { await run(); } catch (e) { error = e; console.error(` FAIL  ${e.message.split('\n')[0]} (${((Date.now() - connectedAt) / 1000).toFixed(1)} s after connecting)`); }
if (key) await undo().catch((e) => { error = e; console.error(` FAIL  could not remove the owner (${e.message}); run again with --release-only`); });
await dropTab();
console.log(`\n${passed} passed, ${failed} failed${error ? ', stopped early' : ''}`);
process.exit(failed || error ? 1 : 0);
