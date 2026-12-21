-- Gallery moderation (documentation/GALLERY_MODERATION.md).
--
-- 1. Reports: any signed-in user can report a gallery pattern. A report hides the pattern at
--    once (from everyone but its author and moderators) until a moderator reviews it. A pattern
--    a moderator has approved stays visible on later reports, until its author changes it.
-- 2. Blocked words: a pattern's name and every string in its blob (text nodes, SVG paths, code)
--    and a profile's display name/handle are checked against public.blocked_words when written.
-- 3. Publishing terms: a user must accept the current terms (profiles.publish_terms_version)
--    before publishing or changing a gallery pattern. The client's PUBLISH_TERMS_VERSION
--    (src/lib/gallery.ts) must match public.current_publish_terms_version().
--
-- Moderators are listed in public.moderators, which only the database owner can write:
--   insert into public.moderators (user_id) select id from auth.users where email = '…';

-- ---------------------------------------------------------------------------
-- Moderators
-- ---------------------------------------------------------------------------
create table if not exists public.moderators (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.moderators enable row level security;
drop policy if exists moderators_select_self on public.moderators;
-- A user may see only whether they themselves are a moderator (the app shows the review tools).
create policy moderators_select_self on public.moderators for select using (auth.uid() = user_id);

create or replace function public.is_moderator()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.moderators where user_id = auth.uid());
$$;

-- ---------------------------------------------------------------------------
-- Blocked words
-- ---------------------------------------------------------------------------
-- Lowercase words or phrases. Matched as whole words (plus the endings s, ed and ing, and es
-- after s/sh/ch/x/z), case-insensitively, after mapping common look-alike characters (0→o, 1→i, 3→e,
-- 4→a, 5→s, 7→t, @→a, $→s, and runs of spaces → one). No policies: clients can neither read nor write it; edit it
-- in the Supabase SQL editor.
create table if not exists public.blocked_words (
  word text primary key check (word = lower(word) and word ~ '^[a-z][a-z ]*[a-z]$')
);
alter table public.blocked_words enable row level security;

insert into public.blocked_words (word) values
  -- sexual / obscene
  ('fuck'), ('fucker'), ('fuckin'), ('motherfucker'), ('fuk'), ('fck'), ('cunt'), ('cock'), ('cocksucker'),
  ('dick'), ('dickhead'), ('pussy'), ('twat'), ('wank'), ('wanker'), ('jizz'), ('cum'),
  ('cumshot'), ('blowjob'), ('handjob'), ('rimjob'), ('dildo'), ('porn'), ('porno'), ('xxx'),
  ('hentai'), ('boobs'), ('tits'), ('titties'), ('nude'), ('nudes'), ('anal'), ('anus'),
  ('clit'), ('vagina'), ('penis'), ('orgasm'), ('masturbate'), ('erection'), ('slut'),
  ('whore'), ('hooker'), ('milf'), ('bukkake'), ('gangbang'), ('bestiality'), ('incest'),
  ('pedo'), ('pedophile'), ('paedophile'), ('loli'), ('lolicon'), ('shota'),
  ('child porn'), ('rape'), ('rapist'),
  -- profanity
  ('shit'), ('bullshit'), ('asshole'), ('arsehole'), ('ass'), ('bitch'), ('bastard'),
  ('prick'), ('bollocks'),
  -- slurs and hate
  ('nigger'), ('nigga'), ('faggot'), ('fag'), ('dyke'), ('tranny'), ('retard'), ('spic'),
  ('gook'), ('kike'), ('wetback'), ('raghead'), ('towelhead'), ('coon'),
  ('beaner'), ('paki'), ('heil hitler'), ('sieg heil'), ('white power'), ('kkk'),
  -- violence
  ('kill yourself'), ('kys')
on conflict (word) do nothing;

-- The first blocked word in t, or null. Words are letters and spaces only (see the check on
-- blocked_words), so they go into the pattern without escaping.
create or replace function public.blocked_word_in(t text)
returns text language plpgsql stable security definer set search_path = public as $$
declare
  norm text;
  w    text;
begin
  if t is null or t = '' then return null; end if;
  -- JSON escapes (\n, \t, …) would glue a word to the letter after the backslash.
  norm := regexp_replace(t, '\\[nrtbf]', ' ', 'g');
  norm := regexp_replace(translate(lower(norm), '013457@$', 'oieastas'), '\s+', ' ', 'g');
  for w in select word from public.blocked_words loop
    if norm ~ ('\m' || w || case when w ~ '(s|sh|ch|x|z)$' then '(es|ed|ing)?' else '(s|ed|ing)?' end
               || '\M') then
      return w;
    end if;
  end loop;
  return null;
end; $$;
revoke all on function public.blocked_word_in(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Publishing terms
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists publish_terms_version int;

create or replace function public.current_publish_terms_version()
returns int language sql immutable as $$ select 1 $$;

-- Display names are public next to every pattern: check them too.
create or replace function public.profiles_check_text()
returns trigger language plpgsql security definer set search_path = public as $$
declare bad text;
begin
  bad := coalesce(public.blocked_word_in(new.display_name), public.blocked_word_in(new.handle));
  if bad is not null then
    raise exception 'That name contains a word that isn''t allowed: "%"', bad
      using errcode = 'P0001', hint = 'blocked_word';
  end if;
  return new;
end; $$;
drop trigger if exists profiles_check_text on public.profiles;
create trigger profiles_check_text before insert or update of display_name, handle on public.profiles
  for each row execute function public.profiles_check_text();

-- ---------------------------------------------------------------------------
-- Patterns: hidden state, checks on write
-- ---------------------------------------------------------------------------
alter table public.patterns add column if not exists hidden      boolean not null default false;
alter table public.patterns add column if not exists hidden_at   timestamptz;
alter table public.patterns add column if not exists reviewed_at timestamptz; -- last approved
create index if not exists patterns_hidden_idx on public.patterns (hidden) where hidden;

create or replace function public.patterns_before_write()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  content_changed boolean := tg_op = 'INSERT'
    or new.name is distinct from old.name or new.blob is distinct from old.blob;
  privileged boolean := public.is_moderator()
    or coalesce(current_setting('chromabay.moderation', true), '') = 'on';
  bad text;
  accepted int;
begin
  -- Only moderators (or report_pattern) may change the moderation columns.
  if not privileged then
    if tg_op = 'INSERT' then
      new.hidden := false; new.hidden_at := null; new.reviewed_at := null;
    else
      new.hidden := old.hidden; new.hidden_at := old.hidden_at; new.reviewed_at := old.reviewed_at;
    end if;
  end if;

  if content_changed then
    -- An approval covers the version a moderator saw, not the next one.
    if tg_op = 'UPDATE' then new.reviewed_at := null; end if;

    if auth.uid() is not null and auth.uid() = new.author then
      select publish_terms_version into accepted from public.profiles where id = new.author;
      if coalesce(accepted, 0) < public.current_publish_terms_version() then
        raise exception 'Accept the gallery publishing terms before sharing a pattern.'
          using errcode = 'P0001', hint = 'terms_not_accepted';
      end if;
    end if;

    -- Name, then every key and string in the pattern (text nodes, SVG paths, code).
    bad := coalesce(public.blocked_word_in(new.name), public.blocked_word_in(new.blob::text));
    if bad is not null then
      raise exception 'This pattern contains a word that isn''t allowed in the gallery: "%"', bad
        using errcode = 'P0001', hint = 'blocked_word';
    end if;
  end if;
  return new;
end; $$;
drop trigger if exists patterns_before_write on public.patterns;
create trigger patterns_before_write before insert or update on public.patterns
  for each row execute function public.patterns_before_write();

-- Hidden patterns: visible only to their author and to moderators.
drop policy if exists patterns_read on public.patterns;
create policy patterns_read on public.patterns for select
  using (not hidden or auth.uid() = author or public.is_moderator());
drop policy if exists patterns_update_moderator on public.patterns;
drop policy if exists patterns_delete_moderator on public.patterns;
create policy patterns_update_moderator on public.patterns for update using (public.is_moderator());
create policy patterns_delete_moderator on public.patterns for delete using (public.is_moderator());

-- ---------------------------------------------------------------------------
-- Reports
-- ---------------------------------------------------------------------------
create table if not exists public.pattern_reports (
  id          uuid primary key default gen_random_uuid(),
  pattern_id  uuid not null references public.patterns(id) on delete cascade,
  reporter    uuid references auth.users(id) on delete set null,
  reason      text check (char_length(reason) <= 500),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists pattern_reports_once_uidx
  on public.pattern_reports (pattern_id, reporter) where resolved_at is null;
create index if not exists pattern_reports_open_idx
  on public.pattern_reports (pattern_id) where resolved_at is null;
alter table public.pattern_reports enable row level security;
-- Written only through report_pattern / moderate_pattern. Readable by the reporter and moderators.
drop policy if exists pattern_reports_read on public.pattern_reports;
create policy pattern_reports_read on public.pattern_reports for select
  using (auth.uid() = reporter or public.is_moderator());

-- Report a pattern. Hides it unless a moderator approved this version. Returns whether the
-- pattern is now hidden.
create or replace function public.report_pattern(p_pattern uuid, p_reason text default null)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  p   public.patterns;
begin
  if uid is null then raise exception 'Sign in to report a pattern.'; end if;
  select * into p from public.patterns where id = p_pattern;
  if not found then raise exception 'Pattern not found.'; end if;
  insert into public.pattern_reports (pattern_id, reporter, reason)
    values (p_pattern, uid, nullif(left(trim(coalesce(p_reason, '')), 500), ''))
    on conflict do nothing;
  if p.reviewed_at is null and not p.hidden then
    perform set_config('chromabay.moderation', 'on', true);
    update public.patterns set hidden = true, hidden_at = now() where id = p_pattern;
    perform set_config('chromabay.moderation', 'off', true);
    return true;
  end if;
  return p.hidden;
end; $$;
revoke all on function public.report_pattern(uuid, text) from public, anon;
grant execute on function public.report_pattern(uuid, text) to authenticated;

-- Moderator decision on a pattern: 'approve' shows it again (later reports no longer hide this
-- version); 'remove' deletes it from the gallery. Either way its open reports are resolved.
create or replace function public.moderate_pattern(p_pattern uuid, p_action text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_moderator() then raise exception 'Moderators only.'; end if;
  update public.pattern_reports set resolved_at = now()
    where pattern_id = p_pattern and resolved_at is null;
  if p_action = 'approve' then
    update public.patterns set hidden = false, hidden_at = null, reviewed_at = now()
      where id = p_pattern;
  elsif p_action = 'remove' then
    delete from public.patterns where id = p_pattern;
  else
    raise exception 'Unknown action: %', p_action;
  end if;
end; $$;
revoke all on function public.moderate_pattern(uuid, text) from public, anon;
grant execute on function public.moderate_pattern(uuid, text) to authenticated;

-- Open report counts per pattern, for the moderator review list.
create or replace function public.open_report_counts()
returns table (pattern_id uuid, reports bigint, reasons text[])
language sql stable security definer set search_path = public as $$
  select r.pattern_id, count(*), array_remove(array_agg(r.reason order by r.created_at), null)
  from public.pattern_reports r
  where r.resolved_at is null and public.is_moderator()
  group by r.pattern_id;
$$;
revoke all on function public.open_report_counts() from public, anon;
grant execute on function public.open_report_counts() to authenticated;
