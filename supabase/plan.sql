begin;

create table if not exists public.studienplan (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision uuid not null default gen_random_uuid(),
  snapshot jsonb not null check (jsonb_typeof(snapshot) = 'object')
);

alter table public.studienplan enable row level security;
revoke all on public.studienplan from public, anon, authenticated;
grant select, insert, update on public.studienplan to authenticated;

drop policy if exists "Read own plan" on public.studienplan;
create policy "Read own plan" on public.studienplan
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "Create own plan" on public.studienplan;
create policy "Create own plan" on public.studienplan
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "Update own plan" on public.studienplan;
create policy "Update own plan" on public.studienplan
  for update to authenticated using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

commit;
