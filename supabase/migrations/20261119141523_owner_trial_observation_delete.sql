-- T0 observation bundle: atomic admission/fence; existing exact media jobs.
-- No scope, LOGIN, credential, flag or general-role permission is enabled.
begin;
alter table private.test_delete_jobs add column parent_job_id uuid references private.test_delete_jobs(id) on delete restrict;
create index test_delete_jobs_parent on private.test_delete_jobs(parent_job_id) where parent_job_id is not null;
alter table private.test_delete_jobs drop constraint test_delete_jobs_target_kind_check;
alter table private.test_delete_jobs add constraint test_delete_jobs_target_kind_check check
 ((target_kind in ('observation_no_media','t0_observation') and media_id is null)
  or (target_kind='t0_photo' and media_id is not null));
drop index private.test_delete_observation_target;
create unique index test_delete_observation_target on private.test_delete_jobs(observation_id)
 where target_kind in ('observation_no_media','t0_observation');

create or replace function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation') and observation_id=old.id;
    if j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
      or j.executor_xid is distinct from pg_current_xact_id()
      or j.identity_manifest->>'observation_sha256' is distinct from
        encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select to_jsonb(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
      or not exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=old.id) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    return old;
  end if;
  -- created_at is the DB receipt time used by positive scope, not observed_at.
  -- Reject supplied back/future dates; never rewrite existing rows or capture
  -- instants. Ordinary INSERT's existing default is transaction_timestamp().
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  if (tg_op='INSERT' and new.created_at is distinct from transaction_timestamp()) then
    raise exception 'observation_creation_time_server_owned' using errcode='42501';
  end if;
  if tg_op='UPDATE' and new.created_at is distinct from old.created_at then
    raise exception 'observation_creation_time_immutable' using errcode='42501';
  end if;
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation') and observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation') and (observation_id=new.id
      or identity_manifest->>'client_sync_id'=new.client_sync_id::text))
    or exists(select 1 from private.test_delete_tombstones
      where (id_kind='observation' and target_id=new.id)
      or (id_kind='client_sync' and target_id=new.client_sync_id)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  return new;
end $$;

create or replace function private.test_delete_history_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op<>'DELETE' then raise exception 'history_is_append_only' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id and target_kind in ('observation_no_media','t0_observation');
  if tg_table_schema<>'public' or tg_table_name not in ('place_change_events','observation_time_change_events')
    or j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
    or j.executor_xid is distinct from pg_current_xact_id()
    or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
    or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select to_jsonb(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
    or not exists(select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
      where e->>'table'=tg_table_name and e->>'id'=old.id::text
      and e->>'sha256'=encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return old;
end $$;

create or replace function private.test_delete_assert_unfenced(p_observation uuid) returns void
language plpgsql volatile security definer set search_path='' as $$
begin
  -- A pre-fence Repeatable Read snapshot cannot see a newly committed job or
  -- tombstone. Never permit a writer to rely on that stale snapshot.
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  perform 1 from public.observations where id=p_observation for share nowait;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation') and observation_id=p_observation)
    or exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=p_observation) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
end $$;

create or replace function private.test_delete_job_guard() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op<>'UPDATE' or
    (to_jsonb(new)-array['cleanup_evidence','state','executor_backend','executor_xid'])
      is distinct from (to_jsonb(old)-array['cleanup_evidence','state','executor_backend','executor_xid'])
    or (old.state='done' and (old.target_kind not in ('t0_photo','t0_observation') or new.state<>'done'
      or new.executor_backend is not null or new.executor_xid is not null))
    or jsonb_array_length(new.cleanup_evidence)<jsonb_array_length(old.cleanup_evidence)
    or exists(select 1 from jsonb_array_elements(old.cleanup_evidence) with ordinality e(value,n)
      where new.cleanup_evidence->(e.n::int-1) is distinct from e.value) then
    raise exception 'test_delete_immutable' using errcode='42501'; end if;
  return new;
end $$;

create function private.test_delete_bundle_media_preview(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid, p_media uuid
) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  participant uuid;
  m public.media_assets%rowtype;
  o public.observations%rowtype;
  s private.test_delete_scopes%rowtype;
  r private.media_upload_reservations%rowtype;
  receipt private.media_upload_receipts%rowtype;
  thumbnail_path text;
begin
  perform private.test_delete_assert_caller();
  participant := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict m from public.media_assets where id=p_media;
  select * into strict o from public.observations where id=m.observation_id;
  select * into strict s from private.test_delete_scopes
    where auth_subject=p_subject and participant_id=participant and survey_id=o.survey_id;
  if s.stage<>'T0'
    or not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id)
    or o.creator_participant_id is distinct from participant
    or o.observer_id is distinct from p_subject
    or o.observation_visibility is distinct from 'private'
    or o.created_at<s.created_from or o.created_at>=s.created_until
    or (s.lineage='official_operation' and not exists(
      select 1 from private.official_survey_create_operations op
        where op.survey_id=o.survey_id and op.created_at<=o.created_at))
    or m.owner_id is distinct from p_subject
    or m.media_type not in ('image','video')
    or m.media_role is distinct from 'original'
    or m.upload_status is distinct from 'uploaded'
    or m.storage_bucket is distinct from 'v2-media'
    or m.source_media_asset_id is not null
    or exists(select 1 from private.test_delete_jobs j where j.observation_id=o.id and j.target_kind in ('observation_no_media','t0_observation'))
    or exists(select 1 from public.media_assets a where a.source_media_asset_id=m.id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  select * into strict receipt from private.media_upload_receipts where media_asset_id=m.id;
  select * into strict r from private.media_upload_reservations where id=receipt.reservation_id;
  if r.state is distinct from 'finalized'
    or r.auth_subject is distinct from p_subject
    or r.participant_id is distinct from participant
    or r.observation_id is distinct from o.id or r.survey_id is distinct from o.survey_id
    or r.operation_id is distinct from receipt.operation_id
    or m.client_sync_id is distinct from r.operation_id
    or r.storage_bucket is distinct from m.storage_bucket
    or r.storage_path is distinct from m.storage_path
    or r.expected_size_bytes is distinct from receipt.verified_size_bytes
    or r.expected_mime_type is distinct from receipt.verified_mime_type
    or r.expected_sha256 is distinct from receipt.verified_sha256
    or m.file_size_bytes is distinct from receipt.verified_size_bytes
    or m.mime_type is distinct from receipt.verified_mime_type
    or m.checksum_sha256 is distinct from receipt.verified_sha256
    or not exists(select 1 from private.media_creator_attributions a
      where a.media_asset_id=m.id and a.participant_id=participant
        and a.source_kind='native_v2_reservation' and a.source_reservation_id=r.id)
    or not exists(select 1 from private.protected_media_objects a
      join private.protected_media_object_keys k on k.protected_media_object_id=a.id
      where a.id=receipt.protected_object_id and a.media_asset_id=m.id
        and a.object_class='original' and k.id=receipt.protected_key_id
        and k.storage_bucket=m.storage_bucket and k.storage_path=m.storage_path) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  -- Keep the deterministic path in the preview even before the representative
  -- thumbnail has registered a row. A write may already be underway at that key.
  thumbnail_path := m.owner_id::text||'/observations/'||o.id::text
    ||'/derived/'||m.id::text||'/v1/'||case when m.media_type='video' then 'poster' else 'thumbnail' end||'.webp';
  if exists(select 1 from public.media_derivatives d where d.media_asset_id=m.id
    and (d.kind::text<>case when m.media_type='video' then 'poster' else 'thumbnail' end or d.profile_version<>1 or d.storage_path<>thumbnail_path))
    or exists(select 1 from public.media_derivatives d
      where d.storage_path=thumbnail_path and d.media_asset_id<>m.id)
    or exists(select 1 from public.media_assets a where a.id<>m.id
      and a.storage_bucket='v2-media' and a.storage_path in (m.storage_path,thumbnail_path))
    or exists(select 1 from public.media_derivatives d where d.media_asset_id<>m.id
      and d.storage_path in (m.storage_path,thumbnail_path))
    or exists(select 1 from private.protected_media_object_keys k
      join private.protected_media_objects a on a.id=k.protected_media_object_id
      where (a.media_asset_id=m.id and not (
        k.id=receipt.protected_key_id or
        (a.object_class='derivative' and a.derivative_kind::text=case when m.media_type='video' then 'poster' else 'thumbnail' end and a.profile_version=1
          and k.storage_bucket='v2-media' and k.storage_path=thumbnail_path)))
        or (a.media_asset_id<>m.id and k.storage_bucket='v2-media'
          and k.storage_path in (m.storage_path,thumbnail_path))) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  return jsonb_build_object(
    'kind','t0_photo','scope_id',s.id,'observation_id',o.id,'survey_id',o.survey_id,
    'media_id',m.id,'reservation_id',r.id,'operation_id',r.operation_id,'receipt_id',receipt.id,
    'original',jsonb_build_object('bucket',m.storage_bucket,'path',m.storage_path,
      'size',receipt.verified_size_bytes,'mime',receipt.verified_mime_type,'sha256',receipt.verified_sha256),
    'thumbnail',jsonb_build_object('bucket','v2-media','path',thumbnail_path));
exception when no_data_found or too_many_rows then
  raise exception 'test_delete_unavailable' using errcode='42501';
end;
$$;

-- Parent history plus the exact child closures are the only allowed incoming
-- references. Unknown/FK-added dependencies refuse before any Storage deletion.
create function private.test_delete_bundle_rows(p_observation uuid,p_subject uuid,p_media jsonb)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare rows jsonb; allowed jsonb; c record; child jsonb; e jsonb; parent jsonb;
begin
  if exists(select 1 from public.place_change_events where observation_id=p_observation and (owner_id<>p_subject or changed_by<>p_subject))
    or exists(select 1 from public.observation_time_change_events where observation_id=p_observation and (owner_id<>p_subject or changed_by<>p_subject))
    or exists(select 1 from private.media_upload_finalization_gate g join private.media_upload_reservations r on r.id=g.reservation_id where r.observation_id=p_observation)
    or exists(select 1 from private.observation_survey_change_gate where observation_id=p_observation)
    or exists(select 1 from private.media_delivery_preparations p where p.observation_id=p_observation
      and not exists(select 1 from jsonb_array_elements(p_media) m where m->>'media_id'=p.media_asset_id::text)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  select coalesce(jsonb_agg(x order by x->>'table',x->>'id'),'[]') into rows from (
    select jsonb_build_object('table','place_change_events','id',h.id,'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex')) x
      from public.place_change_events h where observation_id=p_observation
    union all select jsonb_build_object('table','observation_time_change_events','id',h.id,'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex'))
      from public.observation_time_change_events h where observation_id=p_observation
  ) q;
  select coalesce(jsonb_agg(r),'[]') into allowed from jsonb_array_elements(p_media) m,
    jsonb_array_elements(m->'dependent_rows') r;
  select to_jsonb(o) into strict parent from public.observations o where id=p_observation;
  -- Include history parents themselves to catch future incoming references to
  -- append-only evidence, as well as direct Observation references.
  for e in select jsonb_build_object('table','public.observations','row',parent)
    union all select jsonb_build_object('table','public.place_change_events','row',to_jsonb(h)) from public.place_change_events h where observation_id=p_observation
    union all select jsonb_build_object('table','public.observation_time_change_events','row',to_jsonb(h)) from public.observation_time_change_events h where observation_id=p_observation loop
    for c in select k.conrelid::regclass relation,
      (select string_agg(format('to_jsonb(t)->%L=$1->%L',a.attname,b.attname),' and ' order by u.n)
        from unnest(k.conkey,k.confkey) with ordinality u(src,dst,n)
        join pg_attribute a on a.attrelid=k.conrelid and a.attnum=u.src
        join pg_attribute b on b.attrelid=k.confrelid and b.attnum=u.dst) condition
      from pg_constraint k where k.contype='f' and k.confrelid=(e->>'table')::regclass loop
      for child in execute format('select to_jsonb(t) from %s t where %s',c.relation,c.condition) using e->'row' loop
        if not exists(select 1 from jsonb_array_elements(allowed) r where (r->>'table')::regclass=c.relation
            and child @> (r->'key') and r->>'sha256'=encode(extensions.digest(convert_to(child::text,'UTF8'),'sha256'),'hex'))
          and not exists(select 1 from jsonb_array_elements(rows) r where ('public.'||(r->>'table'))::regclass=c.relation
            and r->>'id'=child->>'id' and r->>'sha256'=encode(extensions.digest(convert_to(child::text,'UTF8'),'sha256'),'hex')) then
          raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      end loop;
    end loop;
  end loop;
  return rows;
end $$;

-- Internal bundle resolver. The existing single-photo UI remains image-only.
create function private.test_delete_bundle_media_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_media uuid) returns jsonb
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
  if exists(select 1 from private.test_delete_jobs where observation_id=o.id and target_kind in ('observation_no_media','t0_observation'))
    or exists(select 1 from private.test_delete_jobs where media_id=p_media)
    or exists(select 1 from private.media_delivery_preparations where media_asset_id=p_media
      and (auth_subject<>p_subject or participant_id<>participant or observation_id<>o.id or survey_id<>o.survey_id))
    or exists(select 1 from private.media_original_release_events where media_asset_id=p_media
      and (creator_participant_id<>participant or observation_id<>o.id or survey_id<>o.survey_id)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  target:=private.test_delete_bundle_media_preview(p_subject,p_expires,p_binding,p_session,p_media);
  if exists(select 1 from public.media_metadata_extractions where media_asset_id=p_media and owner_id<>p_subject) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return target||jsonb_build_object('creator_participant_id',participant,'scope',to_jsonb(s),
    'dependent_rows',private.test_delete_photo_rows(p_media,(target->>'reservation_id')::uuid));
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create function private.test_delete_bundle_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_observation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
  media jsonb:='[]'; m record; target jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict o from public.observations where id=p_observation for update nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  select * into strict s from private.test_delete_scopes where auth_subject=p_subject and participant_id=participant and survey_id=o.survey_id for share nowait;
  if s.stage<>'T0' or not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id)
    or o.creator_participant_id is distinct from participant or o.observer_id is distinct from p_subject
    or o.observation_visibility<>'private' or o.created_at<s.created_from or o.created_at>=s.created_until
    or (s.lineage='official_operation' and not exists(select 1 from private.official_survey_create_operations op where op.survey_id=o.survey_id and op.created_at<=o.created_at))
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id and
      (target_kind<>'t0_photo' or state<>'done' or auth_subject<>p_subject or scope_id<>s.id
        or identity_manifest->>'creator_participant_id' is distinct from participant::text)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  for m in select id from public.media_assets where observation_id=o.id order by id loop
    target:=private.test_delete_bundle_media_target(p_subject,p_expires,p_binding,p_session,m.id);
    media:=media||jsonb_build_array(target);
  end loop;
  return jsonb_build_object('kind','t0_observation','scope_id',s.id,'scope',to_jsonb(s),
    'observation_id',o.id,'survey_id',o.survey_id,'creator_participant_id',participant,'client_sync_id',o.client_sync_id,
    'observation_sha256',encode(extensions.digest(convert_to(to_jsonb(o)::text,'UTF8'),'sha256'),'hex'),
    'dependent_rows',private.test_delete_bundle_rows(o.id,p_subject,media),'media',media,
    'prior_jobs',coalesce((select jsonb_agg(id order by id) from private.test_delete_jobs
      where observation_id=o.id and target_kind='t0_photo' and state='done'),'[]'::jsonb));
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create function private.test_delete_bundle_validate(p_job uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare j private.test_delete_jobs%rowtype; s private.test_delete_scopes%rowtype; o public.observations%rowtype;
  child private.test_delete_jobs%rowtype; media jsonb:='[]'; target jsonb;
begin
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_observation';
  if (select count(*) from private.test_delete_jobs where parent_job_id=j.id)<>jsonb_array_length(j.identity_manifest->'media') then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  for child in select * from private.test_delete_jobs where parent_job_id=j.id order by media_id loop
    target:=private.test_delete_photo_validate(child.id);
    if child.target_kind<>'t0_photo' or child.auth_subject<>j.auth_subject or child.observation_id<>j.observation_id
      or child.scope_id<>j.scope_id or not exists(select 1 from jsonb_array_elements(j.identity_manifest->'media') m
        where m=(target-'request_binding'-'request_auth_session')) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if child.state='active' then media:=media||jsonb_build_array(target); end if;
  end loop;
  for target in select value from jsonb_array_elements(j.identity_manifest->'prior_jobs') loop
    select * into strict child from private.test_delete_jobs where id=(target#>>'{}')::uuid;
    if child.target_kind<>'t0_photo' or child.state<>'done' or child.auth_subject<>j.auth_subject
      or child.observation_id<>j.observation_id or child.scope_id<>j.scope_id then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    perform private.test_delete_photo_validate(child.id);
  end loop;
  if j.state='done' then
    if exists(select 1 from public.observations where id=j.observation_id)
      or media<>'[]'::jsonb
      or not exists(select 1 from private.test_delete_tombstones where auth_subject=j.auth_subject and id_kind='observation' and target_id=j.observation_id)
      or (j.identity_manifest->>'client_sync_id' is not null and not exists(select 1 from private.test_delete_tombstones
        where auth_subject=j.auth_subject and id_kind='client_sync' and target_id=(j.identity_manifest->>'client_sync_id')::uuid)) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  else
    select * into strict o from public.observations where id=j.observation_id for update nowait;
    perform 1 from public.surveys where id=o.survey_id for update nowait;
    select * into strict s from private.test_delete_scopes where id=j.scope_id for share nowait;
    if (to_jsonb(s)-'enabled') is distinct from ((j.identity_manifest->'scope')-'enabled')
      or (not s.enabled and not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) e where e->>'destructive_started'='true'))
      or not s.scientific_nonadoption_confirmed or not s.external_use_review_complete
      or exists(select 1 from public.surveys where id=o.survey_id and (authz_version<>2 or creator_participant_id<>s.participant_id))
      or exists(select 1 from private.media_storage_seals where survey_id=o.survey_id)
      or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
      or exists(select 1 from private.media_cutover_target_registrations where survey_id=o.survey_id)
      or exists(select 1 from private.cutover_readiness_artifacts where survey_id=o.survey_id)
      or j.identity_manifest->>'observation_sha256' is distinct from encode(extensions.digest(convert_to(to_jsonb(o)::text,'UTF8'),'sha256'),'hex')
      or j.identity_manifest->'dependent_rows' is distinct from private.test_delete_bundle_rows(o.id,j.auth_subject,media) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  end if;
  return j.identity_manifest;
end $$;

create function private.test_delete_bundle_internal(p_job uuid,p_action text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype; manifest jsonb; child private.test_delete_jobs%rowtype; e jsonb; t text; n integer; jobs jsonb; checkpoint timestamptz;
begin
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_observation' for update nowait;
  manifest:=private.test_delete_bundle_validate(j.id);
  -- A sweep starts at the parent's durable destructive start or last done.
  -- Child done evidence after that point survives request timeouts. A new
  -- completed-parent inspection starts a fresh sweep, including prior photo jobs.
  select max((event->>'at')::timestamptz) into checkpoint from jsonb_array_elements(j.cleanup_evidence) event
    where event->>'destructive_started'='true' or event->>'result'='done';
  select coalesce(jsonb_agg(c.id order by (c.state='done'), (c.cleanup_evidence->-1->>'at')::timestamptz nulls first,c.media_id),'[]') into jobs
    from private.test_delete_jobs c
    where (c.parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id))
      and (c.state<>'done' or c.cleanup_evidence->-1->>'result' is distinct from 'done'
        or checkpoint is null or (c.cleanup_evidence->-1->>'at')::timestamptz<=checkpoint
        or (c.cleanup_evidence->-1->>'at')::timestamptz<clock_timestamp()-interval '2 minutes'
        or exists(select 1 from storage.objects o where o.bucket_id='v2-media'
          and o.name in(c.identity_manifest->'original'->>'path',c.identity_manifest->'thumbnail'->>'path')));
  if p_action='read' then return jsonb_build_object('state',j.state,'jobs',jobs); end if;
  if p_action='begin_delete' then
    -- One fixed bundle, one scope lock/COMMIT decision before any child DELETE.
    -- Shutdown before this point refuses; afterwards only these children recover.
    perform set_config('synchronous_commit','on',true);
    for child in select * from private.test_delete_jobs where id=j.id or parent_job_id=j.id order by id for update nowait loop
      if not exists(select 1 from jsonb_array_elements(child.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
        update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=child.id;
      end if;
    end loop;
  elsif p_action='finalize' then
    if exists(select 1 from private.test_delete_jobs c join storage.objects o on o.bucket_id='v2-media'
      and o.name in(c.identity_manifest->'original'->>'path',c.identity_manifest->'thumbnail'->>'path')
      where c.parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id)) then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if exists(select 1 from private.test_delete_jobs c where (parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id)) and
      (state<>'done' or cleanup_evidence->-1->>'result' is distinct from 'done'
        or checkpoint is null or (cleanup_evidence->-1->>'at')::timestamptz<=checkpoint
        or (cleanup_evidence->-1->>'at')::timestamptz<clock_timestamp()-interval '2 minutes')) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if j.state='active' then
      perform set_config('synchronous_commit','on',true);
      if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
        update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=j.id;
      end if;
      update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id() where id=j.id;
      insert into private.test_delete_tombstones values(j.auth_subject,'observation',j.observation_id);
      if manifest->>'client_sync_id' is not null then insert into private.test_delete_tombstones values(j.auth_subject,'client_sync',(manifest->>'client_sync_id')::uuid); end if;
      foreach t in array array['place_change_events','observation_time_change_events'] loop
        for e in select value from jsonb_array_elements(manifest->'dependent_rows') where value->>'table'=t loop
          execute format('delete from public.%I where id=$1',t) using (e->>'id')::uuid;
          get diagnostics n=row_count;
          if n<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
        end loop;
      end loop;
      delete from public.observations where id=j.observation_id;
      get diagnostics n=row_count;
      if n<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null where id=j.id;
    end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('result','done','at',clock_timestamp())) where id=j.id;
  else raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('state','done','checkedAt',clock_timestamp());
end $$;

create function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; j private.test_delete_jobs%rowtype;
  manifest jsonb; target jsonb; parent_id uuid; eligible boolean; items jsonb:='[]'; jobs jsonb:='[]';
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb; next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='list' then
    stream:=coalesce(p_preview->>'stream','both');
    cursor_at:=(p_preview->'cursor'->>'at')::timestamptz;
    cursor_id:=(p_preview->'cursor'->>'id')::uuid;
    if stream not in ('both','observations','jobs') or (cursor_at is null)<>(cursor_id is null) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if stream in ('both','observations') then
      for o in select x.* from public.observations x join private.test_delete_scopes s on s.survey_id=x.survey_id
        where s.auth_subject=p_subject and s.participant_id=participant and s.stage='T0'
          and x.creator_participant_id=participant and x.observer_id=p_subject and x.observation_visibility='private'
          and x.created_at>=s.created_from and x.created_at<s.created_until
          and private.test_delete_ui_scope(p_subject,participant,s.id,x.survey_id)
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        begin
          manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,o.id);
          eligible:=true;
        exception when no_data_found or insufficient_privilege or lock_not_available then eligible:=false; end;
        items:=items||jsonb_build_array(jsonb_build_object('observationId',o.id,'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),
          'observedAt',o.observed_at,'eligible',eligible));
        last_item:=jsonb_build_object('at',o.created_at,'id',o.id);
      end loop;
    end if;
    if stream in ('both','jobs') then
      -- Recovery uses current permanent identity, even from another device or
      -- after scope shutdown. No Observation body is retained in this index.
      for j in select * from private.test_delete_jobs x where target_kind in ('t0_observation','observation_no_media')
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
        and (target_kind='t0_observation' or (identity_manifest->'request_binding'=p_binding
          and identity_manifest->>'request_auth_session'=p_session::text
          and private.test_delete_ui_scope(p_subject,participant,scope_id,(identity_manifest->>'survey_id')::uuid)))
        and (cursor_at is null or (created_at,request_id)<(cursor_at,cursor_id))
        order by created_at desc,request_id desc limit 21 loop
        if jsonb_array_length(jobs)=20 then next_job:=last_job; exit; end if;
        jobs:=jobs||jsonb_build_array(jsonb_build_object('observationId',j.observation_id,'requestId',j.request_id,'status','needs_check'));
        last_job:=jsonb_build_object('at',j.created_at,'id',j.request_id);
      end loop;
    end if;
    return jsonb_build_object('items',items,'jobs',jobs,'nextCursor',next_item,'nextJobsCursor',next_job);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is not null and j.target_kind='observation_no_media' then
    -- Keep #164 history available after enabling the new screen, with exactly
    -- its original identity/scope reader and no new legacy mutation capability.
    if p_action<>'inspect' or j.auth_subject<>p_subject or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return private.test_delete_ui(p_subject,p_expires,p_binding,p_session,'inspect',p_observation,p_request);
  end if;
  if j.id is not null then
    if j.target_kind<>'t0_observation' or j.auth_subject<>p_subject or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if p_action not in ('inspect','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('job_id',j.id,'state',j.state);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action not in ('preview','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,p_observation);
  if p_action='request' then
    if p_request is null or p_preview is distinct from manifest then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,identity_manifest)
      values(p_request,p_subject,(manifest->>'scope_id')::uuid,p_observation,'t0_observation',
        manifest||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session)) returning id into parent_id;
    for target in select value from jsonb_array_elements(manifest->'media') loop
      insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,parent_job_id,identity_manifest)
        values(gen_random_uuid(),p_subject,(manifest->>'scope_id')::uuid,p_observation,'t0_photo',(target->>'media_id')::uuid,parent_id,
          target||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session));
    end loop;
    perform set_config('synchronous_commit','on',true);
    return jsonb_build_object('job_id',parent_id);
  end if;
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object('observationId',o.id,
    'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at,'notes',o.notes,
    'attachments',jsonb_build_object(
      'photos',(select count(*) from jsonb_array_elements(manifest->'media') m where m->'original'->>'mime' like 'image/%'),
      'videos',(select count(*) from jsonb_array_elements(manifest->'media') m where m->'original'->>'mime' like 'video/%'),
      'bytes',(select coalesce(sum((m->'original'->>'size')::bigint),0) from jsonb_array_elements(manifest->'media') m),
      'derivatives',jsonb_array_length(manifest->'media'),
      'history',jsonb_array_length(manifest->'dependent_rows'),
      'delivery',(select count(*) from jsonb_array_elements(manifest->'media') m,jsonb_array_elements(m->'dependent_rows') r
        where r->>'table' in ('private.media_delivery_preparations','private.media_original_release_events')))));
end $$;

-- Use the existing session lease implementation for both fixed job kinds.
-- Bundle children are internal to the admitted parent. The old photo panel must
-- not discover/start them while the parent is still awaiting destructive start.
create or replace function private.test_delete_photo_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid,p_media uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; j private.test_delete_jobs%rowtype; manifest jsonb; o public.observations%rowtype; jobs jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='history' then
    select coalesce(jsonb_agg(x order by at desc),'[]') into jobs from (
      select jsonb_build_object('mediaId',media_id,'requestId',request_id) x,created_at at
      from private.test_delete_jobs where target_kind='t0_photo' and parent_job_id is null and observation_id=p_observation
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
      order by created_at desc limit 100) q;
    return jsonb_build_object('jobs',jobs);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is not null then
    if j.target_kind<>'t0_photo' or j.parent_job_id is not null or j.auth_subject<>p_subject or j.media_id<>p_media or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if p_action not in ('inspect','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('job_id',j.id,'state',j.state);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action not in ('preview','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  manifest:=private.test_delete_photo_target(p_subject,p_expires,p_binding,p_session,p_media);
  if manifest->>'observation_id' is distinct from p_observation::text then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if p_action='request' then
    if p_request is null or p_preview is distinct from manifest then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,identity_manifest)
      values(p_request,p_subject,(manifest->>'scope_id')::uuid,p_observation,'t0_photo',p_media,
        manifest||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session)) returning * into j;
    perform set_config('synchronous_commit','on',true);
    return jsonb_build_object('job_id',j.id,'state',j.state);
  end if;
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'));
end $$;

create or replace function private.test_delete_photo_lock(p_job uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs where id=p_job and target_kind in ('t0_photo','t0_observation')) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return pg_try_advisory_lock(hashtextextended(p_job::text,61117));
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname like 'test_delete_bundle_%' loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role,test_delete_server',f.signature);
  end loop;
end $$;
grant execute on function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb),
  private.test_delete_bundle_internal(uuid,text) to test_delete_server;
commit;
