begin;

-- Only the existing isolated operator login can invoke C. This row is
-- provisioned separately by the database owner for a bounded migration window.
create table private.original_retirement_control (
  singleton boolean primary key default true check (singleton),
  subject uuid not null,
  admit_until timestamptz check (isfinite(admit_until)),
  delete_until timestamptz check (isfinite(delete_until))
);

create type private.original_retirement_state as enum (
  'retirement_pending', 'retirement_uncertain', 'server_original_retired'
);

create table private.original_retirements (
  id uuid primary key,
  media_id uuid not null unique references public.media_assets(id) on delete restrict,
  observation_id uuid not null references public.observations(id) on delete restrict,
  survey_id uuid not null references public.surveys(id) on delete restrict,
  subject uuid not null,
  participant_id uuid not null references public.participants(id) on delete restrict,
  binding jsonb not null,
  membership_generation bigint not null,
  approval_sha256 text not null check (approval_sha256 ~ '^[a-f0-9]{64}$'),
  manifest jsonb not null,
  saved_metadata jsonb,
  bucket text not null check (bucket in ('media','v2-media')),
  path text not null,
  storage_identity jsonb not null,
  started_at timestamptz not null default clock_timestamp(),
  state private.original_retirement_state not null default 'retirement_pending',
  unique (bucket,path)
);
create index original_retirements_observation on private.original_retirements(observation_id);

create table private.original_retirement_events (
  operation_id uuid not null references private.original_retirements(id) on delete restrict,
  event text not null check (event in ('delete_started','confirmed_absent','uncertain','reappeared')),
  attempt integer not null default 0 check (
    (event in ('delete_started','uncertain') and attempt>0)
    or (event in ('confirmed_absent','reappeared') and attempt=0)
  ),
  recorded_at timestamptz not null default clock_timestamp(),
  evidence jsonb not null,
  primary key (operation_id,event,attempt)
);
create trigger original_retirement_events_immutable before update or delete
  on private.original_retirement_events for each row execute function private.reject_preservation_mutation();
create trigger original_retirement_events_no_truncate before truncate
  on private.original_retirement_events for each statement execute function private.reject_preservation_mutation();

alter table private.original_retirement_control enable row level security;
alter table private.original_retirements enable row level security;
alter table private.original_retirement_events enable row level security;
revoke all on private.original_retirement_control,private.original_retirements,private.original_retirement_events
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;

create function private.original_retirement_state_for(p_media uuid)
returns private.original_retirement_state
language sql volatile security invoker set search_path='' as $$
  select state from private.original_retirements where media_id=p_media
$$;
revoke all on function private.original_retirement_state_for(uuid)
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;

-- Preserve the existing authorization check as a provenance reader. Ordinary
-- original delivery and original-dependent generation still call the fenced
-- entry point on both sides of the M4 preparation/release boundary.
create function private.lock_media_delivery_provenance(
  p_subject uuid,p_anonymous boolean,p_media uuid,p_class text,p_version smallint,p_expires timestamptz
) returns table(participant_id uuid,binding_id uuid,binding_epoch bigint,observation_id uuid,survey_id uuid,
  protected_object_id uuid,protected_key_id uuid,membership_generation bigint,checked_at timestamptz,
  storage_bucket text,storage_path text)
language plpgsql volatile security invoker set search_path='' as $$
begin
  return query select r.* from private.lock_media_delivery_state_before_test_delete(
    p_subject,p_anonymous,p_media,p_class,p_version,p_expires
  ) r where private.original_retirement_t0_unfenced(p_media,r.observation_id);
end $$;

create function private.original_retirement_t0_unfenced(p_media uuid,p_observation uuid)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
begin
  perform private.test_delete_assert_photo_unfenced(p_media);
  perform private.test_delete_assert_unfenced(p_observation);
  return true;
end $$;

create or replace function private.lock_media_delivery_state(
  p_subject uuid,p_anonymous boolean,p_media uuid,p_class text,p_version smallint,p_verified_auth_expires_at timestamptz
) returns table(participant_id uuid,binding_id uuid,binding_epoch bigint,observation_id uuid,survey_id uuid,
  protected_object_id uuid,protected_key_id uuid,membership_generation bigint,checked_at timestamptz,
  storage_bucket text,storage_path text)
language plpgsql volatile security invoker set search_path='' as $$
declare r record;
begin
  select * into strict r from private.lock_media_delivery_provenance(
    p_subject,p_anonymous,p_media,p_class,p_version,p_verified_auth_expires_at);
  if p_class='original' and private.original_retirement_state_for(p_media) is not null then
    raise exception 'media_delivery_unavailable' using errcode='42501';
  end if;
  return query select r.participant_id,r.binding_id,r.binding_epoch,r.observation_id,r.survey_id,
    r.protected_object_id,r.protected_key_id,r.membership_generation,r.checked_at,r.storage_bucket,r.storage_path;
end $$;

-- T0 admission acquires the same Observation row used by C. This guard only
-- affects T0 jobs; ordinary observation reads, corrections and archive remain
-- available through the existing authorization paths.
create function private.guard_t0_against_original_retirement() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  perform 1 from public.observations where id=new.observation_id for update nowait;
  if exists(select 1 from private.original_retirements where observation_id=new.observation_id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return new;
end $$;
create trigger original_retirement_t0_fence before insert on private.test_delete_jobs
  for each row execute function private.guard_t0_against_original_retirement();

-- The existing v2 and legacy upload policies stay in place. Refuse late
-- catalog commits on the original and stale derivative writers for its Media.
-- Storage-supplied catalog rejection does not establish physical drain.
create function private.guard_retirement_storage() returns trigger
language plpgsql security definer set search_path='' as $$
declare locator record; target uuid;
begin
  for locator in
    select new.bucket_id as bucket,new.name as path
    union select old.bucket_id,old.name where tg_op='UPDATE'
  loop
    if locator.bucket='v2-media' and locator.path ~
      '^[a-f0-9-]{36}/native-v2/[a-f0-9-]{36}(/|$)' then
      select id into target from public.media_assets where storage_bucket=locator.bucket
        and storage_path=split_part(locator.path,'/',1)||'/native-v2/'||split_part(locator.path,'/',3)
        for share nowait;
    elsif locator.bucket='v2-media' and split_part(locator.path,'/',2)='observations'
      and split_part(locator.path,'/',4)='derived' and split_part(locator.path,'/',5)
        ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then
      select id into target from public.media_assets where id=split_part(locator.path,'/',5)::uuid
        and storage_bucket=locator.bucket for share nowait;
    else
      select id into target from public.media_assets where storage_bucket=locator.bucket
        and storage_path=locator.path for share nowait;
    end if;
    if target is not null and (current_setting('transaction_isolation')<>'read committed'
      or private.original_retirement_state_for(target) is not null) then
      raise exception 'original_retirement_fenced' using errcode='42501';
    end if;
    if exists(select 1 from private.original_retirements r where
      r.bucket=locator.bucket and r.path=locator.path) then
      raise exception 'original_retirement_fenced' using errcode='42501';
    end if;
  end loop;
  return new;
end $$;
create trigger original_retirement_storage_fence before insert or update of bucket_id,name,version,metadata,user_metadata
  on storage.objects for each row execute function private.guard_retirement_storage();

-- These are the existing reference, reservation and derivative writers. Lock
-- the source Media before checking the durable fence, including FK-backed
-- references whose FK lock alone would not protect the eligibility check.
create function private.guard_original_retirement_reference() returns trigger
language plpgsql security definer set search_path='' as $$
declare d jsonb; target uuid; ids uuid[];
begin
  for d in select to_jsonb(new) union select to_jsonb(old) where tg_op='UPDATE' loop
    ids:=array[(d->>'media_asset_id')::uuid,(d->>'source_media_asset_id')::uuid,
      case when tg_table_name='media_assets' then (d->>'id')::uuid end];
    if d->>'protected_media_object_id' is not null then
      select media_asset_id into target from private.protected_media_objects
        where id=(d->>'protected_media_object_id')::uuid;
      ids:=array_append(ids,target);
    end if;
    if tg_table_name in ('media_upload_reservations','media_upload_resume_permits') then
      select media_asset_id into target from private.media_upload_receipts
        where reservation_id=case when tg_table_name='media_upload_reservations' then (d->>'id')::uuid
          else (d->>'reservation_id')::uuid end;
      ids:=array_append(ids,target);
    end if;
    for target in select distinct x from unnest(ids) x where x is not null order by x loop
      perform 1 from public.media_assets where id=target for share nowait;
      if found and (current_setting('transaction_isolation')<>'read committed'
        or private.original_retirement_state_for(target) is not null) then
        raise exception 'original_retirement_fenced' using errcode='42501';
      end if;
    end loop;
  end loop;
  return new;
end $$;
do $$ declare relation text; begin
  foreach relation in array array['public.media_assets','public.media_derivatives','public.media_metadata_extractions',
    'private.protected_media_objects','private.protected_media_object_keys',
    'private.media_upload_reservations','private.media_upload_resume_permits',
    'private.media_upload_receipts'] loop
    execute format('create trigger original_retirement_reference_fence before insert or update on %s
      for each row execute function private.guard_original_retirement_reference()',relation);
  end loop;
end $$;

revoke all on function private.lock_media_delivery_provenance(uuid,boolean,uuid,text,smallint,timestamptz),
  private.original_retirement_t0_unfenced(uuid,uuid),private.guard_t0_against_original_retirement(),
  private.guard_retirement_storage(),private.guard_original_retirement_reference()
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;

-- B still authorizes retired Media and loads SHA-bound metadata and display roles.
create function private.owner_original_custody_inventory_rows(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid,
  p_survey uuid, p_after uuid, p_media uuid
) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  actor uuid;
  deadline timestamptz;
  membership public.session_memberships%rowtype;
  row record;
  m public.media_assets%rowtype;
  a private.media_creator_attributions%rowtype;
  live record;
  lineage text;
  availability text;
  sha text;
  derivatives jsonb;
  extraction jsonb;
  holds text[];
  inventory jsonb := '[]';
  next_id uuid;
  scanned integer := 0;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'custody_unavailable' using errcode='42501';
  end if;
  perform 1 from public.surveys where id=p_survey and authz_version=2 for share;
  if not found then return null; end if;
  actor := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  deadline := private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  select * into membership from public.session_memberships
    where survey_id=p_survey and participant_id=actor for share nowait;
  if not found or membership.role<>'contributor' or membership.status<>'active'
    or membership.valid_from>clock_timestamp() or membership.valid_until<=clock_timestamp()
    then return null; end if;

  for row in
    select item.id,item.kind,o.id observation,o.current_vernacular_name label,
           o.observation_visibility visibility,o.observed_at
    from public.observations o
    cross join lateral (
      select ma.id,'asset'::text kind
        from public.media_assets ma join private.media_creator_attributions ca on ca.media_asset_id=ma.id
        where ma.observation_id=o.id and ma.owner_id=p_subject and ca.participant_id=actor
          and ma.media_role='original' and ma.archived_at is null
      union all
      select ps.media_id,'preview'
        from private.owner_preview_sources ps where ps.observation_id=o.id and ps.survey_id=p_survey
          and ps.subject=p_subject and ps.creator_id=actor and ps.full_binding=p_binding
          and ps.membership_generation=membership.generation
          and not exists(select 1 from public.media_assets ma where ma.id=ps.media_id)
      union all
      select r.id,'operation'
        from private.media_upload_reservations r where r.observation_id=o.id and r.survey_id=p_survey
          and r.auth_subject=p_subject and r.participant_id=actor
          and r.binding_id=(p_binding->>3)::uuid and r.binding_epoch=(p_binding->>4)::bigint
          and r.membership_generation=membership.generation and r.state in ('reserved','upload_observed','uncertain','expired')
          and not exists(select 1 from public.media_assets ma where ma.id=r.id)
    ) item
    where o.survey_id=p_survey and o.observer_id=p_subject and o.creator_participant_id=actor
      and o.archived_at is null and (p_after is null or item.id>p_after)
      and (p_media is null or item.id=p_media)
    order by item.id
    limit 41
    for share of o nowait
  loop
    scanned := scanned + 1;
    if scanned > 40 then exit; end if;
    next_id := row.id;
    begin
      perform private.test_delete_assert_unfenced(row.observation);
      if row.kind='asset' then perform private.test_delete_assert_photo_unfenced(row.id); end if;
    exception when insufficient_privilege then
      continue;
    end;
    if row.kind <> 'asset' then
      inventory := inventory || jsonb_build_array(jsonb_build_object(
        'id',row.id,'survey',p_survey,'observation',row.observation,'label',row.label,
        'observedAt',row.observed_at,'lineage',case row.kind when 'preview' then 'preview_only' else 'unresolved' end,
        'availability','not_received','name',null,'mime',null,'size',null,'sha256',null,
        'metadata',null,'derivatives','[]'::jsonb,'holds',jsonb_build_array('unavailable')
      ));
      continue;
    end if;

    select * into strict m from public.media_assets where id=row.id and observation_id=row.observation
      and owner_id=p_subject and media_role='original' and archived_at is null for share nowait;
    select * into strict a from private.media_creator_attributions where media_asset_id=m.id
      and participant_id=actor for share nowait;
    lineage := case
      when m.storage_bucket='media' and a.source_kind='legacy_owner_mapping' then 'legacy'
      when m.storage_bucket='v2-media' and a.source_kind='native_v2_reservation' then 'native'
      else 'unresolved' end;
    availability := 'unverified';
    sha := null;
    extraction := null;
    derivatives := '[]';
    holds := '{}';

    begin
      select * into strict live from private.lock_media_delivery_provenance(
        p_subject,false,m.id,'original',null::smallint,p_expires
      ) s where s.observation_id=row.observation and s.survey_id=p_survey and s.participant_id=actor;
      if m.upload_status='uploaded' and m.file_size_bytes>0
        and m.checksum_sha256 ~ '^[0-9a-f]{64}$' then
        if lineage='legacy' and a.source_legacy_owner_id=m.owner_id and exists (
          select 1 from private.legacy_survey_cutover_completions c
          join private.m6_selected_seal_receipts s on s.survey_id=c.survey_id and s.readiness_id=c.readiness_id
          where c.survey_id=p_survey and s.byte_evidence->'results' @> jsonb_build_array(jsonb_build_object(
            'media_id',m.id,'object_class','original','media_role','original','bucket',live.storage_bucket,
            'key',live.storage_path,'status','MATCH','retrieval_complete',true,
            'observed_byte_size',m.file_size_bytes,'observed_sha256',m.checksum_sha256))
        ) then sha := m.checksum_sha256;
        elsif lineage='native' and exists (
          select 1 from private.media_upload_receipts r join private.media_upload_reservations i on i.id=r.reservation_id
          where r.media_asset_id=m.id and r.reservation_id=a.source_reservation_id
            and i.participant_id=actor and i.auth_subject=p_subject and i.observation_id=row.observation
            and i.state='finalized' and i.operation_id=r.operation_id and m.client_sync_id=i.operation_id
            and (i.storage_bucket,i.storage_path)=(live.storage_bucket,live.storage_path)
            and (r.protected_object_id,r.protected_key_id)=(live.protected_object_id,live.protected_key_id)
            and (r.verified_mime_type,r.verified_size_bytes,r.verified_sha256)=(m.mime_type,m.file_size_bytes,m.checksum_sha256)
        ) then sha := m.checksum_sha256;
        end if;
      end if;

      if sha is not null then
        availability := case
          when private.original_retirement_state_for(m.id) is not null
            then private.original_retirement_state_for(m.id)::text
          when live.storage_path !~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
            or live.storage_path ~ '(^|/)\.{1,2}(/|$)' then 'unverified'
          when not exists(select 1 from storage.objects where bucket_id=live.storage_bucket and name=live.storage_path)
            then 'absent'
          when exists(select 1 from storage.objects where bucket_id=live.storage_bucket and name=live.storage_path
            and metadata->>'size'=m.file_size_bytes::text and metadata->>'mimetype'=m.mime_type)
            then 'catalog_present'
          else 'unverified' end;

        select coalesce(jsonb_agg(d.kind::text order by d.kind::text),'[]') into derivatives
          from public.media_derivatives d
          join private.protected_media_objects po on po.media_asset_id=d.media_asset_id and po.object_class='derivative'
            and po.derivative_kind=d.kind and po.profile_version=d.profile_version
          join private.protected_media_object_keys k on k.protected_media_object_id=po.id
            and k.storage_bucket=live.storage_bucket and k.storage_path=d.storage_path
          where d.media_asset_id=m.id and d.profile_version=1
            and ((m.media_type='image' and d.kind in ('preview','thumbnail')) or (m.media_type='video' and d.kind='poster'));

        select jsonb_build_object(
          'source','stored','extractor',e.extractor,'version',e.extractor_version,'recordedAt',e.extracted_at,
          'datetime',e.datetime_original_raw,'offset',e.offset_time_original_raw,'subsec',e.subsec_time_original_raw,
          'latitude',e.gps_latitude,'longitude',e.gps_longitude,'altitude',e.gps_altitude_m,
          'make',e.make,'model',e.model,'lens',left(e.raw_tags->>'LensModel',100),
          'width',e.exif_width,'height',e.exif_height,'orientation',e.orientation
        ) into extraction from public.media_metadata_extractions e
        where e.media_asset_id=m.id and e.owner_id=p_subject and e.checksum_sha256=sha
        order by e.extracted_at desc,e.id desc limit 1;
      end if;
    exception when insufficient_privilege or no_data_found then
      availability := 'unverified';
      sha := null;
    end;

    if row.visibility is distinct from 'private'
      or exists(select 1 from public.media_assets ma where ma.source_media_asset_id=m.id)
      or exists(select 1 from public.media_derivatives d where d.storage_path=m.storage_path) then
      holds := array_append(holds,'reference');
    end if;
    if exists(select 1 from private.media_upload_reservations r where r.observation_id=row.observation
      and r.state in ('reserved','upload_observed','uncertain','expired')) then
      holds := array_append(holds,'operation');
    end if;
    if m.checksum_sha256 is null then holds := array_append(holds,'sha_missing');
    elsif sha is null then holds := array_append(holds,'provenance'); end if;
    if availability in ('absent','unverified') then holds := array_append(holds,'unavailable'); end if;

    inventory := inventory || jsonb_build_array(jsonb_build_object(
      'id',m.id,'survey',p_survey,'observation',row.observation,'label',row.label,'observedAt',row.observed_at,
      'lineage',lineage,'availability',availability,'name',m.original_filename,'mime',m.mime_type,
      'size',m.file_size_bytes,'sha256',sha,'metadata',case when p_media is null then
        coalesce((select saved_metadata from private.original_retirements where media_id=m.id),extraction)
        else extraction end,'derivatives',derivatives,'holds',holds,
      'capturedAt',m.captured_at,'captureSource',m.captured_at_source,
      'width',m.width,'height',m.height,'durationMs',m.duration_ms
    ));
  end loop;

  if clock_timestamp()>=deadline or membership.valid_until<=clock_timestamp()
    or exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()) then
    return null;
  end if;
  perform set_config('synchronous_commit','on',true);
  return jsonb_build_object('rows',inventory,'next',case when scanned>40 then next_id else null end);
end;
$$;

revoke all on function private.owner_original_custody_inventory_rows(uuid,timestamptz,jsonb,uuid,uuid,uuid,uuid)
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;
create or replace function private.owner_original_custody_inventory(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_survey uuid,p_after uuid
) returns jsonb language sql volatile security definer set search_path='' as $$
  select private.owner_original_custody_inventory_rows(p_subject,p_expires,p_binding,p_session,p_survey,p_after,null)
$$;

create or replace function private.confirm_owner_observation_list(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid,
  p_survey uuid, p_rows jsonb, p_candidates jsonb, p_images boolean
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  actor uuid;
  session_deadline timestamptz;
  membership public.session_memberships%rowtype;
  asked record;
  asset record;
  original_facts jsonb;
  representative uuid;
  first_video uuid;
  target record;
  targets jsonb;
  decisions jsonb;
  detail boolean := coalesce(p_rows->0->'detail' = 'true'::jsonb, false);
  empty_result jsonb := case when detail then '{"detail":[]}'::jsonb else '[]'::jsonb end;
  entries jsonb;
  rows jsonb := '[]';
  decision text;
  source jsonb;
  live record;
  candidate jsonb;
  checked_at timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed'
    or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 1000
    or jsonb_typeof(p_candidates) is distinct from 'object'
    or p_images is null
    or (detail and (jsonb_array_length(p_rows) <> 1
      or p_rows->0->'media' is distinct from 'null'::jsonb)) then
    raise exception 'observation_list_unavailable' using errcode = '42501';
  end if;
  -- An already-fenced detail can be denied without taking any share locks
  -- needed by the accepted delete job after Storage work. Positive results
  -- still require the existing locked fence checks below.
  if detail and (
    exists (
      select 1 from private.test_delete_jobs j where j.observation_id = (p_rows->0->>'id')::uuid
        and j.target_kind in ('observation_no_media', 't0_observation')
    )
    or exists (
      select 1 from private.test_delete_tombstones t
      where t.id_kind = 'observation' and t.target_id = (p_rows->0->>'id')::uuid
    )
  ) then
    return empty_result;
  end if;
  -- Same Survey-first order as M4. Child state uses NOWAIT, including deletion.
  perform 1 from public.surveys where id = p_survey and authz_version = 2 for share;
  if not found then return empty_result; end if;
  actor := private.test_delete_identity(p_subject, p_expires, p_binding, p_session);
  session_deadline := private.lock_native_media_resume_session(p_subject, p_expires, p_session);
  select * into membership from public.session_memberships
    where survey_id = p_survey and participant_id = actor for share nowait;
  if not found or membership.role <> 'contributor' or membership.status <> 'active'
    or membership.valid_from > clock_timestamp()
    or membership.valid_until <= clock_timestamp() then
    return empty_result;
  end if;

  for asked in
    select * from jsonb_to_recordset(p_rows) as r(id uuid, media uuid[]) order by id
  loop
    perform 1 from public.observations o
      where o.id = asked.id and o.survey_id = p_survey and o.archived_at is null
        and (not detail or (o.observer_id = p_subject and o.creator_participant_id = actor))
      for share nowait;
    if not found then continue; end if;
    begin
      perform private.test_delete_assert_unfenced(asked.id);
    exception when insufficient_privilege then
      continue;
    end;

    entries := '[]';
    targets := '[]';
    decisions := '[]';
    representative := null;
    first_video := null;
    for asset in
      select m.id, m.media_type, m.media_role, m.display_order, m.original_filename,
        a.source_kind = 'legacy_owner_mapping' as migrated
      from public.media_assets m
      join private.media_creator_attributions a on a.media_asset_id = m.id
      where m.observation_id = asked.id and m.archived_at is null and a.participant_id = actor
        and (asked.media is null or m.id = any(asked.media))
        and (not detail or (
          m.media_role = 'original' and m.upload_status = 'uploaded'
          and not exists (
            select 1 from private.test_delete_jobs j where j.media_id = m.id and j.target_kind = 't0_photo'
          )
          and not exists (
            select 1 from private.test_delete_tombstones t where t.id_kind = 'media' and t.target_id = m.id
          )
          and (
            (m.storage_bucket = 'v2-media' and a.source_kind = 'native_v2_reservation' and exists (
              select 1 from private.media_upload_receipts r
              where r.media_asset_id = m.id and r.reservation_id = a.source_reservation_id
                and r.verified_mime_type = m.mime_type and r.verified_size_bytes = m.file_size_bytes
                and r.verified_sha256 = m.checksum_sha256
            ))
            or (p_rows->0->'migrated_media' = 'true'::jsonb
              and m.storage_bucket = 'media' and a.source_kind = 'legacy_owner_mapping'
              and a.source_legacy_owner_id = m.owner_id
              and m.file_size_bytes > 0 and m.checksum_sha256 ~ '^[0-9a-f]{64}$'
              and exists (
                select 1 from private.legacy_survey_cutover_completions c
                join private.m6_selected_seal_receipts s
                  on s.survey_id = c.survey_id and s.readiness_id = c.readiness_id
                where c.survey_id = p_survey
                  and s.byte_evidence->'results' @> jsonb_build_array(jsonb_build_object(
                    'media_id', m.id, 'object_class', 'original', 'media_role', m.media_role,
                    'bucket', m.storage_bucket, 'key', m.storage_path, 'status', 'MATCH',
                    'retrieval_complete', true, 'observed_byte_size', m.file_size_bytes,
                    'observed_sha256', m.checksum_sha256
                  ))
              ))
          )
        ))
      order by array_position(asked.media, m.id), m.display_order, m.created_at, m.id
      for share of m, a nowait
    loop
      begin
        perform private.test_delete_assert_photo_unfenced(asset.id);
        if detail and asset.migrated then
          -- M6 registers the original and its exact key after byte verification.
          -- M4 locks both registrations and rechecks the current creator and parent.
          perform 1 from private.lock_media_delivery_provenance(
            p_subject, false, asset.id, 'original', null::smallint, p_expires
          ) s where s.observation_id = asked.id and s.survey_id = p_survey
            and s.participant_id = actor and s.storage_bucket = 'media';
          if not found then continue; end if;
        end if;
      exception when insufficient_privilege then
        continue;
      end;
      original_facts := '{}'::jsonb;
      if detail and private.original_retirement_state_for(asset.id) is not null then
        select jsonb_build_object(
          'original_availability',r.state,
          'original_provenance',jsonb_build_object(
            'sha256',m.checksum_sha256,'size',m.file_size_bytes,'name',m.original_filename,
            'capturedAt',m.captured_at,'captureSource',m.captured_at_source,
            'width',m.width,'height',m.height,'durationMs',m.duration_ms,
            'metadata',coalesce(r.saved_metadata,r.manifest->'metadata'),
            'metadataState',(select e.evidence->>'metadataState' from private.original_retirement_events e
              where e.operation_id=r.id and e.event='delete_started' order by e.attempt limit 1)
          ))
        into original_facts from private.original_retirements r
        join public.media_assets m on m.id=r.media_id where r.media_id=asset.id;
      end if;
      entries := entries || jsonb_build_array(jsonb_build_object(
        'media_asset_id', asset.id, 'observation_id', asked.id, 'media_type', asset.media_type,
        'media_role', asset.media_role, 'display_order', asset.display_order) ||
        original_facts);
      if detail then
        targets := targets || jsonb_build_array(jsonb_build_object(
          'id', asset.id, 'kind', case when asset.media_type = 'image' then 'thumbnail' else 'poster' end,
          'filename', asset.original_filename, 'migrated', asset.migrated));
      elsif asset.media_type = 'image' then
        representative := coalesce(representative, asset.id);
      else
        first_video := coalesce(first_video, asset.id);
      end if;
    end loop;

    if not detail and coalesce(representative, first_video) is not null then
      targets := jsonb_build_array(jsonb_build_object('id', coalesce(representative, first_video),
        'kind', case when representative is null then 'poster' else 'thumbnail' end));
    end if;

    decision := 'none';
    for target in
      select * from jsonb_to_recordset(targets) as t(id uuid, kind text, filename text, migrated boolean)
    loop
      decision := 'none';
      if p_images then
        decision := 'delivery';
        candidate := p_candidates -> target.id::text;
        -- Without a local candidate and with a registered row, ordinary M4
        -- delivery will validate everything it needs. Missing rows are checked
        -- by the existing generation eligibility/receipt boundary.
        if target.migrated then
          -- Legacy derivatives come from the cutover registry. M4 authorizes
          -- each read. Never ask the native generator or use its cache proof.
          if target.kind = 'thumbnail' and not exists (
            select 1 from public.media_derivatives
            where media_asset_id = target.id and kind = 'thumbnail' and profile_version = 1
          ) and exists (
            select 1 from public.media_derivatives
            where media_asset_id = target.id and kind = 'preview' and profile_version = 1
          ) then
            decision := 'preview';
          end if;
        elsif private.original_retirement_state_for(target.id) is null and (candidate is not null or not exists (
          select 1 from public.media_derivatives
          where media_asset_id = target.id and kind::text = target.kind
            and profile_version = 1
        )) then
          begin
            source := private.native_v2_thumbnail_source(
              p_subject, p_expires, p_binding, p_session, target.id);
            if (source->>'ready')::boolean then
              if candidate is not null then
                select * into strict live from private.lock_media_delivery_state(
                  p_subject, false, target.id, target.kind, 1::smallint, p_expires);
                -- The trusted generator writes without upsert, verifies bytes,
                -- and checks this SHA on the Storage row when registering.
                -- Match that row against the exact locked M4 registration.
                perform 1 from storage.objects s join public.media_derivatives d
                  on d.media_asset_id = target.id and d.kind::text = target.kind
                    and d.profile_version = 1 and d.storage_path = s.name
                where live.survey_id = p_survey and live.observation_id = asked.id
                  and live.storage_bucket = 'v2-media' and s.bucket_id = live.storage_bucket
                  and s.name = live.storage_path and s.name = source->>'thumbnailPath'
                  and d.mime_type = 'image/webp' and candidate->>'mime' = d.mime_type
                  and s.metadata->>'mimetype' = d.mime_type
                  and s.metadata->>'size' = d.byte_size::text
                  and candidate->>'size' = d.byte_size::text
                  and candidate->>'observation' = asked.id::text
                  and candidate->>'kind' = target.kind and candidate->>'version' = '1'
                  and candidate->>'sha256' ~ '^[0-9a-f]{64}$'
                  and candidate->>'sha256' = s.user_metadata->>'sha256'
                for share of s nowait;
                if found then decision := 'match'; end if;
              end if;
            elsif not exists (
              select 1 from private.protected_media_objects
              where media_asset_id = target.id and object_class = 'derivative'
                and derivative_kind::text = target.kind and profile_version = 1
            ) then
              decision := 'missing';
            end if;
          exception when no_data_found or insufficient_privilege then
            -- This target has no usable list proof. Existing M4 independently
            -- checks it; a failed source check never requests generation.
            decision := 'delivery';
          end;
        end if;
      end if;
      if detail then
        decisions := decisions || jsonb_build_array(jsonb_build_object(
          'id', target.id, 'decision', decision, 'filename', target.filename)
          || case when target.migrated then '{"migrated":true}'::jsonb else '{}'::jsonb end);
      end if;
    end loop;
    if detail then
      rows := rows || jsonb_build_array(jsonb_build_object(
        'id', asked.id, 'entries', entries, 'derivatives', decisions));
      continue;
    end if;
    rows := rows || jsonb_build_array(jsonb_build_object(
      'id', asked.id, 'entries', entries, 'decision', decision));
  end loop;

  checked_at := clock_timestamp();
  if checked_at >= session_deadline or exists (
    select 1 from auth.users where id = p_subject and banned_until > checked_at
  ) then
    raise exception 'observation_list_unavailable' using errcode = '42501';
  end if;
  if membership.valid_until <= checked_at then return empty_result; end if;
  perform set_config('synchronous_commit', 'on', true);
  return case when detail then jsonb_build_object('detail', rows) else rows end;
end;
$$;


-- The existing Storage API cannot certify absent backend versions, orphaned
-- bytes, or drained resumable transfers. Record that independently reviewed
-- management evidence for the exact fenced object before claiming deletion.
create table private.original_retirement_drain_receipts (
  operation_id uuid primary key references private.original_retirements(id) on delete restrict,
  after_attempt integer not null default 0 check (after_attempt>=0),
  storage_identity jsonb not null,
  verified_at timestamptz not null default clock_timestamp(),
  valid_until timestamptz not null,
  evidence_reference text not null check (length(evidence_reference) between 1 and 200),
  check (valid_until > verified_at and valid_until <= verified_at + interval '1 day')
);
alter table private.original_retirement_drain_receipts enable row level security;
revoke all on private.original_retirement_drain_receipts
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;

create function private.original_retirement_catalog_identity(p_bucket text,p_path text)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select jsonb_build_object('id',id,'version',version,'size',metadata->>'size','mime',metadata->>'mimetype')
  from storage.objects where bucket_id=p_bucket and name=p_path for share nowait
$$;

create function private.retire_original(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_action text,
  p_survey uuid,p_media uuid,p_id uuid,p_input jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  owner_window private.original_retirement_control%rowtype;
  op private.original_retirements%rowtype;
  drain private.original_retirement_drain_receipts%rowtype;
  m public.media_assets%rowtype;
  original record;
  display record;
  derived record;
  catalogue jsonb;
  current_display jsonb;
  displays jsonb := '[]';
  b jsonb;
  snapshot jsonb;
  fingerprint text;
  proof jsonb := p_input->'proof';
  response jsonb;
  prior_claim private.original_retirement_events%rowtype;
  committed_display_hashes jsonb;
  claim_sha256 text;
  now_at timestamptz;
  authorization_until timestamptz;
  delete_until timestamptz;
  actor uuid;
  reason text;
  durable_state text;
  proof_valid boolean;
begin
  perform private.test_delete_assert_caller();
  if p_action is null or p_action not in ('plan','start','read','claim','recover','finish','uncertain','reappeared') then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  select * into owner_window from private.original_retirement_control where singleton for share;
  if p_subject is distinct from owner_window.subject or p_subject is null then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  -- Use the same authoritative current session, device, binding, membership,
  -- attribution and v2 checks used by B/M4. Lock the exact target for admission.
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='start' then
    perform 1 from public.observations o join public.media_assets a on a.observation_id=o.id
      where a.id=p_media and o.survey_id=p_survey for update of o nowait;
    perform 1 from public.media_assets a where a.id=p_media for update nowait;
  end if;
  select * into strict original from private.lock_media_delivery_provenance(
    p_subject,false,p_media,'original',null::smallint,p_expires)
  where survey_id=p_survey and participant_id=actor and binding_id=(p_binding->>3)::uuid
    and binding_epoch=(p_binding->>4)::bigint;

  select * into op from private.original_retirements where media_id=p_media for update nowait;
  if op.id is not null and (op.id is distinct from p_id or op.subject<>p_subject
    or op.participant_id<>actor or op.binding is distinct from p_binding
    or op.membership_generation<>original.membership_generation) then
    return jsonb_build_object('reason','existing_operation_or_binding_changed');
  end if;
  if op.id is null and p_action not in ('plan','start') then
    return jsonb_build_object('reason','no_operation');
  end if;
  select * into prior_claim from private.original_retirement_events
    where operation_id=op.id and event='delete_started' order by attempt desc limit 1;
  committed_display_hashes:=prior_claim.evidence->'displays';
  if p_action='start' and op.id is not null then
    return jsonb_build_object('reason','existing_operation','state',op.state);
  end if;
  if p_action='start' and (owner_window.admit_until is null or clock_timestamp()>=owner_window.admit_until) then
    return jsonb_build_object('reason','admission_closed');
  end if;
  if p_action in ('claim','recover') and
    (owner_window.delete_until is null or clock_timestamp()>=owner_window.delete_until) then
    return jsonb_build_object('reason','delete_window_closed','state',op.state);
  end if;

  select * into strict m from public.media_assets where id=p_media;
  b:=private.owner_original_custody_inventory_rows(p_subject,p_expires,p_binding,p_session,p_survey,null,p_media)
    ->'rows'->0;
  if b is null or b->>'sha256' is null or b->>'lineage' not in ('native','legacy')
    or m.owner_id<>p_subject or m.media_role<>'original'
    or m.storage_bucket<>original.storage_bucket or m.storage_path<>original.storage_path then
    return jsonb_build_object('reason','provenance','state',op.state,'row',b);
  end if;
  if b->'holds' ? 'reference'
    or (b->>'lineage'='native' and exists(select 1 from private.media_storage_seals where survey_id=p_survey))
    or exists(select 1 from public.observation_survey_change_events h
      join private.media_storage_seals s on s.survey_id in (h.old_survey_id,h.new_survey_id)
      where h.observation_id=m.observation_id and s.survey_id<>p_survey)
    or exists(select 1 from private.test_delete_jobs where observation_id=m.observation_id
      and (state<>'done' or media_id=m.id or target_kind<>'t0_photo'))
    or exists(select 1 from private.media_original_release_events where media_asset_id=p_media
      and (observation_id<>m.observation_id or survey_id<>p_survey or creator_participant_id<>actor)) then
    return jsonb_build_object('reason','protected_or_referenced','state',op.state,'row',b);
  end if;
  if exists(select 1 from private.media_upload_reservations r
      where (r.storage_bucket,r.storage_path)=(m.storage_bucket,m.storage_path)
        and (b->>'lineage'<>'native' or r.survey_id<>p_survey
          or r.state<>'finalized' or r.expires_at>clock_timestamp()))
    or exists(select 1 from private.media_upload_resume_permits permit
      join private.media_upload_reservations r on r.id=permit.reservation_id
      where (r.storage_bucket,r.storage_path)=(m.storage_bucket,m.storage_path) and permit.expires_at>clock_timestamp())
    then return jsonb_build_object('reason','upload_operation','state',op.state,'row',b);
  end if;
  if m.storage_path !~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
    or m.storage_path ~ '(^|/)\.{1,2}(/|$)'
    or split_part(m.storage_path,'/',1)<>p_subject::text
    or (b->>'lineage'='native' and not exists (
      select 1 from private.media_creator_attributions a join private.media_upload_reservations r on r.id=a.source_reservation_id
      where a.media_asset_id=m.id and m.storage_path=p_subject::text||'/native-v2/'||r.id::text))
    or exists(select 1 from private.protected_media_object_keys where
      protected_media_object_id=original.protected_object_id and id<>original.protected_key_id)
    or exists(select 1 from public.media_assets a where a.storage_path=m.storage_path and a.id<>m.id)
    then return jsonb_build_object('reason','alias_or_shared_key','state',op.state,'row',b);
  end if;

  for derived in select d.* from public.media_derivatives d where d.media_asset_id=m.id
    and d.profile_version=1 and (m.media_type='image' and d.kind in ('preview','thumbnail')
      or m.media_type='video' and d.kind='poster') order by d.kind
  loop
    select * into strict display from private.lock_media_delivery_state(
      p_subject,false,m.id,derived.kind::text,1::smallint,p_expires)
    where observation_id=m.observation_id and survey_id=p_survey and participant_id=actor;
    current_display:=private.original_retirement_catalog_identity(display.storage_bucket,display.storage_path);
    if (display.storage_bucket,display.storage_path)=(m.storage_bucket,m.storage_path)
      or current_display is null or current_display->>'mime'<>'image/webp'
      or current_display->>'size' is distinct from derived.byte_size::text
      or derived.mime_type<>'image/webp' or derived.byte_size not between 1 and 2097152
      or derived.width<1 or derived.height<1 then
      return jsonb_build_object('reason','display_unverified','state',op.state,'row',b);
    end if;
    displays:=displays||jsonb_build_array(jsonb_build_object(
      'bucket',display.storage_bucket,'path',display.storage_path,'kind',derived.kind,
      'size',derived.byte_size,'width',derived.width,'height',derived.height,
      'identity',current_display,'key',display.protected_key_id));
  end loop;
  if jsonb_array_length(displays)=0 or (m.media_type='image' and b->>'lineage'='native'
    and not displays @> '[{"kind":"thumbnail"}]'::jsonb) then
    return jsonb_build_object('reason','display_missing','state',op.state,'row',b);
  end if;

  if m.media_type='video' and (coalesce(m.width,0)<=0 or coalesce(m.height,0)<=0
      or m.duration_ms is null or m.duration_ms<0) then
    return jsonb_build_object('reason','metadata_missing','state',op.state,'row',b);
  end if;

  snapshot:=jsonb_build_object(
    'media',m.id,'observation',m.observation_id,'survey',p_survey,'lineage',b->>'lineage',
    'sha256',m.checksum_sha256,'size',m.file_size_bytes,'mime',m.mime_type,
    'type',m.media_type,'bucket',m.storage_bucket,'path',m.storage_path,'key',original.protected_key_id,
    'displays',displays,'metadata',b->'metadata','filename',m.original_filename,
    'capturedAt',m.captured_at,'captureSource',m.captured_at_source,'width',m.width,'height',m.height,
    'durationMs',m.duration_ms);
  catalogue:=private.original_retirement_catalog_identity(m.storage_bucket,m.storage_path);
  fingerprint:=encode(extensions.digest(convert_to(
    jsonb_build_array(snapshot,coalesce(op.storage_identity,catalogue))::text,'UTF8'),'sha256'),'hex');
  if op.id is not null and snapshot is distinct from op.manifest then
    return jsonb_build_object('reason','manifest_changed','state',op.state,'row',b);
  end if;
  if op.id is not null and (p_action='reappeared' and catalogue is not null
    or op.state='server_original_retired' and catalogue is not null) then
    p_action:='reappeared';
  end if;

  -- Recheck time after locks. The proof about the physical Storage backend
  -- is valid only for the lifetime and catalogue identity that were reviewed.
  now_at:=clock_timestamp();
  select least(private.lock_native_media_resume_session(p_subject,p_expires,p_session),valid_until)
    into strict authorization_until from public.session_memberships
    where survey_id=p_survey and participant_id=actor;
  if now_at>=authorization_until or exists(select 1 from auth.users
    where id=p_subject and banned_until>now_at) then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  if p_action in ('start','claim','recover') then
    proof_valid:=proof->>'sha256'=m.checksum_sha256
      and proof->>'size'=m.file_size_bytes::text
      and jsonb_typeof(proof->'displays')='object'
      and not exists(select 1 from jsonb_array_elements(displays) item
        where coalesce(proof->'displays'->>(item->>'kind'),'') !~ '^[0-9a-f]{64}$')
      and (proof->>'checkedAt')::timestamptz between now_at-interval '2 minutes' and now_at
      and (m.media_type<>'image' or (
        proof->>'metadataState' in ('stored','extracted','no_exif')
        and proof->'metadata'->>'extractor'='client/exifreader'
        and proof->'metadata'->>'version' ~ '^\d+\.\d+\.\d+'
        and jsonb_typeof(proof->'metadata'->'width')='number'
        and jsonb_typeof(proof->'metadata'->'height')='number'
        and proof->'metadata'->>'source' in ('stored','external_readback')
        and pg_column_size(proof->'metadata')<=4096));
  end if;
  if p_input->>'claim' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    claim_sha256:=encode(extensions.digest(convert_to(p_input->>'claim','UTF8'),'sha256'),'hex');
  end if;
  perform set_config('synchronous_commit','on',true);
  if p_action in ('plan','start') then
    if catalogue is null or catalogue->>'version' is null or catalogue->>'size' is distinct from m.file_size_bytes::text
      or catalogue->>'mime' is distinct from m.mime_type then
      reason:='original_catalogue_unverified';
    elsif p_action='start' then
      if owner_window.admit_until<=now_at then
        reason:='admission_closed';
      elsif p_input->>'fingerprint' is distinct from fingerprint
        or coalesce(p_input->>'approval','') !~ '^[a-f0-9]{64}$' then
        reason:='plan_changed';
      elsif proof_valid is distinct from true then
        reason:='readback_unverified';
      else
        insert into private.original_retirements(id,media_id,observation_id,survey_id,subject,participant_id,
          binding,membership_generation,approval_sha256,manifest,bucket,path,storage_identity)
        values(p_id,m.id,m.observation_id,p_survey,p_subject,actor,p_binding,original.membership_generation,
          p_input->>'approval',snapshot,m.storage_bucket,m.storage_path,catalogue) returning * into op;
      end if;
    end if;
  elsif p_action in ('claim','recover') then
    select * into drain from private.original_retirement_drain_receipts where operation_id=op.id for share;
    if owner_window.delete_until<=now_at then
      reason:='delete_window_closed';
    elsif op.approval_sha256 is distinct from p_input->>'approval'
      or p_input->>'fingerprint' is distinct from fingerprint then
      reason:='plan_changed';
    elsif exists(select 1 from private.original_retirement_events where operation_id=op.id
      and event in ('confirmed_absent','reappeared'))
      or (p_action='claim' and prior_claim.attempt is not null) then
      reason:='reconcile_only';
    elsif p_action='recover' and (
      prior_claim.attempt is null or p_input->>'priorAttempt' is distinct from prior_claim.attempt::text) then
      reason:='prior_claim_changed';
    elsif p_action='recover' and (prior_claim.evidence->>'until')::timestamptz>now_at then
      reason:='prior_claim_active';
    elsif drain.operation_id is null or drain.verified_at<op.started_at
      or drain.storage_identity is distinct from op.storage_identity
      or drain.valid_until<=now_at or drain.verified_at>now_at
      or now_at<op.started_at+interval '300 seconds'
      or exists(select 1 from private.media_delivery_preparations where media_asset_id=m.id
        and requested_class='original' and created_at>now_at-interval '300 seconds')
      or exists(select 1 from private.media_original_release_events where media_asset_id=m.id
        and authorized_at>now_at-interval '300 seconds') then
      reason:='drain_unverified';
    elsif drain.after_attempt<>coalesce(prior_claim.attempt,0) or
      (p_action='recover' and drain.verified_at<(prior_claim.evidence->>'until')::timestamptz) then
      reason:='prior_delete_unverified';
    elsif catalogue is distinct from op.storage_identity then
      reason:='original_changed';
    elsif proof_valid is distinct from true or
      (p_action='recover' and proof->'displays' is distinct from committed_display_hashes) then
      reason:='readback_unverified';
    elsif claim_sha256 is null or exists(select 1 from private.original_retirement_events e
      where e.operation_id=op.id and e.event='delete_started'
        and e.evidence->>'claimSha256'=claim_sha256) then
      reason:='claim_unavailable';
    else
      delete_until:=least(owner_window.delete_until,drain.valid_until,authorization_until,now_at+interval '15 seconds');
      insert into private.original_retirement_events(operation_id,event,attempt,evidence)
        values(op.id,'delete_started',coalesce(prior_claim.attempt,0)+1,(proof-'metadata')||jsonb_build_object(
          'claimSha256',claim_sha256,'until',delete_until,'session',p_session,'expires',p_expires,
          'drain',drain.evidence_reference,'drainVerifiedAt',drain.verified_at,
          'drainValidUntil',drain.valid_until,'afterAttempt',drain.after_attempt));
      -- G0 freezes the legacy insert path for v2. Keep the strictly
      -- re-extracted SHA-bound facts as C provenance, with the same B reader.
      update private.original_retirements set state='retirement_pending',
        saved_metadata=coalesce(saved_metadata,case when m.media_type='image' and
          proof->'metadata'->>'source'='external_readback' then proof->'metadata' end) where id=op.id;
      response:=jsonb_build_object('claimed',true,'validUntil',delete_until);
    end if;
  elsif p_action='finish' then
    if catalogue is not null or p_input->>'absence' is distinct from 'authorized_storage_get'
      or committed_display_hashes is null or p_input->'displays' is distinct from committed_display_hashes
      or exists(select 1 from private.original_retirement_events where operation_id=op.id and event='reappeared') then
      reason:='absence_unverified';
    else
      insert into private.original_retirement_events(operation_id,event,evidence)
        values(op.id,'confirmed_absent',jsonb_build_object('evidence','authorized_storage_get_and_catalogue_absent'))
        on conflict do nothing;
      update private.original_retirements set state='server_original_retired' where id=op.id returning * into op;
    end if;
  elsif p_action='uncertain' and op.state<>'server_original_retired'
    and claim_sha256=prior_claim.evidence->>'claimSha256' then
    insert into private.original_retirement_events(operation_id,event,attempt,evidence)
      values(op.id,'uncertain',prior_claim.attempt,'{}') on conflict do nothing;
    update private.original_retirements set state='retirement_uncertain' where id=op.id returning * into op;
  elsif p_action='reappeared' then
    insert into private.original_retirement_events(operation_id,event,evidence)
      values(op.id,'reappeared','{}') on conflict do nothing;
    update private.original_retirements set state='retirement_uncertain' where id=op.id returning * into op;
  end if;

  durable_state:=coalesce(op.state::text,'original_available');
  return jsonb_build_object('state',durable_state,'row',b,'reason',reason,'fingerprint',fingerprint,
    'manifest',snapshot,'cataloguePresent',catalogue is not null,
    'deleteStarted',committed_display_hashes is not null or coalesce((response->>'claimed')::boolean,false),
    'priorAttempt',prior_claim.attempt,
    'displayHashes',committed_display_hashes)
    ||coalesce(response,'{}');
exception when no_data_found or too_many_rows or lock_not_available then
  return jsonb_build_object('reason','authorization_or_target_unavailable');
end $$;

revoke all on function private.original_retirement_catalog_identity(text,text),
  private.retire_original(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,uuid,jsonb)
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;
grant execute on function private.retire_original(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,uuid,jsonb)
  to test_delete_server;

-- M6's seal remains installed for all operations. For a completed legacy
-- cutover the exact original can cross its DELETE guard only through a
-- current one-use C claim and the existing privileged Storage API identity.
create function private.retirement_storage_delete_authorized(p_object jsonb,p_survey uuid)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare admitted record; now_at timestamptz; request_claim text;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or session_user<>'supabase_storage_admin'
    or current_setting('role',true) is distinct from 'service_role' then return false; end if;
  -- A request delayed from an older attempt must never use a later claim.
  request_claim:=nullif(current_setting('request.headers',true),'')::jsonb->>'x-sfn-retirement-claim';
  if request_claim is null or request_claim !~
    '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then return false; end if;
  select r.subject,r.participant_id,r.binding,r.membership_generation,r.survey_id,e.evidence,c.delete_until
  into admitted
  from private.original_retirements r
  cross join lateral (
    select e.evidence from private.original_retirement_events e where e.operation_id=r.id
      and e.event='delete_started' order by e.attempt desc limit 1
  ) e
  join private.original_retirement_control c on c.subject=r.subject
  where r.bucket=p_object->>'bucket_id' and r.path=p_object->>'name'
    and (p_survey is null or (r.survey_id=p_survey and r.manifest->>'lineage'='legacy'
      and exists(select 1 from private.legacy_survey_cutover_completions s where s.survey_id=r.survey_id)))
    and r.state='retirement_pending'
    and p_object->>'id'=r.storage_identity->>'id'
    and p_object->>'version'=r.storage_identity->>'version'
    and p_object->'metadata'->>'size'=r.storage_identity->>'size'
    and p_object->'metadata'->>'mimetype'=r.storage_identity->>'mime'
  for share of r,c;
  now_at:=clock_timestamp();
  if not found or admitted.delete_until is null or admitted.delete_until<=now_at
    or (admitted.evidence->>'until')::timestamptz<=now_at
    or admitted.evidence->>'claimSha256' is distinct from
      encode(extensions.digest(convert_to(request_claim,'UTF8'),'sha256'),'hex') then return false; end if;
  return private.test_delete_identity(admitted.subject,(admitted.evidence->>'expires')::timestamptz,
    admitted.binding,(admitted.evidence->>'session')::uuid)=admitted.participant_id
    and exists(select 1 from public.session_memberships where survey_id=admitted.survey_id
      and participant_id=admitted.participant_id and generation=admitted.membership_generation
      and role='contributor' and status='active' and valid_from<=now_at and (valid_until is null or valid_until>now_at))
    and not exists(select 1 from auth.users where id=admitted.subject and banned_until>now_at);
end $$;

create function private.guard_retirement_storage_delete() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select 1 from private.original_retirements r where r.bucket=old.bucket_id and r.path=old.name)
    and not private.retirement_storage_delete_authorized(to_jsonb(old),null) then
    raise exception 'original_retirement_delete_unavailable' using errcode='42501';
  end if;
  return old;
end $$;
create trigger original_retirement_storage_delete before delete on storage.objects
  for each row execute function private.guard_retirement_storage_delete();
revoke all on function private.retirement_storage_delete_authorized(jsonb,uuid),
  private.guard_retirement_storage_delete()
  from public,anon,authenticated,service_role,media_delivery_server,media_upload_server,test_delete_server;

create or replace function private.guard_selected_seal_mutation()
returns trigger language plpgsql security definer set search_path='' as $$
declare row_data jsonb; ids uuid[]:='{}'; obs_id uuid; media_id uuid; object_id uuid; sid uuid;
begin
  if tg_table_name='surveys' and tg_op='UPDATE' then
    if private.m7_gate_matches(old,new) then return new; end if;
  end if;
  for row_data in select x from unnest(array[case when tg_op<>'INSERT' then to_jsonb(old) end,
    case when tg_op<>'DELETE' then to_jsonb(new) end]) x where x is not null loop
    if tg_table_name='surveys' then ids:=ids||array[(row_data->>'id')::uuid];
    elsif tg_table_name='objects' then
      ids:=ids||array(select unnest(array[o.survey_id]
          ||array(select old_survey_id from public.observation_survey_change_events where observation_id=o.id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=o.id))
        from private.protected_media_object_keys k join private.protected_media_objects po on po.id=k.protected_media_object_id
        join public.media_assets m on m.id=po.media_asset_id join public.observations o on o.id=m.observation_id
        where k.storage_bucket=row_data->>'bucket_id' and k.storage_path=row_data->>'name');
    else
      ids:=ids||array[(row_data->>'survey_id')::uuid,(row_data->>'old_survey_id')::uuid,(row_data->>'new_survey_id')::uuid];
      obs_id:=(row_data->>'observation_id')::uuid;
      if tg_table_name='observations' then obs_id:=(row_data->>'id')::uuid; end if;
      media_id:=(row_data->>'media_asset_id')::uuid;
      if tg_table_name='media_assets' then media_id:=(row_data->>'id')::uuid; obs_id:=(row_data->>'observation_id')::uuid; end if;
      if tg_table_name='protected_media_object_keys' then
        object_id:=(row_data->>'protected_media_object_id')::uuid;
        select media_asset_id into media_id from private.protected_media_objects where id=object_id;
      end if;
      if obs_id is null and media_id is not null then select observation_id into obs_id from public.media_assets where id=media_id; end if;
      if obs_id is not null then
        select survey_id into sid from public.observations where id=obs_id;
        ids:=ids||array[sid]||array(select old_survey_id from public.observation_survey_change_events where observation_id=obs_id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=obs_id);
      end if;
    end if;
  end loop;
  for sid in select distinct x from unnest(ids) x where x is not null order by x loop
    perform 1 from public.surveys where id=sid for update;
    if exists(select 1 from private.media_storage_seals where survey_id=sid) then
      if tg_table_schema='storage' and tg_table_name='objects' and tg_op='DELETE'
        and private.retirement_storage_delete_authorized(to_jsonb(old),sid) then continue; end if;
      raise exception 'selected_survey_is_sealed' using errcode='42501';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if; return new;
end $$;

create or replace function private.test_delete_photo_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_media uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare target jsonb; participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select o1.* into strict o from public.observations o1 join public.media_assets m on m.observation_id=o1.id
    where m.id=p_media for update of o1 nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  select * into strict s from private.test_delete_scopes
    where auth_subject=p_subject and participant_id=participant and survey_id=o.survey_id for share nowait;
  perform 1 from public.media_assets where id=p_media for update nowait;
  perform 1 from private.media_upload_reservations where id in
    (select reservation_id from private.media_upload_receipts where media_asset_id=p_media) for update nowait;
  if exists(select 1 from private.original_retirements where observation_id=o.id)
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id and target_kind='observation_no_media')
    or exists(select 1 from private.test_delete_jobs where media_id=p_media)
    or exists(select 1 from private.media_delivery_preparations where media_asset_id=p_media
      and (auth_subject<>p_subject or participant_id<>participant or observation_id<>o.id or survey_id<>o.survey_id))
    or exists(select 1 from private.media_original_release_events where media_asset_id=p_media
      and (creator_participant_id<>participant or observation_id<>o.id or survey_id<>o.survey_id)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  target:=private.test_delete_photo_target_preview(p_subject,p_expires,p_binding,p_session,p_media);
  return target||jsonb_build_object('creator_participant_id',participant,'scope',to_jsonb(s),
    'dependent_rows',private.test_delete_photo_rows(p_media,(target->>'reservation_id')::uuid));
exception when no_data_found or too_many_rows then
  raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

commit;
