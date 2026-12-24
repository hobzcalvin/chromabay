-- The key pair that proves a device belongs to this account (documentation/SECURITY.md).
-- One per account, made by the first app that signs in and never changed: every device the user
-- has secured stores the public half, so a different key would lock them out of all of them.
-- That's why there is no update or delete policy. Deleting the account removes it (cascade).
--
-- The private half is readable only by its owner (row level security), but it is not encrypted
-- against the database's operator.
create table if not exists public.account_keys (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  private_key text not null check (private_key ~ '^[0-9a-f]{64}$'),   -- P-256 scalar
  public_key  text not null check (public_key ~ '^[0-9a-f]{128}$'),   -- X | Y
  created_at  timestamptz not null default now()
);

alter table public.account_keys enable row level security;

drop policy if exists "account_keys select own" on public.account_keys;
create policy "account_keys select own" on public.account_keys
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "account_keys insert own" on public.account_keys;
create policy "account_keys insert own" on public.account_keys
  for insert to authenticated with check ((select auth.uid()) = user_id);

revoke all on public.account_keys from public, anon, authenticated;
grant select, insert on public.account_keys to authenticated;
