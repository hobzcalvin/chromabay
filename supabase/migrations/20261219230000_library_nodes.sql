-- "My nodes": a user's saved, named Code nodes (src/lib/stores/myNodesStore.ts), synced across
-- their clients the same way as library_patterns: owner-only, last-writer-wins by `updated_ms`
-- (the client's Date.now()), with `deleted` tombstones. `id` is a client-minted UUID.
create table if not exists public.library_nodes (
  id         uuid primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  name       text not null default '',
  src        text,                         -- ChromaScript source; null on a tombstone
  deleted    boolean not null default false,
  updated_ms bigint  not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists library_nodes_user_idx on public.library_nodes (user_id);

alter table public.library_nodes enable row level security;
drop policy if exists nodes_select_own on public.library_nodes;
drop policy if exists nodes_insert_own on public.library_nodes;
drop policy if exists nodes_update_own on public.library_nodes;
drop policy if exists nodes_delete_own on public.library_nodes;
create policy nodes_select_own on public.library_nodes for select using (auth.uid() = user_id);
create policy nodes_insert_own on public.library_nodes for insert with check (auth.uid() = user_id);
create policy nodes_update_own on public.library_nodes for update using (auth.uid() = user_id);
create policy nodes_delete_own on public.library_nodes for delete using (auth.uid() = user_id);

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'library_nodes'
  ) then
    alter publication supabase_realtime add table public.library_nodes;
  end if;
end $$;
