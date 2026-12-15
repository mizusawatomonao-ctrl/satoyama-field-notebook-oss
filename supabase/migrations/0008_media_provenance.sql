-- 0008_media_provenance
-- Phase 3.6: historical media import, metadata provenance, time-correction history.
--
-- Responsibilities (kept apart on purpose):
--   * media_assets                 original file (immutable). captured_at/captured_at_source =
--                                  the capture time a human CONFIRMED AT IMPORT for this file
--                                  (immutable snapshot; never rewritten by later corrections).
--   * media_metadata_extractions   raw evidence machine-extracted from the file (EXIF, filename,
--                                  filesystem time). Append-only; humans never edit it.
--   * observations.observed_at     the time currently ACCEPTED for the observation, with its
--     + observed_at_source         source. Changed only through correct_observation_time (reason
--                                  required) and logged in observation_time_change_events.
--   * media_role                   original vs supporting_evidence (e.g. a Google Photos detail
--                                  screenshot). Evidence never supplies a capture time by itself.
-- 0001-0007 are untouched. All additions are backward compatible.

-- ===========================================================================
-- observations: accepted time provenance
-- ===========================================================================
create type public.observed_at_source as enum (
  'device_clock',
  'exif',
  'exif_assumed_zone',
  'filename',
  'file_time',
  'supporting_evidence',
  'manual',
  'unknown'
);

alter table public.observations
  add column observed_at_source public.observed_at_source not null default 'unknown';

comment on column public.observations.observed_at_source is
  'Which evidence the currently accepted observed_at was taken from. Rows created before Phase 3.6 are unknown.';

-- ===========================================================================
-- media_assets: role, evidence linkage, extended capture-time sources
-- ===========================================================================
create type public.media_role as enum ('original', 'supporting_evidence');

alter table public.media_assets
  add column media_role public.media_role not null default 'original',
  add column evidence_kind text check (char_length(evidence_kind) <= 50),
  add column source_media_asset_id uuid references public.media_assets (id) on delete restrict;

alter table public.media_assets
  add constraint media_assets_original_has_no_source
    check (media_role <> 'original' or source_media_asset_id is null);

comment on column public.media_assets.media_role is
  'original: a biological photo/video. supporting_evidence: a screenshot or document that helps interpret an original; never a capture-time source for the original.';
comment on column public.media_assets.source_media_asset_id is
  'For supporting_evidence: the original media this evidence documents (same owner). Later roles (AI derivative, representative frame) reuse this as their source.';
comment on column public.media_assets.captured_at is
  'Capture time confirmed by the importer for THIS file at import, with captured_at_source. Immutable once set. Corrections apply to observations.observed_at, never here.';

create index media_assets_source_media_idx on public.media_assets (source_media_asset_id);

-- New values are only used by application code after this migration commits.
alter type public.capture_time_source add value if not exists 'exif_assumed_zone';
alter type public.capture_time_source add value if not exists 'filename';
alter type public.capture_time_source add value if not exists 'supporting_evidence';

-- Replace the 0006 consistency function (file 0006 stays untouched):
--   + captured_at / captured_at_source immutable once set
--   + source_media_asset_id must be an own, original media asset
create or replace function public.enforce_media_asset_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_observation_owner uuid;
  v_source_owner uuid;
  v_source_role public.media_role;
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
  if tg_op = 'UPDATE' and old.captured_at is not null
     and (new.captured_at is distinct from old.captured_at
          or new.captured_at_source is distinct from old.captured_at_source) then
    raise exception 'media_assets.captured_at is an immutable import snapshot; correct observations.observed_at instead'
      using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.media_role <> old.media_role then
    raise exception 'media_assets.media_role cannot be changed' using errcode = 'check_violation';
  end if;

  if new.source_media_asset_id is not null then
    if new.source_media_asset_id = new.id then
      raise exception 'media cannot be its own source' using errcode = 'check_violation';
    end if;
    select owner_id, media_role into v_source_owner, v_source_role
    from public.media_assets where id = new.source_media_asset_id;
    if v_source_owner is null then
      raise exception 'source media % does not exist or is not accessible', new.source_media_asset_id
        using errcode = 'foreign_key_violation';
    end if;
    if v_source_owner <> new.owner_id then
      raise exception 'source media must belong to the same owner' using errcode = 'check_violation';
    end if;
    if v_source_role <> 'original' then
      raise exception 'source media must be an original' using errcode = 'check_violation';
    end if;
  end if;

  -- Missing parent is rejected by the exactly-one-parent CHECK, not here.
  if new.observation_id is null then
    return new;
  end if;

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

drop trigger if exists media_assets_enforce_consistency on public.media_assets;
create trigger media_assets_enforce_consistency
  before insert or update of owner_id, observation_id, storage_path, captured_at, captured_at_source,
                            media_role, source_media_asset_id
  on public.media_assets
  for each row execute function public.enforce_media_asset_consistency();

-- ===========================================================================
-- media_metadata_extractions: raw machine-extracted evidence (append-only)
-- ===========================================================================
create table public.media_metadata_extractions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  media_asset_id uuid not null references public.media_assets (id) on delete restrict,
  extracted_at timestamptz not null default now(),
  extractor text not null check (char_length(extractor) between 1 and 100),
  extractor_version text not null check (char_length(extractor_version) between 1 and 50),
  -- EXIF (raw strings kept as found; no timezone interpretation here)
  datetime_original_raw text check (char_length(datetime_original_raw) <= 40),
  offset_time_original_raw text check (char_length(offset_time_original_raw) <= 10),
  subsec_time_original_raw text check (char_length(subsec_time_original_raw) <= 10),
  gps_latitude double precision check (gps_latitude between -90 and 90),
  gps_longitude double precision check (gps_longitude between -180 and 180),
  gps_altitude_m double precision,
  gps_img_direction double precision check (gps_img_direction >= 0 and gps_img_direction < 360),
  make text check (char_length(make) <= 100),
  model text check (char_length(model) <= 100),
  focal_length_mm numeric(8, 2) check (focal_length_mm > 0),
  f_number numeric(6, 2) check (f_number > 0),
  exif_width integer check (exif_width > 0),
  exif_height integer check (exif_height > 0),
  orientation smallint check (orientation between 1 and 8),
  -- file / filename derived
  file_last_modified timestamptz,
  filename_datetime_raw text check (char_length(filename_datetime_raw) <= 40),
  filename_pattern text check (char_length(filename_pattern) <= 60),
  filename_time_basis text check (filename_time_basis in ('local', 'utc', 'unknown')),
  -- allow-listed tag descriptions only (no MakerNote / thumbnails), bounded
  raw_tags jsonb not null default '{}'::jsonb check (pg_column_size(raw_tags) <= 32768),
  checksum_sha256 text check (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  constraint media_metadata_extractions_gps_pair
    check ((gps_latitude is null) = (gps_longitude is null)),
  constraint media_metadata_extractions_filename_pair
    check ((filename_datetime_raw is null) = (filename_pattern is null)),
  constraint media_metadata_extractions_unique_run
    unique (media_asset_id, extractor, extractor_version)
);

comment on table public.media_metadata_extractions is
  'Source evidence extracted from a media file by a named extractor version. Append-only: a new parser produces a new row; humans never edit rows. Contains GPS: private, owner-only.';

create index media_metadata_extractions_media_idx on public.media_metadata_extractions (media_asset_id);

create or replace function public.enforce_media_metadata_extraction_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_media_owner uuid;
begin
  select owner_id into v_media_owner from public.media_assets where id = new.media_asset_id;
  if v_media_owner is null then
    raise exception 'media asset % does not exist or is not accessible', new.media_asset_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_media_owner <> new.owner_id then
    raise exception 'extraction owner must own the media asset' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function public.enforce_media_metadata_extraction_consistency() from public, anon, authenticated;

create trigger media_metadata_extractions_enforce_consistency
  before insert on public.media_metadata_extractions
  for each row execute function public.enforce_media_metadata_extraction_consistency();

alter table public.media_metadata_extractions enable row level security;
revoke all on table public.media_metadata_extractions from anon, authenticated;
grant select, insert on table public.media_metadata_extractions to authenticated;

create policy media_metadata_extractions_select_own on public.media_metadata_extractions
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy media_metadata_extractions_insert_own on public.media_metadata_extractions
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

-- ===========================================================================
-- observation_time_change_events: append-only history for observed_at
-- (same mechanism as 0007 place_change_events: reason travels in a
-- transaction-local setting that only correct_observation_time sets)
-- ===========================================================================
create table public.observation_time_change_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles (id) on delete restrict,
  observation_id uuid not null references public.observations (id) on delete restrict,
  old_observed_at timestamptz not null,
  new_observed_at timestamptz not null,
  old_source public.observed_at_source not null,
  new_source public.observed_at_source not null,
  changed_by uuid not null references public.profiles (id) on delete restrict,
  changed_at timestamptz not null default now(),
  reason text not null check (char_length(btrim(reason)) between 1 and 2000),
  constraint observation_time_change_events_something_changed
    check (old_observed_at <> new_observed_at or old_source <> new_source)
);

comment on table public.observation_time_change_events is
  'Append-only history of corrections to observations.observed_at (value and source). Written only by trigger; clients may read their own.';

create index observation_time_change_events_observation_idx
  on public.observation_time_change_events (observation_id, changed_at desc);

alter table public.observation_time_change_events enable row level security;
revoke all on table public.observation_time_change_events from anon, authenticated;
grant select on table public.observation_time_change_events to authenticated;

create policy observation_time_change_events_select_own on public.observation_time_change_events
  for select to authenticated
  using (owner_id = (select auth.uid()));

create or replace function public.log_observation_time_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text := public.current_change_reason();
begin
  if new.observed_at = old.observed_at and new.observed_at_source = old.observed_at_source then
    return new;
  end if;
  if v_reason is null then
    raise exception 'time_change_requires_reason'
      using errcode = 'check_violation',
            hint = 'Use correct_observation_time(observation_id, observed_at, source, reason).';
  end if;
  insert into public.observation_time_change_events
    (owner_id, observation_id, old_observed_at, new_observed_at, old_source, new_source, changed_by, reason)
  values
    (new.owner_id, new.id, old.observed_at, new.observed_at, old.observed_at_source, new.observed_at_source,
     coalesce(auth.uid(), new.owner_id), v_reason);
  return new;
end;
$$;

revoke execute on function public.log_observation_time_change() from public, anon, authenticated;

create trigger observations_log_time_change
  after update of observed_at, observed_at_source on public.observations
  for each row execute function public.log_observation_time_change();

create or replace function public.correct_observation_time(
  p_observation_id uuid,
  p_observed_at timestamptz,
  p_source public.observed_at_source,
  p_reason text
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_old_at timestamptz;
  v_old_source public.observed_at_source;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'time_change_requires_reason' using errcode = 'check_violation';
  end if;
  if p_observed_at is null then
    raise exception 'observed_at_required' using errcode = 'check_violation';
  end if;
  select observed_at, observed_at_source into v_old_at, v_old_source
  from public.observations where id = p_observation_id;
  if not found then
    raise exception 'observation_not_found' using errcode = 'no_data_found';
  end if;
  if v_old_at = p_observed_at and v_old_source = p_source then
    raise exception 'time_unchanged' using errcode = 'check_violation';
  end if;
  perform set_config('satoyama.change_reason', btrim(p_reason), true);
  update public.observations
     set observed_at = p_observed_at, observed_at_source = p_source
   where id = p_observation_id;
end;
$$;

revoke execute on function public.correct_observation_time(uuid, timestamptz, public.observed_at_source, text) from public, anon;
grant execute on function public.correct_observation_time(uuid, timestamptz, public.observed_at_source, text) to authenticated;
