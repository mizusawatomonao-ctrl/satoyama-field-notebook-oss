begin;

-- Row locks order admission against a cutover COMMIT. A Storage catalog
-- acknowledgment does not establish that all physical transfers have drained.
create type private.original_admission as enum ('accept_original', 'preview_only');
create table private.native_media_admission (
  singleton boolean primary key check (singleton),
  mode private.original_admission not null
);
insert into private.native_media_admission values (true,'accept_original');
alter table private.native_media_admission enable row level security;
revoke all on private.native_media_admission from public,anon,authenticated,service_role,media_upload_server;

create function private.require_original_admission() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform 1 from private.native_media_admission where singleton and mode='accept_original' for share;
  if not found then raise exception 'original_admission_closed' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function private.require_original_admission() from public,anon,authenticated,service_role;
create trigger r3_admit_reservation before insert on private.media_upload_reservations
  for each row execute function private.require_original_admission();
create trigger r3_admit_permit before insert on private.media_upload_resume_permits
  for each row execute function private.require_original_admission();
create trigger r3_admit_receipt before insert on private.media_upload_receipts
  for each row execute function private.require_original_admission();
-- The exact original namespace excludes derivative children and legacy/S2
-- objects. This trigger also runs for Storage workers that bypass RLS.
create trigger r3_admit_object before insert or update of bucket_id,name,version,metadata on storage.objects
  for each row when (new.bucket_id='v2-media' and new.name ~ '^[^/]+/native-v2/[^/]+$')
  execute function private.require_original_admission();

-- Reject ordinary Storage admission before the physical upload starts as
-- well. The catalog trigger above orders completion against the same row.
create function media_upload.original_admission_open() returns boolean
language sql volatile security definer set search_path='' as $$
  select exists(select from private.native_media_admission where singleton and mode='accept_original' for share)
$$;
revoke all on function media_upload.original_admission_open() from public,anon,authenticated,service_role;
grant execute on function media_upload.original_admission_open() to authenticated;
create policy r3_original_cutover on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'v2-media' or media_upload.original_admission_open());

-- Recover a lost reserve response without creating a reservation, even if the
-- application flag changes independently of the database admission gate.
create function private.find_native_media_reservation(p_subject uuid,p_expires timestamptz,
  p_binding jsonb,p_observation uuid,p_operation uuid,p_size bigint,p_mime text,p_sha text)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_operation::text,42102));
  perform 1 from private.media_upload_reservations where operation_id=p_operation and auth_subject=p_subject
    for share nowait;
  if not found then raise exception 'reservation_unavailable' using errcode='42501'; end if;
  return private.reserve_native_media_upload(p_subject,p_expires,p_binding,p_observation,p_operation,p_size,p_mime,p_sha);
end $$;
revoke all on function private.find_native_media_reservation(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text)
  from public,anon,authenticated,service_role;
grant execute on function private.find_native_media_reservation(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text)
  to media_upload_server;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('v2-previews','v2-previews',false,786432,array['image/webp']);

create table private.owner_preview_sources (
  media_id uuid primary key,
  source_id uuid not null,
  observation_id uuid not null references public.observations(id) on delete restrict,
  survey_id uuid not null references public.surveys(id) on delete restrict,
  subject uuid not null,
  creator_id uuid not null references public.participants(id),
  full_binding jsonb not null check (jsonb_array_length(full_binding)=6),
  membership_generation bigint not null,
  operation_id uuid unique not null,
  source_mime text not null check (source_mime in ('image/jpeg','image/png','image/webp','image/heic','image/heif','video/mp4','video/webm')),
  source_size bigint not null check (source_size between 1 and 33554432),
  source_sha text not null check (source_sha ~ '^[a-f0-9]{64}$'),
  source_assurance text not null default 'device_reported' check (source_assurance='device_reported'),
  original_state text not null default 'server_original_not_received' check (original_state='server_original_not_received'),
  profile text not null check (profile=case when source_mime like 'video/%' then 'poster-webp-v1' else 'photo-webp-v1' end),
  expected_sha text not null check (expected_sha ~ '^[a-f0-9]{64}$' and expected_sha<>source_sha),
  expected_size integer not null check (expected_size between 1 and 786432),
  width integer not null check (width between 1 and 1600),
  height integer not null check (height between 1 and 1600),
  storage_path text generated always as (media_id::text || '/' || operation_id::text || '.webp') stored unique,
  unique (media_id,operation_id,storage_path)
);
create index owner_preview_observation on private.owner_preview_sources(observation_id,creator_id);
create table private.owner_preview_releases (
  media_id uuid not null references private.owner_preview_sources(media_id),
  subject uuid not null, auth_session uuid not null, released_at timestamptz not null default clock_timestamp()
);
alter table private.owner_preview_releases enable row level security;
revoke all on private.owner_preview_releases from public,anon,authenticated,service_role,media_upload_server;
create table private.owner_preview_receipts (
  media_id uuid primary key,
  operation_id uuid not null unique,
  storage_path text not null unique,
  storage_bucket text not null default 'v2-previews' check (storage_bucket='v2-previews'),
  mime text not null default 'image/webp' check (mime='image/webp'),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  size integer not null check (size between 1 and 786432),
  width integer not null check (width between 1 and 1600),
  height integer not null check (height between 1 and 1600),
  finalized_at timestamptz not null default clock_timestamp(),
  foreign key (media_id,operation_id,storage_path)
    references private.owner_preview_sources(media_id,operation_id,storage_path)
);
alter table private.owner_preview_sources enable row level security;
alter table private.owner_preview_receipts enable row level security;
revoke all on private.owner_preview_sources,private.owner_preview_receipts from public,anon,authenticated,service_role,media_upload_server;

-- Storage verifies the JWT signature before setting request.jwt.claims. Only
-- the project signer can issue this top-level claim. Ordinary anon tokens and
-- account/user metadata do not qualify. No reserved role membership changes.
create function private.owner_preview_worker_key(p_key text) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb
    @> '{"role":"anon","sfn_storage_scope":"owner_preview_v1"}',false)
    and exists(select 1 from private.owner_preview_sources where storage_path=p_key)
$$;
revoke all on function private.owner_preview_worker_key(text) from public,authenticated,service_role;
grant execute on function private.owner_preview_worker_key(text) to anon;
create policy owner_preview_storage_read on storage.objects for select to anon
  using (bucket_id='v2-previews' and private.owner_preview_worker_key(name)
    and (storage.allow_only_operation('storage.object.get_authenticated') or storage.allow_only_operation('storage.object.upload')));
create policy owner_preview_storage_create on storage.objects for insert to anon
  with check (bucket_id='v2-previews' and private.owner_preview_worker_key(name)
    and storage.allow_only_operation('storage.object.upload'));

-- No generic table grants. Each call repeats the live official Session,
-- creator, six-field installation and Auth session checks inside its transaction.
create function private.owner_preview_operation(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_observation uuid,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare live record; src private.owner_preview_sources%rowtype; receipt private.owner_preview_receipts%rowtype;
  actor uuid; reading boolean := p_action in ('list','read','release');
  public_receipt jsonb; media uuid := (p_data->>'mediaId')::uuid;
begin
  if reading then
    actor := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
    select m.participant_id,m.generation membership_generation,s.id survey_id into strict live
      from public.observations o join public.surveys s on s.id=o.survey_id
      join public.session_memberships m on m.survey_id=s.id
      where o.id=p_observation and o.creator_participant_id=actor and o.archived_at is null
        and s.authz_version=2 and s.archived_at is null and m.participant_id=actor
        and m.role='contributor' and m.status='active' and m.valid_from<=clock_timestamp()
        and (m.valid_until is null or m.valid_until>clock_timestamp()) for share of s,o,m nowait;
  else
    select * into strict live from private.lock_native_media_upload(p_subject,p_expires,p_binding,p_observation);
    perform private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  end if;
  if exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()) then
    raise exception 'preview_unavailable'; end if;
  perform private.test_delete_assert_unfenced(p_observation);
  if p_action='list' then
    return (select coalesce(jsonb_agg(jsonb_build_object('mediaId',s.media_id,'profile',s.profile)
      order by r.finalized_at,s.media_id),'[]') from private.owner_preview_sources s
      join private.owner_preview_receipts r using(media_id,operation_id,storage_path)
      where s.observation_id=p_observation and s.creator_id=live.participant_id and s.subject=p_subject
      and s.full_binding=p_binding and s.survey_id=live.survey_id
      and s.membership_generation=live.membership_generation);
  end if;
  if p_action in ('authorize','prepare') then
    perform 1 from private.native_media_admission where singleton and mode='preview_only' for share;
    if not found then raise exception 'preview_cutover_required'; end if;
    if exists(select 1 from public.media_assets where id=media) then raise exception 'preview_unavailable'; end if;
    if p_action='authorize' then return 'true'::jsonb; end if;
    insert into private.owner_preview_sources(media_id,source_id,observation_id,survey_id,subject,creator_id,full_binding,
      membership_generation,operation_id,source_mime,source_size,source_sha,profile,expected_sha,expected_size,width,height)
    values(media,(p_data->>'sourceId')::uuid,p_observation,live.survey_id,p_subject,live.participant_id,p_binding,
      live.membership_generation,(p_data->>'operationId')::uuid,p_data->>'sourceMime',(p_data->>'sourceSize')::bigint,
      p_data->>'sourceSha',p_data->>'profile',p_data->>'sha256',(p_data->>'size')::integer,
      (p_data->>'width')::integer,(p_data->>'height')::integer) on conflict(media_id) do nothing;
  end if;
  select * into strict src from private.owner_preview_sources where media_id=media and subject=p_subject
    and creator_id=live.participant_id and observation_id=p_observation and survey_id=live.survey_id
    and full_binding=p_binding
    and membership_generation=live.membership_generation for share;
  if p_action in ('prepare','finish','inspect') and
    (src.operation_id is distinct from (p_data->>'operationId')::uuid or src.source_id is distinct from (p_data->>'sourceId')::uuid
    or src.source_mime is distinct from p_data->>'sourceMime' or src.source_sha is distinct from p_data->>'sourceSha'
    or src.source_size is distinct from (p_data->>'sourceSize')::bigint or src.profile is distinct from p_data->>'profile'
    or src.expected_sha is distinct from p_data->>'sha256' or src.expected_size is distinct from (p_data->>'size')::integer
    or src.width is distinct from (p_data->>'width')::integer or src.height is distinct from (p_data->>'height')::integer)
    then raise exception 'preview_operation_mismatch'; end if;
  if p_action='finish' then
    perform 1 from storage.objects where bucket_id='v2-previews' and name=src.storage_path
      and metadata->>'mimetype'='image/webp' and metadata->>'size'=src.expected_size::text for share nowait;
    if not found then raise exception 'preview_unconfirmed'; end if;
    insert into private.owner_preview_receipts(media_id,operation_id,storage_path,sha256,size,width,height)
      values(media,src.operation_id,src.storage_path,src.expected_sha,src.expected_size,src.width,src.height)
      on conflict(media_id) do nothing;
  end if;
  select * into receipt from private.owner_preview_receipts where media_id=media;
  if p_action in ('read','release') and receipt.media_id is null then raise exception 'preview_unavailable'; end if;
  if p_action='release' then
    perform 1 from storage.objects where bucket_id=receipt.storage_bucket and name=receipt.storage_path
      and metadata->>'mimetype'=receipt.mime and metadata->>'size'=receipt.size::text for share nowait;
    if not found then raise exception 'preview_unavailable'; end if;
    insert into private.owner_preview_releases(media_id,subject,auth_session) values(media,p_subject,p_session);
  end if;
  if p_action not in ('prepare','finish','inspect','read','release') then raise exception 'preview_unavailable'; end if;
  if receipt.media_id is not null then
    public_receipt := jsonb_build_object('state','preview_finalized','mediaId',media,'operationId',receipt.operation_id,
      'sourceId',src.source_id,'observationId',src.observation_id,'profile',src.profile,'sha256',receipt.sha256,
      'size',receipt.size,'width',receipt.width,'height',receipt.height,'mime',receipt.mime,'finalizedAt',receipt.finalized_at);
  end if;
  return jsonb_build_object('path',src.storage_path,'receipt',public_receipt);
end $$;
revoke all on function private.owner_preview_operation(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.owner_preview_operation(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  to media_upload_server;
commit;
