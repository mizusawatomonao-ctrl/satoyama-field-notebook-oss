-- 0002_profiles
-- One profile per auth.users row, created automatically at sign-up.
-- RLS is enabled in this migration; no table exists without RLS.

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 100),
  role public.profile_role not null default 'member',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.profiles is
  'Application profile for an auth user. Row is created by handle_new_user(); role is server-managed.';

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Privileges. Supabase grants ALL on public tables to anon/authenticated by
-- default; tighten explicitly so behaviour is identical in every environment.
-- authenticated users may read their own profile and edit display_name only.
-- role is never client-writable (column-level grant). Insert happens through
-- the security-definer trigger; there is no client delete (archive-first, B-12).
-- ---------------------------------------------------------------------------
alter table public.profiles enable row level security;

revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (display_name) on table public.profiles to authenticated;

create policy profiles_select_own
  on public.profiles
  for select
  to authenticated
  using ((select auth.uid()) = id);

create policy profiles_update_own
  on public.profiles
  for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

-- ---------------------------------------------------------------------------
-- Auto-create profile at sign-up. The first account of a deployment becomes
-- admin (single-owner v0.1.1); every later account is a member, so a future
-- NPO member can never self-promote by signing up.
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role public.profile_role;
  v_display_name text;
begin
  select case when exists (select 1 from public.profiles) then 'member' else 'admin' end
    into v_role;

  v_display_name := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    split_part(coalesce(new.email, ''), '@', 1)
  );

  insert into public.profiles (id, display_name, role)
  values (new.id, left(v_display_name, 100), v_role);

  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();
