// Android launcher icons and the Play Store icon, from branding/chromabay-icon.svg.
// Run after changing the artwork: node scripts/android-icons.mjs
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';

const RES = 'android/app/src/main/res';
const svg = readFileSync('branding/chromabay-icon.svg', 'utf8');
const backdrop = /<rect width="1024" height="1024" fill="url\(#(?:bg|water)\)"\/>/g;
if ((svg.match(backdrop) ?? []).length !== 2) throw new Error('icon SVG: expected two backdrop rects');

const tree = svg.replace(backdrop, '');
const background = svg.replace(/<g transform=[\s\S]*<\/g>/, '');
const flat = tree.replace(/ filter="url\(#glow\)"/g, '');

// An adaptive icon is 108dp, of which only the middle 66dp circle is sure to be visible.
const SAFE = 0.7;
const art = {
  ic_launcher_background: { dp: 108, svg: background },
  ic_launcher_foreground: { dp: 108, svg: tree, scale: SAFE },
  // Themed icons use only its shape; the system picks the color.
  ic_launcher_monochrome: { dp: 108, svg: flat, scale: SAFE, css: 'filter: brightness(0) invert(1)' },
  // Android 7 and older.
  ic_launcher: { dp: 48, svg, scale: 0.92, css: 'border-radius: 20%' },
  ic_launcher_round: { dp: 48, svg, scale: 0.96, css: 'border-radius: 50%' },
};
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

const browser = await chromium.launch();
const page = await browser.newPage();
async function shot(path, px, { svg, scale = 1, css = '' }) {
  await page.setViewportSize({ width: px, height: px });
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  await page.setContent(`<style>html,body{margin:0;background:transparent}
    body{width:${px}px;height:${px}px;display:grid;place-items:center}
    img{width:${px * scale}px;height:${px * scale}px;${css}}</style><img src="${src}">`);
  await page.locator('img').evaluate((img) => img.decode());
  await page.screenshot({ path, omitBackground: true });
}
for (const [density, factor] of Object.entries(densities)) {
  for (const [name, a] of Object.entries(art)) {
    await shot(`${RES}/mipmap-${density}/${name}.png`, Math.round(a.dp * factor), a);
  }
}
mkdirSync('branding/play', { recursive: true });
await shot('branding/play/icon-512.png', 512, { svg });
await browser.close();
