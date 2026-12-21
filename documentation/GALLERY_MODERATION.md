# Gallery moderation

Gallery patterns are public, and a pattern can carry any text: its name, text nodes, SVG paths
and ChromaScript code (strings and comments). Three things keep the gallery clean. All three are
enforced in the database (`supabase/migrations/20261221120000_gallery_moderation.sql`), so a
modified client can't skip them.

## 1. Reports hide a pattern until a moderator reviews it

- Every gallery row someone else published has a ⚑ button. Reporting asks for an optional reason
  and calls `report_pattern`, which records the report in `pattern_reports` and sets
  `patterns.hidden`.
- A hidden pattern is returned only to its author (marked "Reported · hidden until reviewed") and
  to moderators. Nobody else can see, import or preview it.
- Moderators see a **Review** tab in the gallery: each reported pattern with its report count and
  reasons, and two actions (`moderate_pattern`):
  - **Approve** shows it again and resolves its reports. Further reports on that version are
    recorded but don't hide it again, so one person can't keep re-hiding an approved pattern.
    If the author changes the pattern, the approval no longer applies.
  - **Remove** deletes the pattern from the gallery and resolves its reports.
- Only moderators and `report_pattern` can change `hidden` / `reviewed_at`; a trigger puts back
  any change an author makes to them.

Any signed-in user can hide any pattern by reporting it. That is deliberate (hide first, review
after); check the Review tab regularly so legitimate patterns don't stay hidden long.

### Making someone a moderator

In the Supabase SQL editor:

```sql
insert into public.moderators (user_id)
select id from auth.users where email = 'person@example.com';
```

Clients can only read their own row of `moderators`, and can't write it.

### Illegal content

Don't just press Remove on content that may be illegal (above all child sexual abuse material):
in the US a provider that learns of it must report it to NCMEC and preserve it. Leave the pattern
hidden, copy the row out of the database, and get legal advice.

### Banning an account

There's no ban switch yet. Delete the person's account in the Supabase dashboard (Authentication →
Users); their gallery patterns go with it.

## 2. Blocked words

`public.blocked_words` is a list of lowercase words and phrases. On every publish or change, the
pattern's name and its whole blob (every key and string, so text nodes, SVG paths and code) are
checked, and so are profile display names and handles. A match refuses the write with a message
naming the word, which the app shows.

Matching (`blocked_word_in`): case-insensitive, whole words only, plus the endings s / ed / ing
(es after s, sh, ch, x, z), after mapping look-alike characters (0→o, 1→i, 3→e, 4→a, 5→s, 7→t,
@→a, $→s) and collapsing runs of spaces. Whole-word matching keeps words like "class",
"assassin", "spices" and "Scunthorpe" allowed. It does not catch spaced-out letters ("f u c k"),
words glued into identifiers (`fuckValue`), other languages, or anything drawn as a shape; that is
what reports are for.

Clients can't read or write the list. Edit it in the SQL editor:

```sql
insert into public.blocked_words (word) values ('newword');
delete from public.blocked_words where word = 'oldword';
```

## 3. Publishing terms

Before someone's first publish the app shows the publishing terms
(`src/lib/components/PublishTermsDialog.svelte`); agreeing stores
`profiles.publish_terms_version`. The database refuses publishes and changes from an author whose
accepted version is lower than `public.current_publish_terms_version()`.

To change the terms: edit the dialog, raise `PUBLISH_TERMS_VERSION` in `src/lib/gallery.ts`, and in
a new migration redefine `current_publish_terms_version()` to return the same number. Everyone is
asked to agree again before their next publish.
