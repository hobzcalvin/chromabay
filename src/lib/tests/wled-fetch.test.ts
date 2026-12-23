// Reading a WLED over the network (wledFetch.ts), against a pretend one.
import { test, expect, vi, afterEach } from 'vitest';
import { fetchFromWled, wledHost, wledChip, isEsp8266 } from '../wledFetch';

const files: Record<string, any> = {
  '/json/info': { arch: 'ESP32-S3', ver: '0.15.0', name: 'Porch', cpalcount: 1 },
  '/json/cfg': { hw: { led: { ins: [{ len: 4, pin: [2], type: 22 }], matrix: { panels: [{ w: 2, h: 2 }] } } } },
  '/presets.json': { 0: {}, 1: { n: 'Red', seg: [{ col: [[255, 0, 0]] }] } },
  '/2d-gaps.json': [1, 1, 1, 1],
  '/palette0.json': { palette: [0, 'ff0000', 255, '0000ff'] },
};
const serve = (f: Record<string, any>) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const j = f[new URL(url).pathname];
  return j === undefined ? new Response('Not found', { status: 404 }) : new Response(JSON.stringify(j));
}));
afterEach(() => vi.unstubAllGlobals());

test('takes what WLED has and does without the rest', async () => {
  serve(files);
  const d = await fetchFromWled('http://wled-porch.local/');
  expect(d).toMatchObject({ arch: 'ESP32-S3', name: 'Porch', cfg: files['/json/cfg'] });
  expect(d.files).toEqual({ gaps: [1, 1, 1, 1], presets: files['/presets.json'], palettes: [files['/palette0.json']] });
});

test('says what went wrong', async () => {
  await expect(fetchFromWled('not an address')).rejects.toThrow(/isn't an address/);
  serve({ '/json/info': {} });
  await expect(fetchFromWled('10.0.0.2')).rejects.toThrow(/not like a WLED/);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
  await expect(fetchFromWled('10.0.0.2')).rejects.toThrow(/Couldn't reach 10.0.0.2/);
});

test('addresses and chips', () => {
  expect(wledHost(' http://192.168.1.20/settings ')).toBe('192.168.1.20');
  expect(wledHost('wled.local:8080')).toBe('wled.local:8080');
  expect(wledHost('a b')).toBeNull();
  expect(['esp32', 'ESP32-S3', 'ESP32-C3', 'ESP32-S2'].map(wledChip)).toEqual(['esp32', 'esp32s3', 'esp32c3', undefined]);
  expect(isEsp8266('esp8266')).toBe(true);
});
