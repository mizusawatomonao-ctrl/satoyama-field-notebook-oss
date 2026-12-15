-- 0001_extensions_and_enums
-- Foundation: extensions, Phase 1 enums, shared trigger helpers.
-- Phase 1 scope only (PHASE0_DECISIONS.md §9 Gate 1). Enums for later
-- phases are added by the migrations that introduce their tables.

-- pgcrypto is preinstalled in the `extensions` schema on Supabase; this is a
-- no-op there and documents the dependency for other environments.
create extension if not exists "pgcrypto" with schema "extensions";

create type public.profile_role as enum ('admin', 'member');

comment on type public.profile_role is
  'admin: deployment owner. member: future NPO member (no member-management UI in v0.1.1).';

create type public.location_type as enum (
  'area',
  'subarea',
  'route',
  'transect',
  'camera_station',
  'monitoring_point',
  'other'
);

-- Generic updated_at maintenance trigger. Written in plain plpgsql instead of
-- the moddatetime extension so it behaves identically on every Postgres.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

revoke execute on function public.set_updated_at() from public, anon, authenticated;
