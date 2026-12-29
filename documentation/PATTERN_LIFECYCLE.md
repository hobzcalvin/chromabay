# Pattern Lifecycle — Scoped Plan (v2)

Status: **DESIGN / PLAN.** Rewritten 2026-07-17 to a deliberately smaller model than the
earlier identity-first plan. Supabase backend + login are already live; the device-side
library + time-synced cycle are already shipped. This doc is the target UX + the identity
rules; it supersedes the earlier device↔device / owner-claim machinery (dropped, see §5–7).

---

## 0. The model in one breath

The app has **two session-wide modes**, and everything is WYSIWYG:

- **Live** — you're driving (Editing or Interacting), and **all connected devices mirror the
  one pattern you're on**. This is design/play time.
- **Cycle** — devices are **playing autonomously**: each runs through *its own on-device
  library*, name-ordered, on the shared clock. The app is hands-off and just shows what's
  playing. "Set them going and walk away."

A device is never half-in: **all connected devices share the current mode.** You connect to
the set you want to drive together. Entering Edit/Interact (or tapping/selecting/interacting/
editing any pattern) **turns Cycle off on every device**, so what you see is what's shown.

A pattern reaches a device two ways: **transient preview** (Live mode mirrors the current
pattern — not persisted) vs. **explicit sync** (you push it into a device's library, where it
persists and becomes part of that device's cycle). Trying the Test pattern once must NOT
pollute a device's cycle — only an explicit sync does.

---

## 1. The Patterns page

The **Cycle control lives at the top, always visible**. With 0 devices connected it
shows as off and is disabled; the on/off setting is still remembered, for when a device connects. While
Cycle is ON, the pattern lists below are **dimmed** to signal "selecting/editing doesn't apply
right now" — but they stay interactive; tapping/interacting/editing any pattern (or switching
to the Edit/Interact nav tabs) simply **turns Cycle off** and does the thing.

Sections, top to bottom:

1. **My Patterns** — the set saved locally and/or online (your library). May or may not match
   what's on connected devices (a pattern can be "0 synced"). Per-pattern buttons:
   - **Devices button** (hidden with none connected): `Sync to devices` when one lacks the pattern,
     amber `Update on devices` when one has an older version, plain `On all devices` when done.
     `Syncing…` while it's on its way, also by itself after you pick or edit it; `Checking…` while
     the device's list is still being read. Tapping it stores the pattern on *all* connected devices.
   - **Gallery button**: `Share to gallery`; amber `Update gallery entry` when your copy differs
     from what you published; plain `In gallery` when it's the same; `Copy to customize` on an
     import. Hidden while what you've published isn't known.
   - **Interact (🖐️)**, **Edit (✏️)**.
   - **Delete (🗑️)** — deletes from your library **and from all devices**.
   - UI is crowded → **two rows** of buttons, **less padding** around text/emoji.

2. **New From Devices** *(only if any)* — patterns found on connected devices that are **not in
   My Patterns**. Browse/adopt surface, not auto-sync. Only button: **Import** → copies to My
   Patterns, syncs to all connected devices, selects it as current, view jumps to its new home.
   *Bonus:* animate the block sliding from here to its spot in My Patterns as we follow it. Once
   imported it leaves New From Devices.

3. **Per Device** *(collapsed by default)* — expand to a sub-list per device showing exactly
   what's on each (lots of repeats: A: p1,p2,p3; B: p1,p3,p4…). Where you **remove a pattern
   from one specific device** (Trash here = that device only). Each block shows standard
   Interact/Edit/Trash, or **Import** if the pattern lives only on the device. Also how you
   re-adopt a pattern you deleted from My Patterns but still have on a device.

4. **Online Patterns** — patterns **not** in My Patterns, sorted by upvotes. Same **Import**
   button. (Starter pack / discovery; `GalleryModal` is the seed.)

---

## 2. What is a pattern? (identity)

- **Identity is `(author, stableId)`, not the name.** Name = human handle; `updatedAt` orders
  versions. This makes the two scary cases behave:
  - *Tweak params, then connect a device with the older version* → **same pattern** (same id);
    last-writer-wins by `updatedAt`, the device gets your newer version on connect. Never "two
    patterns," because identity isn't the name or the content.
  - *Rename* → same id, so it never orphans/duplicates.
- **Editing edits it in your library and on connected devices.** Your other signed-in clients
  follow; an open editor reloads. A save happens only when the content changed, so looking at a
  pattern never makes that copy the newest. Disconnected devices keep the old version until the
  pattern is selected with them connected, or synced; the devices button says when a copy is older.
- **The gallery copy changes only when you publish again** (`Update gallery entry`).
- **Updating an import you've edited** (the author published a new version) keeps your version as
  "Name (my version)" and updates the original in place.
- **Renaming an import** replaces it with a pattern of your own; **renaming or saving onto a name
  that's taken** replaces that pattern. What was replaced is deleted from your account too.
- **Importing + tweaking params does NOT make you the author.** Import = a locally editable copy
  still owned by its author; your tweaks stay on your library + your devices and do **not**
  rewrite the author's online version. You become author **only** by renaming or explicit copy —
  which forks a new `(you, newId)` you can publish.
- **Online dedup is by `(author, name)`**, not global name (two people can both have a "Fire").

Interim shortcut for local-only work: *a name is a name.* But the id+author model is what the
sync/online path needs, and it's small.

---

## 3. Cycle mechanics (mostly shipped)

- Each device cycles **its own stored library, sorted by name**, on the **synced clock**
  (`setCycleOnDevice`, PLAYLIST_SYNC — implemented; firmware needs flashing).
- **Cross-device sync is emergent, not engineered:** same library + name-order + shared clock →
  devices step together; different libraries → different shows, by design. No explicit
  multi-device coordination.
- The app can **compute** which pattern each device shows now/next from (its library + clock),
  so a cycling device is never a black box.
- **Deferred:** curated drag-ordered **Playlist** w/ per-item durations + a **Shuffle** option
  (à la Pixelblaze Playlist vs Shuffle-All). For now Cycle = whole library, alphabetical.

### 3a. Sync and cycle rules (firmware feat 11, 2026-12)

- **The current pattern is always in the device library.** A few seconds after the current
  pattern changes (selected, edited, renamed), the app writes it into every connected
  device's library, and so into its cycle and its button set. An edit
  still goes out if you move on to another pattern before that. While cycling, a change to what
  the devices hold sends them a new name list. A rename deletes the old name
  on the devices. (This replaces "only an explicit sync" above.)
- **The cycle clock is real time.** slot = epoch ms / interval; the pattern is
  `cycleList[(slot + skip) % count]`. The epoch comes from the app's time sync (it sets the
  device clock) or SNTP, so devices agree even across reboots and app restarts.
- **One cycle list for all devices.** When Cycle turns on, the app sends every connected
  device the same name list: the union of their libraries, sorted by UTF-8 bytes (LIBRARY_CMD
  op 0x02). A device that lacks the pattern for a slot **holds its previous pattern** for that
  slot, so a missing pattern never shifts the order out of step with the others. Without a
  list (older app), a device cycles its own library as before.
- **Joining:** when a device connects —
  - it is the only device connected and it is playing a pattern → the **app takes that
    pattern on** (selects it by name; if the app doesn't have it, it reads it off the device
    and adds it to My Patterns). On a name clash the app's version wins and is pushed back;
  - it is the only device and it is cycling → the app **turns Cycle on** with the device's
    interval and crossfade;
  - other devices are already connected, or it isn't playing anything → it **takes on the
    app's state**: the app's pattern, or, if the app is cycling, it joins the cycle (all
    devices get the refreshed list).
  - Older firmware (feat < 11) always takes on the app's state.
- **Advertised state.** Devices advertise what they're playing, so the app can show it before
  connecting. Manufacturer data (company 0xFFFF):
  `[format = 2][flags: bit0 cycling, bit1 live/unsaved, bit2 nothing playing][u8 global
  brightness][low 3 bytes, LE, of the FNV-1a hash of the pattern name]`. (Format 1, from older
  firmware, has no brightness and the full u32 hash; the app reads both.) With the 128-bit service UUID this fills the 31-byte advert, so
  the device name moves to the scan response. The app shows the name when the hash matches a
  pattern it knows; a new format byte means a new layout, which older apps ignore.

- **Library commands queue on the device:** LIBRARY_CMD writes (clear, delete) go into an
  8-deep queue that the loop drains in order, so commands written back to back are all applied
  (emulator scenario `library-cmd-queue`). A command arriving with the queue full is dropped and
  logged.

---

## 4. Nav / modes (done 2026-07-17)

Bottom nav restored to **Devices · Patterns · Interact · Edit · Account**. The per-pattern and
editor "interact" affordance is the **🖐️** hand (matching the interactive-param hand on the
Interact page), not the old 🎛️ knob. Entering Edit/Interact must switch all devices out of
Cycle (§0).

---

## 5–7. Kept / dropped

**Kept:** device on-board library as the per-device source of truth; From Devices browse+adopt;
live-preview of the current pattern; time-synced cycle; optional account (cross-client keyring +
gallery backing); stable pattern id + author for sync/online.

**Dropped / deferred:** device→device & person→person BLE sharing; the owner-*claim* firmware
gating; global-name dedup; flag-deleted tombstone bookkeeping for the local case (recover a
deleted pattern from a device via Import).

**TODO (device ownership — revisit):** a device you don't own should still be **connectable**
(you can see it / preview), but **all settings + pattern management must be blocked** (LED
config, firmware update, library push/delete, cycle, rename, etc. — read-only for non-owners).
Needs an ownership signal (see the dropped owner-*claim* idea — likely resurrected in a lighter
form) + UI gating across the Devices and Patterns pages. Parked for now.

---

## 8. Suggested build phases

1. **Nav + 🖐️** — DONE.
2. **Cycle WYSIWYG** — Cycle control always atop Patterns; auto-off on select/interact/edit and
   on Edit/Interact nav; dim lists while on. (Small, mostly app-side.)
3. **Sync button + delete-everywhere** — per-pattern `N Synced` (indicator+action, from pulled
   device libraries); Delete = library + all devices. Two-row, low-padding buttons.
4. **Sections** — My Patterns / New From Devices / Per Device (collapsible) / Online; Import flow
   (+ slide animation bonus).
5. **Identity** — stable `id` + `author` + `updatedAt` on `SerializedPattern.meta`;
   last-writer-wins sync over BLE + cloud; rename/copy = fork.

## 9. Will it fit? The pattern memory check (2026-12)

A pattern's operators allocate on the device's heap (Fluid's grids, Particles' pool, Blur's
scratch), and how much grows with the strip sizes. The editor checks before that's a crash:

- **Device side.** Device info carries `"ph"`, the heap its current pattern holds: what the parse
  took plus what the operators allocate on their first frame (`PatternRendererBase::patternHeapBytes`).
  `heap + ph` is what a different pattern can have; `heap` alone is what's free while a new
  pattern is built, because the old one is still there until the new one replaces it.
- **App side** (`src/lib/patternMemory.ts`). The operators are the same C++ in the WASM engine, so
  each node is created there, given its parameters, and rendered at each of the device's strip
  sizes for 4 s of pattern time (Particles grows as it runs). The need is the peak of the WASM
  heap in use (`getHeapBytesInUse`), plus 360 B per node of device bookkeeping. Checked against
  the emulator: within 25% of what the firmware reports.
- **The check.** It fails when `need > heap + ph − 20 KB` or the build part `> heap − 20 KB`, and
  it's "tight" within 10% of either. The 20 KB stays free for BLE/WiFi, the incoming pattern's
  MessagePack tree and Sentry. The editor shows a chip ("Memory on Desk: 12 KB of 160 KB"), which
  turns into a warning when the pattern is tight or over; tapping it lists the biggest nodes. It
  warns and doesn't block. Device info is re-read 4 s after live pushes stop, so the numbers follow
  edits. Devices without `ph` (older firmware) or with unknown strip sizes aren't checked.
