#!/usr/bin/env node
// Publish the motion example patterns (src/lib/motionExamples.ts) to the gallery, as the account
// you sign in with. The app's "Add motion example patterns" button adds the gallery entries with
// exactly this content, so run this again after changing an example.
//
//   CHROMABAY_EMAIL=… CHROMABAY_PASSWORD=… node scripts/publish-motion-examples.mjs
//   SUPABASE_ACCESS_TOKEN=… node scripts/publish-motion-examples.mjs     (a signed-in session's token)
//   node scripts/publish-motion-examples.mjs --dry-run                   (list what would be published)
//
// Publishing upserts by (author, name), like the app's Publish: rerunning updates the entries.
// The account must have accepted the gallery's publishing terms (the app asks on its first
// Publish). Behind an HTTPS proxy, run Node with NODE_USE_ENV_PROXY=1.
import { MOTION_EXAMPLES } from '../src/lib/motionExamples.ts';
import { contentHash } from '../src/lib/patternHash.ts';

const URL_ = process.env.VITE_SUPABASE_URL || 'https://cwyypvhyrkaalagvjebp.supabase.co';
const KEY = process.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_c5CSmQ-d7sWcntjziCkMMw_ZFaIOwMW';

const rows = await Promise.all(MOTION_EXAMPLES.map(async (p) => ({ name: p.meta.name, blob: p, content_hash: await contentHash(p) })));
if (process.argv.includes('--dry-run')) {
  for (const r of rows) console.log(r.content_hash.slice(0, 12), r.name);
  process.exit(0);
}

async function call(path, init = {}, token) {
  const res = await fetch(URL_ + path, {
    ...init,
    headers: { apikey: KEY, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method || 'GET'} ${path}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

let token = process.env.SUPABASE_ACCESS_TOKEN;
if (process.env.CHROMABAY_EMAIL) {
  const s = await call('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email: process.env.CHROMABAY_EMAIL, password: process.env.CHROMABAY_PASSWORD }),
  });
  token = s.access_token;
}
if (!token) {
  console.error('Sign in: set CHROMABAY_EMAIL and CHROMABAY_PASSWORD, or SUPABASE_ACCESS_TOKEN.');
  process.exit(1);
}
const user = await call('/auth/v1/user', {}, token);
const published = await call('/rest/v1/patterns?on_conflict=author,name', {
  method: 'POST',
  headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
  body: JSON.stringify(rows.map((r) => ({ author: user.id, ...r }))),
}, token).catch((e) => {
  if (String(e.message).includes('terms_not_accepted')) {
    console.error('This account hasn’t accepted the gallery publishing terms: publish any pattern from the app once and agree, then run this again.');
    process.exit(1);
  }
  throw e;
});
for (const r of published) console.log('published', r.content_hash.slice(0, 12), r.name);
