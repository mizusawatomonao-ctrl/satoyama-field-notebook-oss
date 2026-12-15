-- 0009_media_derivatives
-- Stored, regenerable display derivatives for immutable media originals.
-- A row exists only after its private Storage object has been verified.

create type public.media_derivative_kind as enum ('preview', 'thumbnail', 'poster');

create table public.media_derivatives (
  media_asset_id uuid not null references public.media_assets (id) on delete restrict,
  kind public.media_derivative_kind not null,
  profile_version smallint not null check (profile_version > 0),
  storage_path text not null check (char_length(storage_path) between 1 and 1024),
  mime_type text not null check (mime_type = 'image/webp'),
  width integer not null check (width > 0),
  height integer not null check (height > 0),
  byte_size bigint not null check (byte_size > 0),
  -- Source frame time for a video poster. Image derivatives do not carry one.
  source_time_ms integer check (source_time_ms >= 0),
  generated_at timestamptz not null default now(),
  constraint media_derivatives_pkey primary key (media_asset_id, kind, profile_version),
  constraint media_derivatives_storage_path_key unique (storage_path),
  constraint media_derivatives_source_time_only_for_poster
    check (kind = 'poster' or source_time_ms is null)
);

comment on table public.media_derivatives is
  'Verified, ready-to-display derivatives of immutable media originals. Rows are append-only: a new transform recipe uses a new profile_version and Storage path.';
comment on column public.media_derivatives.profile_version is
  'Version of the derivative transform recipe only; it is not a user-selected poster revision.';
comment on column public.media_derivatives.source_time_ms is
  'Source timestamp in milliseconds for a video poster frame; null for preview and thumbnail derivatives.';

create or replace function public.enforce_media_derivative_consistency()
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
  if split_part(new.storage_path, '/', 1) <> v_media_owner::text then
    raise exception 'derivative storage_path must start with the media owner id'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function public.enforce_media_derivative_consistency() from public, anon, authenticated;

create trigger media_derivatives_enforce_consistency
  before insert or update of media_asset_id, storage_path
  on public.media_derivatives
  for each row execute function public.enforce_media_derivative_consistency();

alter table public.media_derivatives enable row level security;

revoke all on table public.media_derivatives from anon, authenticated;
grant select, insert on table public.media_derivatives to authenticated;

create policy media_derivatives_select_own on public.media_derivatives
  for select to authenticated
  using (
    exists (
      select 1
      from public.media_assets
      where media_assets.id = media_derivatives.media_asset_id
        and media_assets.owner_id = (select auth.uid())
    )
  );

create policy media_derivatives_insert_own on public.media_derivatives
  for insert to authenticated
  with check (
    exists (
      select 1
      from public.media_assets
      where media_assets.id = media_derivatives.media_asset_id
        and media_assets.owner_id = (select auth.uid())
    )
  );
