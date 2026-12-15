-- 0006_sync_and_media
-- Phase 3: Field Queue idempotency keys + MediaAsset (original photos/videos
-- in the private `media` bucket). RLS enabled in this file; no client DELETE.
--
-- Idempotency: every client-created row carries a client-generated UUID
-- (client_sync_id). UNIQUE (owner_id, client_sync_id) makes a retried insert
-- fail with 23505 instead of creating a duplicate; the server then returns
-- the existing row. NULLs are distinct, so rows created before Phase 3 and
-- rows created online without a queue are unaffected.

alter table public.surveys add column client_sync_id uuid;
alter table public.surveys
  add constraint surveys_owner_client_sync_id_key unique (owner_id, client_sync_id);

alter table public.observations add column client_sync_id uuid;
alter table public.observations
  add constraint observations_owner_client_sync_id_key unique (owner_id, client_sync_id);

comment on column public.surveys.client_sync_id is
  'Client-generated idempotency key (Field Queue). Unique per owner.';
comment on column public.observations.client_sync_id is
  'Client-generated idempotency key (Field Queue). Unique per owner.';

-- ===========================================================================
-- media_assets
-- ===========================================================================
create type public.media_type as enum ('image', 'video');
create type public.upload_status as enum ('pending', 'uploaded', 'failed');

-- Where a captured_at value came from. Burned-in overlay time (trail cameras)
-- and MP4 container creation_time are different sources and must never be
-- conflated; Phase 3 only records device_file_time (File.lastModified).
create type public.capture_time_source as enum (
  'device_file_time',
  'exif',
  'container_metadata',
  'overlay',
  'manual'
);

create table public.media_assets (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  -- Exclusive parent (DECISIONS B-1): explicit nullable FKs + CHECK exactly one.
  -- Phase 3 has a single parent type; later phases extend the num_nonnulls list
  -- when they add their own parent tables (no speculative FKs now).
  observation_id uuid references public.observations (id) on delete restrict,
  client_sync_id uuid not null,
  media_type public.media_type not null,
  storage_bucket text not null default 'media' check (storage_bucket = 'media'),
  storage_path text not null check (char_length(storage_path) between 1 and 1024),
  mime_type text not null check (char_length(mime_type) between 1 and 100),
  file_size_bytes bigint not null check (file_size_bytes >= 0),
  original_filename text check (char_length(original_filename) <= 255),
  width integer check (width > 0),
  height integer check (height > 0),
  duration_ms integer check (duration_ms >= 0),
  captured_at timestamptz,
  captured_at_source public.capture_time_source,
  checksum_sha256 text check (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  upload_status public.upload_status not null default 'pending',
  uploaded_at timestamptz,
  display_order integer not null default 0,
  is_cover boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint media_assets_exactly_one_parent check (num_nonnulls(observation_id) = 1),
  constraint media_assets_owner_client_sync_id_key unique (owner_id, client_sync_id),
  constraint media_assets_storage_path_key unique (storage_bucket, storage_path),
  constraint media_assets_captured_at_has_source
    check ((captured_at is null) = (captured_at_source is null)),
  constraint media_assets_uploaded_at_matches_status
    check ((upload_status = 'uploaded') = (uploaded_at is not null))
);

comment on table public.media_assets is
  'Metadata for one ORIGINAL object in the private media bucket. Originals are never modified or deleted by clients. Path is server-generated under {owner_id}/... so storage RLS applies.';
comment on column public.media_assets.captured_at_source is
  'Provenance of captured_at. overlay (burned-in) and container_metadata are distinct sources.';

create index media_assets_observation_idx on public.media_assets (observation_id, display_order);
create index media_assets_owner_status_idx on public.media_assets (owner_id, upload_status);

create trigger media_assets_set_updated_at
  before update on public.media_assets
  for each row execute function public.set_updated_at();

create or replace function public.enforce_media_asset_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_observation_owner uuid;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'media_assets.owner_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.observation_id is distinct from old.observation_id then
    raise exception 'media_assets.observation_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.storage_path <> old.storage_path then
    raise exception 'media_assets.storage_path cannot be changed' using errcode = 'check_violation';
  end if;

  -- Missing parent is rejected by the exactly-one-parent CHECK, not here.
  if new.observation_id is null then
    return new;
  end if;

  -- Path must live in the owner's storage folder (matches storage RLS).
  if split_part(new.storage_path, '/', 1) <> new.owner_id::text then
    raise exception 'storage_path must start with the owner id' using errcode = 'check_violation';
  end if;

  select owner_id into v_observation_owner from public.observations where id = new.observation_id;
  if v_observation_owner is null then
    raise exception 'observation % does not exist or is not accessible', new.observation_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_observation_owner <> new.owner_id then
    raise exception 'media owner must own the observation' using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_media_asset_consistency() from public, anon, authenticated;

create trigger media_assets_enforce_consistency
  before insert or update of owner_id, observation_id, storage_path on public.media_assets
  for each row execute function public.enforce_media_asset_consistency();

alter table public.media_assets enable row level security;

revoke all on table public.media_assets from anon, authenticated;
grant select, insert, update on table public.media_assets to authenticated;

create policy media_assets_select_own on public.media_assets
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy media_assets_insert_own on public.media_assets
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

create policy media_assets_update_own on public.media_assets
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
