-- Accepted v0.6 T0: exact photo fence; no scopes, LOGINs or flags enabled.
begin;

alter table private.test_delete_jobs drop constraint test_delete_jobs_observation_id_key;
alter table private.test_delete_jobs drop constraint test_delete_jobs_target_kind_check;
alter table private.test_delete_jobs add column media_id uuid;
alter table private.test_delete_jobs add constraint test_delete_jobs_target_kind_check
  check ((target_kind='observation_no_media' and media_id is null) or (target_kind='t0_photo' and media_id is not null));
create unique index test_delete_observation_target on private.test_delete_jobs(observation_id) where target_kind='observation_no_media';
create unique index test_delete_photo_target on private.test_delete_jobs(media_id) where target_kind='t0_photo';

create or replace function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where target_kind='observation_no_media' and observation_id=old.id;
    if j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
      or j.executor_xid is distinct from pg_current_xact_id()
      or j.identity_manifest->>'observation_sha256' is distinct from
        encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or j.identity_manifest->'scope' is distinct from (select to_jsonb(s) from private.test_delete_scopes s where s.id=j.scope_id)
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
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where target_kind='observation_no_media' and observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where target_kind='observation_no_media' and (observation_id=new.id
      or identity_manifest->>'client_sync_id'=new.client_sync_id::text))
    or exists(select 1 from private.test_delete_tombstones
      where (id_kind='observation' and target_id=new.id)
      or (id_kind='client_sync' and target_id=new.client_sync_id)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  return new;
end $$;

-- Photo jobs never fence the whole Observation. Every writer takes the parent
-- lock, then checks the current target/operation/key snapshot at READ COMMITTED.
create function private.test_delete_assert_photo_unfenced(p_media uuid,p_reservation uuid default null,
  p_operation uuid default null,p_bucket text default null,p_path text default null) returns void
language plpgsql volatile security definer set search_path='' as $$
declare parent uuid;
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501'; end if;
  select observation_id into parent from public.media_assets where id=p_media;
  if parent is null then select observation_id into parent from private.media_upload_reservations where id=p_reservation; end if;
  perform private.test_delete_assert_unfenced(parent);
  if exists(select 1 from private.test_delete_jobs j where j.target_kind='t0_photo' and
      (j.media_id=p_media or j.identity_manifest->>'reservation_id'=p_reservation::text
       or j.identity_manifest->>'operation_id'=p_operation::text
       or (p_bucket='v2-media' and p_path in (j.identity_manifest->'original'->>'path',j.identity_manifest->'thumbnail'->>'path'))))
    or exists(select 1 from private.test_delete_tombstones t where
      (t.id_kind='media' and t.target_id=p_media) or (t.id_kind='reservation' and t.target_id=p_reservation)
      or (t.id_kind='operation' and t.target_id=p_operation)) then
    raise exception 'test_delete_photo_fenced' using errcode='42501'; end if;
end $$;

create or replace function private.test_delete_upload_unfenced(p_observation uuid,p_reservation uuid,p_operation uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_unfenced(p_observation);
  perform private.test_delete_assert_photo_unfenced(null,p_reservation,p_operation);
  return true;
exception when others then return false;
end $$;

-- The old reference guard remains responsible for parent fences. Add the exact
-- photo check for both endpoints, reservation replays and non-FK M4 recipes.
alter function private.test_delete_reference_guard() rename to test_delete_reference_guard_parent;
create function private.test_delete_photo_reference_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare d jsonb; m uuid; r uuid;
begin
  for d in select x from unnest(array[case when tg_op='UPDATE' then to_jsonb(old) end,to_jsonb(new)]) x where x is not null loop
    for m in select x from unnest(array[(d->>'media_asset_id')::uuid,(d->>'source_media_asset_id')::uuid,
      case when tg_table_name='media_assets' then (d->>'id')::uuid end]) x where x is not null loop
      perform private.test_delete_assert_photo_unfenced(m,null,(d->>'client_sync_id')::uuid,
        d->>'storage_bucket',d->>'storage_path');
    end loop;
    if d->>'protected_media_object_id' is not null then
      select media_asset_id into m from private.protected_media_objects where id=(d->>'protected_media_object_id')::uuid;
      perform private.test_delete_assert_photo_unfenced(m,null,null,d->>'storage_bucket',d->>'storage_path');
    end if;
    r:=case when tg_table_name='media_upload_reservations' then (d->>'id')::uuid else (d->>'reservation_id')::uuid end;
    perform private.test_delete_assert_photo_unfenced(null,r,(d->>'operation_id')::uuid,d->>'storage_bucket',d->>'storage_path');
  end loop;
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array array['public.media_assets','public.media_derivatives','public.media_metadata_extractions',
    'private.media_upload_reservations','private.media_upload_receipts','private.media_upload_resume_permits',
    'private.media_creator_attributions','private.protected_media_objects','private.protected_media_object_keys',
    'private.media_delivery_preparations','private.media_original_release_events'] loop
    execute format('create trigger test_delete_photo_fence before insert or update on %s for each row execute function private.test_delete_photo_reference_guard()',t);
  end loop;
end $$;

-- M4 and thumbnail source/final registration share this exact media boundary.
create or replace function private.lock_media_delivery_state(p_subject uuid,p_anonymous boolean,p_media uuid,p_class text,p_version smallint,p_verified_auth_expires_at timestamptz)
returns table(participant_id uuid,binding_id uuid,binding_epoch bigint,observation_id uuid,survey_id uuid,
  protected_object_id uuid,protected_key_id uuid,membership_generation bigint,checked_at timestamptz,storage_bucket text,storage_path text)
language plpgsql volatile security invoker set search_path='' as $$
declare r record;
begin
  for r in select * from private.lock_media_delivery_state_before_test_delete(p_subject,p_anonymous,p_media,p_class,p_version,p_verified_auth_expires_at) loop
    perform private.test_delete_assert_photo_unfenced(p_media);
    perform private.test_delete_assert_unfenced(r.observation_id);
    return query select r.participant_id,r.binding_id,r.binding_epoch,r.observation_id,r.survey_id,
      r.protected_object_id,r.protected_key_id,r.membership_generation,r.checked_at,r.storage_bucket,r.storage_path;
  end loop;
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
  if exists(select 1 from private.test_delete_jobs where target_kind='observation_no_media' and observation_id=p_observation)
    or exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=p_observation) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
end $$;


alter function private.test_delete_reconcile(uuid,boolean) rename to test_delete_reconcile_no_media;
create function private.test_delete_reconcile(p_job uuid,p_finalize boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs where id=p_job and target_kind='observation_no_media') then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return private.test_delete_reconcile_no_media(p_job,p_finalize);
end $$;
revoke all on function private.test_delete_reconcile_no_media(uuid,boolean) from public,anon,authenticated,service_role,test_delete_server;
revoke all on function private.test_delete_reconcile(uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function private.test_delete_reconcile(uuid,boolean) to test_delete_server;

create or replace function private.test_delete_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_action text,p_observation uuid default null,p_request uuid default null,
  p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
  j private.test_delete_jobs%rowtype; manifest jsonb; items jsonb='[]'; jobs jsonb='[]'; eligible boolean;
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb;
  next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='inspect' then
    select * into j from private.test_delete_jobs where target_kind='observation_no_media' and request_id=p_request and observation_id=p_observation;
    if not found or j.auth_subject<>p_subject
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text
      or j.identity_manifest->>'observation_id' is distinct from p_observation::text
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or j.identity_manifest->'scope'->>'auth_subject' is distinct from p_subject::text
      or j.identity_manifest->'scope'->>'participant_id' is distinct from participant::text
      or not private.test_delete_ui_scope(p_subject,participant,j.scope_id,(j.identity_manifest->>'survey_id')::uuid) then
      return jsonb_build_object('status','needs_check');
    end if;
    if j.state='done' and not exists(select 1 from public.observations where id=j.observation_id)
      and exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=j.observation_id and auth_subject=p_subject)
      and (j.identity_manifest->>'client_sync_id' is null or exists(select 1 from private.test_delete_tombstones
        where id_kind='client_sync' and target_id=(j.identity_manifest->>'client_sync_id')::uuid and auth_subject=p_subject)) then
      return jsonb_build_object('status','done');
    end if;
    begin
      manifest:=private.test_delete_manifest(j.scope_id,j.observation_id)||jsonb_build_object('scope_id',j.scope_id);
      if j.state<>'active' or (manifest-'scope') is distinct from (j.identity_manifest-'scope'-'request_binding'-'request_auth_session'-'request_auth_expires') then
        return jsonb_build_object('status','needs_check');
      end if;
    exception when no_data_found or insufficient_privilege or lock_not_available then
      return jsonb_build_object('status','needs_check');
    end;
    return jsonb_build_object('status','processing');
  elsif p_action='list' then
    stream:=coalesce(p_preview->>'stream','both');
    if stream not in ('both','observations','jobs') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    cursor_at:=(p_preview->'cursor'->>'at')::timestamptz;
    cursor_id:=(p_preview->'cursor'->>'id')::uuid;
    if (cursor_at is null)<>(cursor_id is null) then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if stream in ('both','observations') then
      for o in select x.* from public.observations x join private.test_delete_scopes sc
        on sc.auth_subject=p_subject and sc.participant_id=participant and sc.survey_id=x.survey_id
        where x.creator_participant_id=participant and x.observer_id=p_subject and x.observation_visibility='private'
          and x.created_at>=sc.created_from and x.created_at<sc.created_until
          and private.test_delete_ui_scope(p_subject,participant,sc.id,x.survey_id)
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        begin
          select * into strict s from private.test_delete_scopes where auth_subject=p_subject
            and participant_id=participant and survey_id=o.survey_id;
          manifest:=private.test_delete_manifest(s.id,o.id);
          eligible:=not exists(select 1 from private.test_delete_jobs where target_kind='observation_no_media' and observation_id=o.id);
        exception when no_data_found or insufficient_privilege or lock_not_available then eligible:=false;
        end;
        items:=items||jsonb_build_array(jsonb_build_object('observationId',o.id,
          'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at,'eligible',eligible));
        last_item:=jsonb_build_object('at',o.created_at,'id',o.id);
      end loop;
    end if;
    if stream in ('both','jobs') then
      -- A separate bounded continuation keeps older UNKNOWN jobs reachable even
      -- after their Observation is deleted and local receipts are lost.
      for j in select x.* from private.test_delete_jobs x where x.target_kind='observation_no_media' and x.auth_subject=p_subject
        and x.identity_manifest->'request_binding'=p_binding
        and x.identity_manifest->>'request_auth_session'=p_session::text
        and x.identity_manifest->>'creator_participant_id'=participant::text
        and private.test_delete_ui_scope(p_subject,participant,x.scope_id,(x.identity_manifest->>'survey_id')::uuid)
        and (cursor_at is null or (x.created_at,x.request_id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.request_id desc limit 21 loop
        if jsonb_array_length(jobs)=20 then next_job:=last_job; exit; end if;
        jobs:=jobs||jsonb_build_array(jsonb_build_object('observationId',j.observation_id,'requestId',j.request_id,
          'status',private.test_delete_ui(p_subject,p_expires,p_binding,p_session,'inspect',j.observation_id,j.request_id)->>'status'));
        last_job:=jsonb_build_object('at',j.created_at,'id',j.request_id);
      end loop;
    end if;
    return jsonb_build_object('items',items,'jobs',jobs,'nextCursor',next_item,'nextJobsCursor',next_job);
  elsif p_action not in ('preview','request') or p_action is null then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into strict o from public.observations where id=p_observation;
  select * into strict s from private.test_delete_scopes where auth_subject=p_subject
    and participant_id=participant and survey_id=o.survey_id;
  if o.creator_participant_id is distinct from participant or o.observer_id is distinct from p_subject
    or not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  if p_action='request' then
    select * into j from private.test_delete_jobs where target_kind='observation_no_media' and request_id=p_request;
    if found and (j.auth_subject<>p_subject or j.observation_id<>o.id or j.scope_id<>s.id
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    return private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,s.id,o.id,p_request,p_preview,false);
  end if;
  manifest:=private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,s.id,o.id,null,null,true);
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object('observationId',o.id,
    'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at));
end $$;

-- A closed, table-specific dependent set. Full rows exist only transiently in
-- this function; the durable manifest contains PKs and digests, never a photo or
-- an Observation body. Unexpected FK dependents (including future tables) deny.
create function private.test_delete_photo_rows(p_media uuid,p_reservation uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare rows jsonb; result jsonb:='[]'; e jsonb; child jsonb; k record; predicate text; pk jsonb;
begin
  select coalesce(jsonb_agg(x),'[]') into rows from (
    select jsonb_build_object('table','public.media_assets','row',to_jsonb(t)) x from public.media_assets t where id=p_media
    union all select jsonb_build_object('table','public.media_derivatives','row',to_jsonb(t)) from public.media_derivatives t where media_asset_id=p_media
    union all select jsonb_build_object('table','public.media_metadata_extractions','row',to_jsonb(t)) from public.media_metadata_extractions t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.media_creator_attributions','row',to_jsonb(t)) from private.media_creator_attributions t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.protected_media_objects','row',to_jsonb(t)) from private.protected_media_objects t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.protected_media_object_keys','row',to_jsonb(t)) from private.protected_media_object_keys t where protected_media_object_id in (select id from private.protected_media_objects where media_asset_id=p_media)
    union all select jsonb_build_object('table','private.media_upload_receipts','row',to_jsonb(t)) from private.media_upload_receipts t where media_asset_id=p_media and reservation_id=p_reservation
    union all select jsonb_build_object('table','private.media_upload_resume_permits','row',to_jsonb(t)) from private.media_upload_resume_permits t where reservation_id=p_reservation
    union all select jsonb_build_object('table','private.media_upload_reservations','row',to_jsonb(t)) from private.media_upload_reservations t where id=p_reservation
    union all select jsonb_build_object('table','private.media_delivery_preparations','row',to_jsonb(t)) from private.media_delivery_preparations t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.media_original_release_events','row',to_jsonb(t)) from private.media_original_release_events t where media_asset_id=p_media
  ) q;
  for e in select value from jsonb_array_elements(rows) loop
    for k in select c.conrelid::regclass relation,
      (select string_agg(format('to_jsonb(t)->%L=$1->%L',a.attname,b.attname),' and ' order by u.n)
        from unnest(c.conkey,c.confkey) with ordinality u(src,dst,n)
        join pg_attribute a on a.attrelid=c.conrelid and a.attnum=u.src
        join pg_attribute b on b.attrelid=c.confrelid and b.attnum=u.dst) condition
      from pg_constraint c where c.contype='f' and c.confrelid=(e->>'table')::regclass loop
      for child in execute format('select to_jsonb(t) from %s t where %s',k.relation,k.condition) using e->'row' loop
        if not exists(select 1 from jsonb_array_elements(rows) x
          where (x->>'table')::regclass=k.relation and x->'row'=child) then
          raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      end loop;
    end loop;
    select jsonb_object_agg(a.attname,e->'row'->a.attname) into pk
      from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=any(c.conkey)
      where c.contype='p' and c.conrelid=(e->>'table')::regclass;
    if pk is null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    result:=result||jsonb_build_array(jsonb_build_object('table',e->>'table','key',pk,
      'sha256',encode(extensions.digest(convert_to((e->'row')::text,'UTF8'),'sha256'),'hex')));
  end loop;
  return (select coalesce(jsonb_agg(x order by x->>'table',(x->'key')::text),'[]') from jsonb_array_elements(result) x);
end $$;

alter function private.test_delete_photo_target(uuid,timestamptz,jsonb,uuid,uuid) rename to test_delete_photo_target_preview;
create function private.test_delete_photo_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_media uuid) returns jsonb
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
  if exists(select 1 from private.test_delete_jobs where observation_id=o.id and target_kind='observation_no_media')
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

-- Keep the exact target resolver, but exclude sibling photo jobs from its old
-- parent-level preview condition. Admission above supplies the target lock.


create or replace function private.test_delete_photo_target_preview(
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
    or m.media_type is distinct from 'image'
    or m.media_role is distinct from 'original'
    or m.upload_status is distinct from 'uploaded'
    or m.storage_bucket is distinct from 'v2-media'
    or m.source_media_asset_id is not null
    or exists(select 1 from private.test_delete_jobs j where j.observation_id=o.id and j.target_kind='observation_no_media')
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
    ||'/derived/'||m.id::text||'/v1/thumbnail.webp';
  if exists(select 1 from public.media_derivatives d where d.media_asset_id=m.id
    and (d.kind<>'thumbnail' or d.profile_version<>1 or d.storage_path<>thumbnail_path))
    or exists(select 1 from public.media_derivatives d
      where d.storage_path=thumbnail_path and d.media_asset_id<>m.id)
    or exists(select 1 from public.media_assets a where a.id<>m.id
      and a.storage_bucket='v2-media' and a.storage_path in (m.storage_path,thumbnail_path))
    or exists(select 1 from private.protected_media_object_keys k
      join private.protected_media_objects a on a.id=k.protected_media_object_id
      where (a.media_asset_id=m.id and not (
        k.id=receipt.protected_key_id or
        (a.object_class='derivative' and a.derivative_kind='thumbnail' and a.profile_version=1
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


-- Immutable identity; only append-only Storage evidence may change after DB done.
create or replace function private.test_delete_job_guard() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op<>'UPDATE' or
    (to_jsonb(new)-array['cleanup_evidence','state','executor_backend','executor_xid'])
      is distinct from (to_jsonb(old)-array['cleanup_evidence','state','executor_backend','executor_xid'])
    or (old.state='done' and (old.target_kind<>'t0_photo' or new.state<>'done'
      or new.executor_backend is not null or new.executor_xid is not null))
    or jsonb_array_length(new.cleanup_evidence)<jsonb_array_length(old.cleanup_evidence)
    or exists(select 1 from jsonb_array_elements(old.cleanup_evidence) with ordinality e(value,n)
      where new.cleanup_evidence->(e.n::int-1) is distinct from e.value) then
    raise exception 'test_delete_immutable' using errcode='42501'; end if;
  return new;
end $$;

create function private.test_delete_photo_validate(p_job uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare j private.test_delete_jobs%rowtype; s private.test_delete_scopes%rowtype; o public.observations%rowtype;
  current_rows jsonb; current_permanent jsonb; sealed_permanent jsonb;
begin
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_photo';
  if j.state='done' then
    if exists(select 1 from public.media_assets where id=j.media_id)
      or exists(select 1 from private.media_upload_reservations where id=(j.identity_manifest->>'reservation_id')::uuid)
      or (select count(*) from private.test_delete_tombstones where auth_subject=j.auth_subject and
        ((id_kind='media' and target_id=j.media_id)
         or (id_kind='reservation' and target_id=(j.identity_manifest->>'reservation_id')::uuid)
         or (id_kind='operation' and target_id=(j.identity_manifest->>'operation_id')::uuid)))<>3 then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  else
    select * into strict o from public.observations where id=j.observation_id for update nowait;
    perform 1 from public.surveys where id=o.survey_id for update nowait;
    select * into strict s from private.test_delete_scopes where id=j.scope_id for share nowait;
    -- Scope shutdown closes admission, but cannot strand an already destructive
    -- fixed job. Explicit adoption/seal/other references still fail closed.
    if o.observer_id is distinct from j.auth_subject or o.creator_participant_id is distinct from s.participant_id
      or o.observation_visibility<>'private' or o.survey_id<>s.survey_id
      or not s.scientific_nonadoption_confirmed or not s.external_use_review_complete
      or (not s.enabled and not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) e where e->>'destructive_started'='true'))
      or (to_jsonb(s)-'enabled') is distinct from ((j.identity_manifest->'scope')-'enabled')
      or exists(select 1 from private.media_storage_seals where survey_id=o.survey_id)
      or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
      or exists(select 1 from private.media_cutover_target_registrations where survey_id=o.survey_id)
      or exists(select 1 from private.cutover_readiness_artifacts where survey_id=o.survey_id) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    -- Only temporary M4 preparations may disappear through ordinary discard.
    -- Lock residual target rows and sealed keys (including a row moved to a
    -- different media) for this short transaction; never across Storage calls.
    perform p.request_id from private.media_delivery_preparations p
      where p.media_asset_id=j.media_id or exists(
        select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
        where e->>'table'='private.media_delivery_preparations' and to_jsonb(p) @> (e->'key'))
      order by p.request_id for share of p nowait;
    current_rows:=private.test_delete_photo_rows(j.media_id,(j.identity_manifest->>'reservation_id')::uuid);
    select coalesce(jsonb_agg(e order by e->>'table',(e->'key')::text),'[]') into current_permanent
      from jsonb_array_elements(current_rows) e where e->>'table'<>'private.media_delivery_preparations';
    select coalesce(jsonb_agg(e order by e->>'table',(e->'key')::text),'[]') into sealed_permanent
      from jsonb_array_elements(j.identity_manifest->'dependent_rows') e where e->>'table'<>'private.media_delivery_preparations';
    if current_permanent is distinct from sealed_permanent
      or exists(select 1 from jsonb_array_elements(current_rows) e
        where e->>'table'='private.media_delivery_preparations' and not exists(
          select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') sealed where sealed=e))
      or exists(select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
        join private.media_delivery_preparations p on to_jsonb(p) @> (e->'key')
        where e->>'table'='private.media_delivery_preparations'
          and encode(extensions.digest(convert_to(to_jsonb(p)::text,'UTF8'),'sha256'),'hex') is distinct from e->>'sha256') then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  end if;
  -- Cross-key collisions are checked even after target DB rows were removed.
  if exists(select 1 from public.media_assets m where m.id<>j.media_id and m.storage_bucket='v2-media'
      and m.storage_path in(j.identity_manifest->'original'->>'path',j.identity_manifest->'thumbnail'->>'path'))
    or exists(select 1 from public.media_derivatives d where d.media_asset_id<>j.media_id
      and d.storage_path in(j.identity_manifest->'original'->>'path',j.identity_manifest->'thumbnail'->>'path'))
    or exists(select 1 from private.protected_media_object_keys k join private.protected_media_objects m
      on m.id=k.protected_media_object_id where m.media_asset_id<>j.media_id and k.storage_bucket='v2-media'
      and k.storage_path in(j.identity_manifest->'original'->>'path',j.identity_manifest->'thumbnail'->>'path')) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return j.identity_manifest;
end $$;

-- Only exact sealed rows in the executor's own transaction may be deleted.
create function private.test_delete_photo_row_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
  if tg_op<>'DELETE' then raise exception 'preservation_fact_is_immutable' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs j, jsonb_array_elements(j.identity_manifest->'dependent_rows') e
    where j.target_kind='t0_photo' and j.state='active' and j.executor_backend=pg_backend_pid()
      and j.executor_xid=pg_current_xact_id() and e->>'table'=tg_table_schema||'.'||tg_table_name
      and e->>'sha256'=encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')
      and to_jsonb(old) @> (e->'key')
      and exists(select 1 from private.test_delete_tombstones where id_kind='media' and target_id=j.media_id)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return old;
end $$;
-- Replace only these table bindings, never the shared reject function.
do $$ declare t text; trigger_name text; begin
  foreach t in array array['private.media_creator_attributions','private.protected_media_objects',
    'private.protected_media_object_keys','private.media_upload_receipts','private.media_upload_resume_permits',
    'private.media_original_release_events'] loop
    trigger_name:=case when t in ('private.media_creator_attributions','private.protected_media_objects','private.protected_media_object_keys')
      then 'preservation_immutable' when t='private.media_upload_receipts' then 'media_upload_receipts_immutable'
      when t='private.media_upload_resume_permits' then 'media_upload_resume_permits_immutable'
      else 'media_original_release_events_append_only' end;
    execute format('drop trigger %I on %s',trigger_name,t);
    execute format('create trigger %I before update or delete on %s for each row execute function private.test_delete_photo_row_guard()',trigger_name,t);
  end loop;
end $$;
-- Reservation INSERT and public v1 guards are preserved through their original functions.
drop trigger media_upload_reservations_insert_guard on private.media_upload_reservations;
create trigger media_upload_reservations_insert_guard before insert on private.media_upload_reservations
  for each row execute function private.guard_media_upload_reservation_u1();
create trigger media_upload_reservations_photo_delete before delete on private.media_upload_reservations
  for each row execute function private.test_delete_photo_row_guard();
create trigger media_assets_photo_delete before delete on public.media_assets
  for each row execute function private.test_delete_photo_row_guard();
create trigger media_derivatives_photo_delete before delete on public.media_derivatives
  for each row execute function private.test_delete_photo_row_guard();
create trigger media_metadata_extractions_photo_delete before delete on public.media_metadata_extractions
  for each row execute function private.test_delete_photo_row_guard();

create function private.test_delete_photo_internal(p_job uuid,p_action text,p_evidence jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype; manifest jsonb; e jsonb; t text; n integer; meta jsonb;
begin
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_photo' for update nowait;
  manifest:=private.test_delete_photo_validate(j.id);
  select coalesce(jsonb_agg(jsonb_build_object('path',s.name,'id',s.id,'metadata',s.metadata,'user_metadata',s.user_metadata) order by s.name),'[]') into meta
    from storage.objects s where s.bucket_id='v2-media' and s.name in(manifest->'original'->>'path',manifest->'thumbnail'->>'path');
  if p_action='read' then
    return jsonb_build_object('job_id',j.id,'state',j.state,'manifest',manifest,'evidence',j.cleanup_evidence,'metadata',meta);
  elsif p_action='begin_delete' then
    -- validate holds the scope SHARE lock through this COMMIT. A scope UPDATE
    -- therefore orders before or after this explicit destructive-start decision.
    -- The caller must receive COMMIT acknowledgement before the first API DELETE.
    if p_evidence is not null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    perform set_config('synchronous_commit','on',true);
    if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
      update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(
        jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=j.id;
    end if;
  elsif p_action='evidence' then
    if p_evidence is null or jsonb_typeof(p_evidence)<>'object' or pg_column_size(p_evidence)>16384
      or p_evidence ?| array['storage_started','destructive_started'] then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(p_evidence||jsonb_build_object('at',clock_timestamp())) where id=j.id;
  elsif p_action='finalize' then
    -- A fresh authorized API absence record and independent metadata absence are
    -- both necessary. A crash between API and this transaction is not completion.
    if meta<>'[]'::jsonb or j.cleanup_evidence->-1->>'storage' is distinct from 'absent'
      or (j.cleanup_evidence->-1->>'at')::timestamptz<clock_timestamp()-interval '2 minutes' then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if j.state='active' then
      -- With no Storage objects, the DB DELETE is the first irreversible action.
      -- Its start record and deletion commit atomically under the same scope lock.
      perform set_config('synchronous_commit','on',true);
      if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
        update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(
          jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=j.id;
      end if;
      update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id() where id=j.id;
      insert into private.test_delete_tombstones values(j.auth_subject,'media',j.media_id),
        (j.auth_subject,'operation',(manifest->>'operation_id')::uuid),
        (j.auth_subject,'reservation',(manifest->>'reservation_id')::uuid);
      foreach t in array array['private.media_delivery_preparations','private.media_original_release_events',
        'private.media_upload_receipts','private.media_upload_resume_permits','private.protected_media_object_keys',
        'private.protected_media_objects','private.media_creator_attributions','public.media_metadata_extractions',
        'public.media_derivatives','public.media_assets','private.media_upload_reservations'] loop
        for e in select value from jsonb_array_elements(manifest->'dependent_rows') where value->>'table'=t loop
          execute format('delete from %s r where to_jsonb(r) @> $1 and encode(extensions.digest(convert_to(to_jsonb(r)::text,''UTF8''),''sha256''),''hex'')=$2',t)
            using e->'key',e->>'sha256';
          get diagnostics n=row_count;
          if n<>1 and not(t='private.media_delivery_preparations' and n=0 and not exists(
              select 1 from private.media_delivery_preparations p where to_jsonb(p) @> (e->'key'))) then
            raise exception 'test_delete_unavailable' using errcode='42501'; end if;
        end loop;
      end loop;
      update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null where id=j.id;
    end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('result','done','at',clock_timestamp())) where id=j.id;
  else raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('job_id',j.id);
end $$;

create function private.test_delete_photo_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid,p_media uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; j private.test_delete_jobs%rowtype; manifest jsonb; o public.observations%rowtype; jobs jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='history' then
    select coalesce(jsonb_agg(x order by at desc),'[]') into jobs from (
      select jsonb_build_object('mediaId',media_id,'requestId',request_id) x,created_at at
      from private.test_delete_jobs where target_kind='t0_photo' and observation_id=p_observation
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
      order by created_at desc limit 100) q;
    return jsonb_build_object('jobs',jobs);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is not null then
    if j.target_kind<>'t0_photo' or j.auth_subject<>p_subject or j.media_id<>p_media or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if p_action not in ('inspect','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    -- Current permanent identity is required; recovery survives a new live
    -- session/device of the same Account. No other target can be added.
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

-- Terminal replay response is authenticated and limited to the original exact
-- operation/reservation. DB fences remain authoritative when a replay races it.
create function private.native_media_photo_terminal(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_operation uuid,p_reservation uuid default null) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid;
begin
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  return exists(select 1 from private.test_delete_jobs j where j.target_kind='t0_photo' and j.auth_subject=p_subject
    and j.identity_manifest->>'creator_participant_id'=participant::text and j.identity_manifest->>'operation_id'=p_operation::text
    and (p_reservation is null or j.identity_manifest->>'reservation_id'=p_reservation::text));
end $$;

-- R3 exact-reference wrappers close replay inspection/finalization/resume even
-- for callers that bypass the application adapter.
alter function private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid) rename to inspect_native_media_upload_before_photo_delete;
create function private.inspect_native_media_upload(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_photo_unfenced(null,p_reservation,p_operation);
  return private.inspect_native_media_upload_before_photo_delete(p_subject,p_expires,p_binding,p_reservation,p_operation);
end $$;
-- finish_native_media_upload calls inspect_native_media_upload before changing
-- its gate/receipt; reserve goes through the reservation INSERT target trigger.

-- All helpers are closed; only explicit server operations have EXECUTE.
do $$ declare f record; begin
  for f in select oid::regprocedure signature from pg_proc where pronamespace='private'::regnamespace
    and (proname like 'test_delete_photo_%' or proname in ('test_delete_assert_photo_unfenced','native_media_photo_terminal')) loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role,test_delete_server,media_upload_server,media_delivery_server',f.signature);
  end loop;
end $$;
revoke all on function private.inspect_native_media_upload_before_photo_delete(uuid,timestamptz,jsonb,uuid,uuid),
  private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid) from public,anon,authenticated,service_role,media_upload_server;
grant execute on function private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid),
  private.native_media_photo_terminal(uuid,timestamptz,jsonb,uuid,uuid,uuid) to media_upload_server;
grant execute on function private.test_delete_photo_target(uuid,timestamptz,jsonb,uuid,uuid),
  private.test_delete_photo_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,uuid,jsonb),
  private.test_delete_photo_internal(uuid,text,jsonb) to test_delete_server;

-- All bound/resume paths share pre_resume; fence before even returning a receipt.
alter function private.inspect_native_media_upload_pre_resume(uuid,timestamptz,jsonb,uuid,uuid) rename to inspect_native_media_upload_before_photo_fence;
create function private.inspect_native_media_upload_pre_resume(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_photo_unfenced(null,p_reservation,p_operation);
  return private.inspect_native_media_upload_before_photo_fence(p_subject,p_expires,p_binding,p_reservation,p_operation);
end $$;
revoke all on function private.inspect_native_media_upload_pre_resume(uuid,timestamptz,jsonb,uuid,uuid),
  private.inspect_native_media_upload_before_photo_fence(uuid,timestamptz,jsonb,uuid,uuid) from public,anon,authenticated,service_role,media_upload_server;

alter function private.reserve_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text) rename to reserve_native_media_upload_before_photo_fence;
create function private.reserve_native_media_upload(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_observation uuid,p_operation uuid,p_size bigint,p_mime text,p_sha256 text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_photo_unfenced(null,null,p_operation);
  return private.reserve_native_media_upload_before_photo_fence(p_subject,p_expires,p_binding,p_observation,p_operation,p_size,p_mime,p_sha256);
end $$;
revoke all on function private.reserve_native_media_upload_before_photo_fence(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text),
  private.reserve_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text) from public,anon,authenticated,service_role,media_upload_server;
grant execute on function private.reserve_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text) to media_upload_server;

create function private.test_delete_photo_parent_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
  if (new.survey_id,new.observer_id,new.creator_participant_id,new.observation_visibility)
    is distinct from (old.survey_id,old.observer_id,old.creator_participant_id,old.observation_visibility)
    and exists(select 1 from private.test_delete_jobs where observation_id=old.id and target_kind='t0_photo' and state='active') then
    raise exception 'test_delete_photo_fenced' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function private.test_delete_photo_parent_guard() from public,anon,authenticated,service_role,test_delete_server;
create trigger observations_001_photo_scope before update on public.observations for each row execute function private.test_delete_photo_parent_guard();

create or replace function private.can_read_media_creator_self_v2(p_media_asset_id uuid)
returns boolean language plpgsql stable security invoker set search_path = '' as $$
declare v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return exists (
    select 1 from public.media_assets ma
    join public.observations o on o.id = ma.observation_id
    join public.surveys s on s.id = o.survey_id
    join private.media_creator_attributions a on a.media_asset_id = ma.id
    where ma.id = p_media_asset_id and ma.archived_at is null
      and not exists(select 1 from private.test_delete_jobs j where j.target_kind='t0_photo' and j.media_id=ma.id)
      and o.archived_at is null and s.authz_version = 2
      and private.has_session_membership(s.id, true)
      and a.participant_id = v_identity.participant_id
  );
exception when others then return false;
end;
$$;


create or replace function private.test_delete_history_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op<>'DELETE' then raise exception 'history_is_append_only' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id and target_kind='observation_no_media';
  if tg_table_schema<>'public' or tg_table_name not in ('place_change_events','observation_time_change_events')
    or j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
    or j.executor_xid is distinct from pg_current_xact_id()
    or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
    or j.identity_manifest->'scope' is distinct from (select to_jsonb(s) from private.test_delete_scopes s where s.id=j.scope_id)
    or not exists(select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
      where e->>'table'=tg_table_name and e->>'id'=old.id::text
      and e->>'sha256'=encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return old;
end $$;

-- A server session lease serializes Storage work for this job across processes.
-- It grants no row access or target expansion and releases on connection loss.
create function private.test_delete_photo_lock(p_job uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs where id=p_job and target_kind='t0_photo') then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return pg_try_advisory_lock(hashtextextended(p_job::text,61117));
end $$;
revoke all on function private.test_delete_photo_lock(uuid) from public,anon,authenticated,service_role;
grant execute on function private.test_delete_photo_lock(uuid) to test_delete_server;
commit;
