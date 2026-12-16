begin;

alter table private.test_delete_scopes drop constraint test_delete_scopes_lineage_check;
alter table private.test_delete_scopes add constraint test_delete_scopes_lineage_check check (
  lineage in ('official_operation','reviewed_legacy_T0')
  or (lineage='selected_m6_m7' and scope_mode='migrated_owner_observation')
);
alter table private.test_delete_scopes drop constraint test_delete_scope_mode_shape;
alter table private.test_delete_scopes add constraint test_delete_scope_mode_shape check (
  (scope_mode='legacy_survey' and review_observation_id is null and account_revision is null
    and confirmation_version is null and confirmation_actor is null)
  or (review_observation_id is not null and account_revision is not null and account_revision>0
    and confirmation_actor is not null and confirmation_actor=auth_subject
    and stage='T0' and legacy_native_created_until is null
    and scientific_nonadoption_confirmed and external_use_review_complete
    and ((scope_mode='owner_observation' and lineage='official_operation'
          and confirmation_version is not distinct from 1)
      or (scope_mode='migrated_owner_observation' and lineage='selected_m6_m7'
          and confirmation_version is not distinct from 2)))
);
create unique index test_delete_migrated_owner_scope on private.test_delete_scopes(review_observation_id)
  where scope_mode='migrated_owner_observation';

-- An immutable review applies only to the exact, still-current old scope
-- and M7 operation. Operational expiry is separate from creation dates.
create table private.migrated_disposal_scope_reviews (
  scope_id uuid primary key references private.test_delete_scopes(id),
  cutover_operation uuid not null references private.legacy_survey_cutover_completions(operation_id),
  scope_sha256 text not null check (scope_sha256 ~ '^[0-9a-f]{64}$'),
  valid_until timestamptz not null check (isfinite(valid_until))
);
create table private.migrated_disposal_stops (
  observation_id uuid primary key,
  auth_subject uuid not null,
  stopped_at timestamptz not null default clock_timestamp()
);
alter table private.migrated_disposal_scope_reviews enable row level security;
alter table private.migrated_disposal_stops enable row level security;
revoke all on private.migrated_disposal_scope_reviews,private.migrated_disposal_stops
  from public,anon,authenticated,service_role,test_delete_server;

alter table private.test_delete_jobs drop constraint test_delete_jobs_target_kind_check;
alter table private.test_delete_jobs add constraint test_delete_jobs_target_kind_check check (
  (target_kind in ('observation_no_media','t0_observation') and media_id is null)
  or (target_kind='t0_photo' and media_id is not null)
  or (target_kind in ('t0_observation_v2','migrated_empty_observation') and media_id is null and parent_job_id is null
    and coalesce(identity_manifest->'version'=case when target_kind='t0_observation_v2'
        then '2'::jsonb else '3'::jsonb end
      and identity_manifest->>'kind'=target_kind
      and identity_manifest->>'request_id'=request_id::text, false))
);
drop index private.test_delete_observation_target;
create unique index test_delete_observation_target on private.test_delete_jobs(observation_id)
  where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation');

create function private.disposal_row_digest(p_row jsonb)
returns text language sql immutable set search_path='' as $$
  select encode(extensions.digest(convert_to(p_row::text,'UTF8'),'sha256'),'hex')
$$;

create function private.migrated_disposal_lineage(p_survey uuid,p_observation uuid,p_subject uuid,p_actor uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  proof record;
  original jsonb;
  original_survey jsonb;
  relation text;
begin
  select c.operation_id as cutover_id,c.readiness_id,r.revision as manifest_revision,
    r.manifest_digest_sha256,k.approval_revision,k.operation_id as seal_id,
    a.approval_audit_reference,a.scope_digest_sha256,s.operation_id as marker_id,
    k.source_snapshot,k.byte_evidence
  into strict proof
  from private.legacy_survey_cutover_completions c
  join private.cutover_readiness_artifacts r on (r.id,r.survey_id,r.intended_program_id,r.manifest_digest_sha256)
    =(c.readiness_id,c.survey_id,c.program_id,c.manifest_digest_sha256)
  join private.m6_selected_seal_receipts k on (k.readiness_id,k.survey_id)=(r.id,c.survey_id)
  join private.media_cutover_target_registrations a on (a.survey_id,a.revision,a.intended_program_id)
    =(k.survey_id,k.approval_revision,c.program_id)
  join private.media_storage_seals s on s.survey_id=k.survey_id
  join private.m6_selected_seal_receipts marker on (marker.survey_id,marker.operation_id)
    =(s.survey_id,s.operation_id)
  join private.media_cutover_target_registrations marker_approval
    on (marker_approval.survey_id,marker_approval.revision,marker_approval.approval_audit_reference)
      =(marker.survey_id,marker.approval_revision,s.audit_reference)
  join public.surveys live on live.id=c.survey_id and live.site_id=a.site_id and live.program_id=c.program_id
  where c.survey_id=p_survey and c.from_authz_version=1 and c.to_authz_version=2
    and c.recorded_creator_participant_id=p_actor and c.cutover_at>=k.sealed_at
    and live.authz_version=2 and marker.sealed_at<=k.sealed_at
    and exists(select 1 from public.participants where id=p_actor and legacy_profile_id=p_subject);

  foreach relation in array array['surveys','observations','media_assets','media_derivatives',
    'media_metadata_extractions','media_creator_attributions','protected_media_objects',
    'protected_media_object_keys','observation_survey_change_events','place_change_events',
    'observation_time_change_events','v1_archive_state_events'] loop
    if jsonb_typeof(proof.source_snapshot->relation) is distinct from 'array' then
      raise exception 'disposal_unavailable' using errcode='42501';
    end if;
  end loop;
  select value into strict original from jsonb_array_elements(proof.source_snapshot->'observations')
    where value->>'id'=p_observation::text;
  select value into strict original_survey from jsonb_array_elements(proof.source_snapshot->'surveys')
    where value->>'id'=p_survey::text;
  if original->>'survey_id' is distinct from p_survey::text
    or original->>'owner_id' is distinct from p_subject::text
    or original->>'observer_id' is distinct from p_subject::text
    or original->>'creator_participant_id' is distinct from p_actor::text
    or original->>'observation_visibility' is distinct from 'private'
    or original_survey->>'owner_id' is distinct from p_subject::text
    or original_survey->>'observer_id' is distinct from p_subject::text
    or original_survey->>'creator_participant_id' is distinct from p_actor::text
    or proof.byte_evidence->>'execution_mode' is distinct from 'storage'
    or jsonb_typeof(proof.byte_evidence->'results') is distinct from 'array'
    or exists(select 1 from jsonb_array_elements(proof.source_snapshot->'media_assets') m
      where m->>'observation_id' is null or m->>'observation_id'=p_observation::text)
    or exists(select 1 from jsonb_array_elements(proof.byte_evidence->'results') b
      where b->>'observation_id'=p_observation::text or not exists(
        select 1 from jsonb_array_elements(proof.source_snapshot->'media_assets') m
          where m->>'id'=b->>'media_id'))
    or exists(select 1 from jsonb_array_elements(proof.source_snapshot->'observation_survey_change_events') e
      where e->>'observation_id'=p_observation::text)
    or exists(select 1 from private.m6_selected_seal_receipts other
      where other.survey_id<>p_survey and other.source_snapshot->'observations'
        @> jsonb_build_array(jsonb_build_object('id',p_observation)))
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;

  return jsonb_build_object('cutover_id',proof.cutover_id,'readiness_id',proof.readiness_id,
    'manifest_revision',proof.manifest_revision::text,'manifest_sha256',proof.manifest_digest_sha256,
    'approval_revision',proof.approval_revision::text,'approval_reference',proof.approval_audit_reference,
    'approval_sha256',proof.scope_digest_sha256,'seal_id',proof.seal_id,'marker_id',proof.marker_id,
    'observation_snapshot_sha256',private.disposal_row_digest(original),
    'original_client_sync_id',original->'client_sync_id');
exception when no_data_found or too_many_rows then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;

create table private.migrated_disposal_tombstones (
  observation_id uuid primary key,
  job_id uuid not null unique references private.test_delete_jobs(id),
  client_sync_id uuid,
  cutover_id uuid not null references private.legacy_survey_cutover_completions(operation_id),
  closure_sha256 text not null check (closure_sha256 ~ '^[0-9a-f]{64}$')
);
create table private.migrated_disposal_delete_gate (
  backend integer not null,
  xid xid8 not null,
  job_id uuid not null references private.test_delete_jobs(id),
  survey_id uuid not null,
  relation regclass not null check (relation in (
    'public.observations'::regclass,'public.place_change_events'::regclass,
    'public.observation_time_change_events'::regclass
  )),
  row_id uuid not null,
  sha256 text not null,
  consumed boolean not null default false,
  primary key(backend,xid,relation,row_id)
);
alter table private.migrated_disposal_tombstones enable row level security;
alter table private.migrated_disposal_delete_gate enable row level security;
revoke all on private.migrated_disposal_tombstones,private.migrated_disposal_delete_gate
  from public,anon,authenticated,service_role,test_delete_server;
create trigger migrated_disposal_tombstones_immutable before update or delete or truncate
  on private.migrated_disposal_tombstones for each statement execute function private.reject_preservation_mutation();
create trigger migrated_disposal_stops_immutable before update or delete or truncate
  on private.migrated_disposal_stops for each statement execute function private.reject_preservation_mutation();

create function private.migrated_disposal_consume(p_relation regclass,p_row jsonb,p_survey uuid)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
begin
  if not exists(select 1 from private.migrated_disposal_delete_gate
    where backend=pg_backend_pid() and xid=pg_current_xact_id_if_assigned()
      and relation=p_relation and row_id=(p_row->>'id')::uuid and not consumed) then
    return false;
  end if;
  perform private.test_delete_assert_caller();
  update private.migrated_disposal_delete_gate g set consumed=true
  from private.test_delete_jobs j,private.migrated_disposal_tombstones t,
    private.legacy_survey_cutover_completions c,private.m6_selected_seal_receipts r
  where g.backend=pg_backend_pid() and g.xid=pg_current_xact_id()
    and g.relation=p_relation and g.row_id=(p_row->>'id')::uuid and not g.consumed
    and g.survey_id=p_survey and g.sha256=private.disposal_row_digest(p_row)
    and j.id=g.job_id and j.target_kind='migrated_empty_observation' and j.state='active'
    and j.executor_backend=g.backend and j.executor_xid=g.xid
    and j.observation_id=coalesce((p_row->>'observation_id')::uuid,(p_row->>'id')::uuid)
    and j.identity_manifest->>'survey_id'=g.survey_id::text
    and t.job_id=j.id and t.observation_id=j.observation_id
    and t.cutover_id=c.operation_id and t.closure_sha256=private.disposal_row_digest(j.identity_manifest)
    and c.survey_id=g.survey_id and c.readiness_id=r.readiness_id and r.survey_id=c.survey_id
    and c.operation_id::text=j.identity_manifest->'migration'->>'cutover_id'
    and r.operation_id::text=j.identity_manifest->'migration'->>'seal_id';
  return found;
end $$;

create function private.migrated_disposal_finish(p_subject uuid,p_manifest jsonb)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare
  scope private.test_delete_scopes%rowtype;
  job uuid;
  entry jsonb;
  affected integer;
  target uuid:=(p_manifest->>'observation_id')::uuid;
  survey uuid:=(p_manifest->>'survey_id')::uuid;
  request_id uuid:=(p_manifest->>'request_id')::uuid;
  actor uuid:=(p_manifest->>'creator_participant_id')::uuid;
  client_id uuid:=(p_manifest->>'client_sync_id')::uuid;
  checked_at timestamptz;
  transaction_id xid8:=pg_current_xact_id();
begin
  perform set_config('synchronous_commit','on',true);
  if p_manifest->'scope'->>'scope_mode'='migrated_owner_observation' then
    scope:=jsonb_populate_record(null::private.test_delete_scopes,p_manifest->'scope');
    scope.reviewed_at:=clock_timestamp();
    scope.review_sha256:=private.disposal_row_digest(jsonb_build_object(
      'target',target,'request',request_id,'actor',p_subject,'confirmation_version',2,
      'at',scope.reviewed_at,'closure',private.disposal_row_digest(p_manifest)));
    insert into private.test_delete_scopes select (scope).*;
    p_manifest:=jsonb_set(p_manifest,'{scope}',private.test_delete_scope_snapshot(scope));
  end if;
  insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,
    identity_manifest,executor_backend,executor_xid)
    values(request_id,p_subject,(p_manifest->>'scope_id')::uuid,target,'migrated_empty_observation',
      p_manifest,pg_backend_pid(),transaction_id)
    returning id into job;
  insert into private.migrated_disposal_tombstones values(target,job,client_id,
    (p_manifest->'migration'->>'cutover_id')::uuid,private.disposal_row_digest(p_manifest));
  insert into private.test_delete_tombstones values(p_subject,'observation',target);
  if client_id is not null then
    insert into private.test_delete_tombstones values(p_subject,'client_sync',client_id);
  end if;

  insert into private.migrated_disposal_delete_gate(backend,xid,job_id,survey_id,relation,row_id,sha256)
  select pg_backend_pid(),transaction_id,job,survey,'public.observations'::regclass,target,
    p_manifest->>'observation_sha256'
  union all
  select pg_backend_pid(),transaction_id,job,survey,('public.'||(e->>'table'))::regclass,
    (e->>'id')::uuid,e->>'sha256' from jsonb_array_elements(p_manifest->'dependent_rows') e;
  for entry in select value from jsonb_array_elements(p_manifest->'dependent_rows') loop
    case entry->>'table'
      when 'place_change_events' then delete from public.place_change_events
        where id=(entry->>'id')::uuid and observation_id=target and survey_id is null;
      when 'observation_time_change_events' then delete from public.observation_time_change_events
        where id=(entry->>'id')::uuid and observation_id=target;
      else raise exception 'disposal_unavailable' using errcode='42501';
    end case;
    get diagnostics affected=row_count;
    if affected<>1 then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  end loop;
  delete from private.test_delete_candidates
    where observation_id=target and auth_subject=p_subject and participant_id=actor;
  delete from public.observations where id=target and survey_id=survey;
  get diagnostics affected=row_count;
  if affected<>1 or exists(select 1 from public.observations where id=target)
    or exists(select 1 from private.migrated_disposal_delete_gate where job_id=job and not consumed)
    or not exists(select 1 from private.test_delete_parent_provenance where job_id=job
      and parent_kind='survey' and parent_id=survey and evidence_id=target)
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  delete from private.migrated_disposal_delete_gate where job_id=job and consumed;
  get diagnostics affected=row_count;
  if affected<>1+jsonb_array_length(p_manifest->'dependent_rows')
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  checked_at:=clock_timestamp();
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,
    cleanup_evidence=jsonb_build_array(jsonb_build_object(
      'result','done','at',checked_at,'storage_calls',0,'kind','migrated_empty_observation'))
    where id=job;
  return job;
end $$;

-- The disposable row list is recreated independently at confirm. Relation
-- names other than these two same-owner history types cannot enter the gate.
create function private.migrated_disposal_target(
  p_subject uuid,p_actor uuid,p_observation uuid,p_request uuid,p_generation bigint
) returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  o public.observations%rowtype;
  s public.surveys%rowtype;
  account private.test_delete_owner_accounts%rowtype;
  scope private.test_delete_scopes%rowtype;
  review private.migrated_disposal_scope_reviews%rowtype;
  generation bigint;
  lineage jsonb;
begin
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict s from public.surveys where id=o.survey_id for update nowait;
  generation:=private.test_delete_closed_membership(s.id,p_subject,p_actor);
  select * into strict account from private.test_delete_owner_accounts
    where auth_subject=p_subject and participant_id=p_actor and enabled and mode='owner_observation'
    for share nowait;
  if p_request is null or o.owner_id is distinct from p_subject or o.observer_id is distinct from p_subject
    or o.creator_participant_id is distinct from p_actor or o.observation_visibility<>'private'
    or exists(select 1 from private.migrated_disposal_stops where observation_id=o.id)
    or exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    or exists(select 1 from private.original_retirements where observation_id=o.id)
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id)
    or exists(select 1 from private.test_delete_tombstones
      where (id_kind='observation' and target_id=o.id) or (id_kind='client_sync' and target_id=o.client_sync_id))
    or exists(select 1 from public.session_memberships m where m.survey_id=s.id and m.participant_id<>p_actor)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  perform 1 from public.sites where id=s.site_id and archived_at is null for share nowait;
  if not found then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  perform 1 from public.programs where id=s.program_id and archived_at is null for share nowait;
  if not found then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  lineage:=private.migrated_disposal_lineage(s.id,o.id,p_subject,p_actor);
  if lineage->>'original_client_sync_id' is distinct from o.client_sync_id::text
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;

  select * into scope from private.test_delete_scopes
    where survey_id=s.id and scope_mode='legacy_survey' for share nowait;
  if found then
    select * into strict review from private.migrated_disposal_scope_reviews
      where scope_id=scope.id for share nowait;
    if exists(select 1 from private.test_delete_scopes where survey_id=s.id
        and scope_mode='legacy_survey' and id<>scope.id)
      or scope.auth_subject<>p_subject or scope.participant_id<>p_actor or scope.stage<>'T0'
      or not scope.enabled or not scope.scientific_nonadoption_confirmed or not scope.external_use_review_complete
      or o.created_at<scope.created_from or o.created_at>=scope.created_until
      or review.valid_until<=clock_timestamp()
      or review.cutover_operation::text is distinct from lineage->>'cutover_id'
      or review.scope_sha256<>private.disposal_row_digest(private.test_delete_scope_snapshot(scope))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  else
    if exists(select 1 from private.test_delete_scopes where review_observation_id=o.id)
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    scope.id:=p_request;
    scope.auth_subject:=p_subject;
    scope.participant_id:=p_actor;
    scope.survey_id:=s.id;
    scope.stage:='T0';
    scope.created_from:=o.created_at;
    scope.created_until:=o.created_at+interval '1 microsecond';
    scope.lineage:='selected_m6_m7';
    scope.scientific_nonadoption_confirmed:=true;
    scope.external_use_review_complete:=true;
    scope.enabled:=true;
    scope.scope_mode:='migrated_owner_observation';
    scope.review_observation_id:=o.id;
    scope.account_revision:=account.revision;
    scope.confirmation_version:=2;
    scope.confirmation_actor:=p_subject;
  end if;
  return jsonb_build_object('kind','migrated_empty_observation','version',3,
    'request_id',p_request,'scope_id',scope.id,'scope',private.test_delete_scope_snapshot(scope),
    'observation_id',o.id,'survey_id',s.id,'creator_participant_id',p_actor,'client_sync_id',o.client_sync_id,
    'observation_sha256',private.disposal_row_digest(to_jsonb(o)),
    'dependent_rows',private.test_delete_bundle_rows(o.id,p_subject,'[]'::jsonb),
    'migration',lineage,'membership_generation',generation::text,'account_revision',account.revision::text,
    'authority_generation',p_generation::text,'scope_review',to_jsonb(review),
    'confirmation_version',2,'media','[]'::jsonb,'prior_jobs','[]'::jsonb);
exception when no_data_found or too_many_rows then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;


create or replace function private.test_delete_scope_snapshot(s private.test_delete_scopes) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'id',s.id,'auth_subject',s.auth_subject,'participant_id',s.participant_id,'survey_id',s.survey_id,
    'stage',s.stage,'created_from',s.created_from,'created_until',s.created_until,'lineage',s.lineage,
    'review_sha256',s.review_sha256,'reviewed_at',s.reviewed_at,
    'scientific_nonadoption_confirmed',s.scientific_nonadoption_confirmed,
    'external_use_review_complete',s.external_use_review_complete,
    'legacy_native_created_until',s.legacy_native_created_until,'enabled',s.enabled
  ) || case when s.scope_mode in ('owner_observation','migrated_owner_observation') then jsonb_build_object(
    'scope_mode',s.scope_mode,'review_observation_id',s.review_observation_id,
    'account_revision',s.account_revision::text,'confirmation_version',s.confirmation_version,
    'confirmation_actor',s.confirmation_actor
  ) else '{}'::jsonb end;
$$;

create or replace function private.test_delete_lock_scope_writer() returns trigger
language plpgsql volatile security invoker set search_path='' as $$
begin
  if tg_op='DELETE' then raise exception 'test_delete_scope_history_required' using errcode='42501'; end if;
  if tg_op='UPDATE' and
    ((new.id,new.auth_subject,new.participant_id,new.survey_id,new.scope_mode,new.review_observation_id)
       is distinct from
     (old.id,old.auth_subject,old.participant_id,old.survey_id,old.scope_mode,old.review_observation_id)
     or old.scope_mode in ('owner_observation','migrated_owner_observation')) then
    raise exception 'test_delete_scope_identity_immutable' using errcode='42501';
  end if;
  perform 1 from public.surveys where id=new.survey_id for update nowait;
  return new;
end $$;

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
      if tg_op='DELETE' and tg_table_schema='public'
        and tg_table_name in ('observations','place_change_events','observation_time_change_events')
        and not exists(select 1 from unnest(ids) related where related<>sid)
        and private.migrated_disposal_consume(tg_relid,row_data,sid) then
        continue;
      end if;
      raise exception 'selected_survey_is_sealed' using errcode='42501';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if; return new;
end $$;

create or replace function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=old.id;
    if j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
      or j.executor_xid is distinct from pg_current_xact_id()
      or j.identity_manifest->>'observation_sha256' is distinct from
        encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select private.test_delete_scope_snapshot(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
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
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and (observation_id=new.id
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
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id and target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation');
  if tg_table_schema<>'public' or tg_table_name not in ('place_change_events','observation_time_change_events')
    or j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
    or j.executor_xid is distinct from pg_current_xact_id()
    or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
    or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select private.test_delete_scope_snapshot(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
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
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=p_observation)
    or exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=p_observation) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
end $$;

create or replace function private.test_delete_save_parent_provenance() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  target_observation_id uuid;
  disposing_job uuid;
begin
  if tg_relid='public.observations'::regclass then
    target_observation_id:=old.id;
  else
    target_observation_id:=old.observation_id;
  end if;
  select job.id into disposing_job
  from private.test_delete_jobs job
  where job.observation_id=target_observation_id
    and job.target_kind in ('t0_observation','observation_no_media','t0_observation_v2','migrated_empty_observation') and job.state='active'
    and job.executor_backend=pg_backend_pid() and job.executor_xid=pg_current_xact_id_if_assigned();
  if disposing_job is null then return old; end if;

  if tg_relid='public.observations'::regclass then
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'observation', old.id
    from public.surveys survey
    left join public.locations location on location.id=old.location_id
    cross join lateral (values
      ('survey',survey.id),('program',survey.program_id),('site',survey.site_id),
      ('site',location.site_id),('location',survey.location_id),('location',old.location_id)
    ) parent(kind,id)
    where survey.id=old.survey_id and parent.id is not null;
  else
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'place_change', old.id
    from (values
      ('site',old.old_site_id),('site',old.new_site_id),
      ('location',old.old_location_id),('location',old.new_location_id)
    ) parent(kind,id)
    where parent.id is not null;
  end if;
  return old;
end $$;

create function private.migrated_disposal_status(
  p_subject uuid,p_actor uuid,p_observation uuid,p_survey uuid,p_request uuid
) returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  j private.test_delete_jobs%rowtype;
  proof jsonb;
begin
  perform private.test_delete_closed_membership(p_survey,p_subject,p_actor);
  proof:=private.migrated_disposal_lineage(p_survey,p_observation,p_subject,p_actor);
  select * into j from private.test_delete_jobs where observation_id=p_observation
    and target_kind='migrated_empty_observation' and auth_subject=p_subject
    and identity_manifest->>'creator_participant_id'=p_actor::text;
  if found and p_request is not null and p_request<>j.request_id then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  if j.state='active' then return jsonb_build_object('state','processing','requestId',j.request_id); end if;
  if j.id is null and exists(select 1 from public.observations o where o.id=p_observation and o.survey_id=p_survey
    and o.owner_id=p_subject and o.observer_id=p_subject and o.creator_participant_id=p_actor
    and o.observation_visibility='private'
    and o.client_sync_id::text is not distinct from proof->>'original_client_sync_id') then
    return jsonb_build_object('state','present');
  end if;
  if j.state='done' and j.identity_manifest->'migration'=proof
    and j.cleanup_evidence->0->>'result'='done' and j.cleanup_evidence->0->>'kind'=j.target_kind
    and j.cleanup_evidence->0->'storage_calls'='0'::jsonb
    and not exists(select 1 from public.observations where id=p_observation)
    and exists(select 1 from private.migrated_disposal_tombstones t
      where t.observation_id=p_observation and t.job_id=j.id and t.cutover_id::text=proof->>'cutover_id'
        and t.client_sync_id::text is not distinct from proof->>'original_client_sync_id'
        and t.closure_sha256=private.disposal_row_digest(j.identity_manifest))
    and exists(select 1 from private.test_delete_tombstones where id_kind='observation'
      and target_id=p_observation and auth_subject=p_subject)
    and (proof->>'original_client_sync_id' is null or exists(
      select 1 from private.test_delete_tombstones where id_kind='client_sync'
        and target_id::text=proof->>'original_client_sync_id' and auth_subject=p_subject))
  then
    return jsonb_build_object('state','disposed','requestId',j.request_id,'jobId',j.id,
      'lastConfirmedAt',j.cleanup_evidence->0->>'at','checkedAt',clock_timestamp());
  end if;
  return jsonb_build_object('state','unexplained_missing','requestId',j.request_id,'jobId',j.id,
    'lastConfirmedAt',j.cleanup_evidence->0->>'at');
end $$;

create function private.migrated_disposal_ui(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_action text,
  p_observation uuid,p_request uuid,p_config jsonb,p_gate boolean,p_input jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  actor uuid;
  j private.test_delete_jobs%rowtype;
  o public.observations%rowtype;
  generation bigint;
  manifest jsonb;
  result uuid;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='inventory_status' then
    return private.migrated_disposal_status(p_subject,actor,p_observation,
      (p_input->>'surveyId')::uuid,p_request);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if not found and p_action='inspect' then
    select * into j from private.test_delete_jobs where observation_id=p_observation
      and target_kind='migrated_empty_observation' and auth_subject=p_subject
      and identity_manifest->>'creator_participant_id'=actor::text;
  end if;
  if j.id is not null then
    if j.target_kind<>'migrated_empty_observation' or j.auth_subject<>p_subject
      or j.observation_id<>p_observation or j.identity_manifest->>'creator_participant_id'<>actor::text
      or p_action not in ('inspect','confirm') then
      raise exception 'disposal_unavailable' using errcode='42501';
    end if;
    return private.migrated_disposal_status(p_subject,actor,p_observation,
      (j.identity_manifest->>'survey_id')::uuid,j.request_id);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action='stop' then
    select * into strict o from public.observations where id=p_observation and owner_id=p_subject
      and observer_id=p_subject and creator_participant_id=actor and observation_visibility='private'
      for update nowait;
    perform 1 from public.surveys where id=o.survey_id for update nowait;
    perform private.test_delete_closed_membership(o.survey_id,p_subject,actor);
    perform private.migrated_disposal_lineage(o.survey_id,o.id,p_subject,actor);
    insert into private.migrated_disposal_stops(observation_id,auth_subject) values(o.id,p_subject)
      on conflict do nothing;
    return jsonb_build_object('state','stopped');
  end if;
  if p_action not in ('preview','confirm') then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  generation:=private.disposal_assert_admission('migrated_empty_observation',p_config,p_gate);
  manifest:=private.migrated_disposal_target(p_subject,actor,p_observation,p_request,generation);
  if p_action='confirm' then
    if p_input->'manifest' is distinct from manifest
      or p_input->'confirmed' is distinct from 'true'::jsonb
      or p_input->'confirmationVersion' is distinct from '2'::jsonb
      or coalesce((p_input->>'expiresMs')::bigint,0)<=extract(epoch from clock_timestamp())*1000
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    result:=private.migrated_disposal_finish(p_subject,manifest||jsonb_build_object(
      'confirmed_at',clock_timestamp(),'binding',p_binding,'auth_session_id',p_session));
    return jsonb_build_object('state','committed','jobId',result,'requestId',p_request);
  end if;
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object(
    'observationId',o.id,'name',coalesce(o.current_vernacular_name,''),'notes',o.notes,
    'observedAt',o.observed_at,'locationLabel',(select name from public.locations where id=o.location_id),
    'attachments',jsonb_build_object('photos',0,'videos',0,'bytes',0,'derivatives',0,
      'history',jsonb_array_length(manifest->'dependent_rows'),'delivery',0)));
exception when no_data_found or too_many_rows then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;

revoke all on function private.disposal_row_digest(jsonb),
  private.migrated_disposal_lineage(uuid,uuid,uuid,uuid),
  private.migrated_disposal_target(uuid,uuid,uuid,uuid,bigint),
  private.migrated_disposal_consume(regclass,jsonb,uuid),
  private.migrated_disposal_finish(uuid,jsonb),
  private.migrated_disposal_status(uuid,uuid,uuid,uuid,uuid),
  private.migrated_disposal_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb,boolean,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function
  private.migrated_disposal_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb,boolean,jsonb)
  to test_delete_server;

create or replace function private.test_delete_bundle_ui_fixed(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; j private.test_delete_jobs%rowtype;
  manifest jsonb; target jsonb; parent_id uuid; eligible boolean; items jsonb:='[]'; jobs jsonb:='[]';
  selected_scope private.test_delete_scopes%rowtype; allow_owner boolean;
  disposal_generation bigint;
  eligible_reason text; marked boolean; cursor_active boolean; extended boolean;
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb; next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  allow_owner:=coalesce((p_preview->>'allowOwner')::boolean,false);
  extended:=coalesce(p_preview->'protocolVersion'='2'::jsonb,false);
  if p_action='list' then
    stream:=coalesce(p_preview->>'stream','both');
    cursor_at:=(p_preview->'cursor'->>'at')::timestamptz;
    cursor_id:=(p_preview->'cursor'->>'id')::uuid;
    if stream not in ('both','observations','jobs') or (cursor_at is null)<>(cursor_id is null) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if stream in ('both','observations') then
      for o in select x.* from public.observations x join public.surveys v on v.id=x.survey_id
        where x.creator_participant_id=participant and x.observer_id=p_subject
          and x.observation_visibility='private'
          and (
            exists(select 1 from private.test_delete_candidates c
              where c.auth_subject=p_subject and c.participant_id=participant and c.observation_id=x.id
                and x.owner_id=p_subject and v.authz_version=2)
            or exists(select 1 from private.test_delete_scopes s
              where s.scope_mode='legacy_survey' and s.stage='T0' and s.survey_id=x.survey_id
                and x.created_at>=s.created_from and x.created_at<s.created_until
                and private.test_delete_ui_scope(p_subject,participant,s.id,x.survey_id))
          )
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        eligible_reason:=null;
        marked:=exists(select 1 from private.test_delete_candidates
          where auth_subject=p_subject and participant_id=participant and observation_id=o.id);
        begin
          if p_preview->'migratedProtocol'='1'::jsonb
            and exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id) then
            if not marked then raise exception 'disposal_unavailable' using errcode='42501'; end if;
            disposal_generation:=private.disposal_assert_admission('migrated_empty_observation',
              p_preview->'disposalConfig',p_preview->'allowOwner'='true'::jsonb);
            manifest:=private.migrated_disposal_target(p_subject,participant,o.id,o.id,disposal_generation);
          elsif extended and p_preview->'allowExtended'='true'::jsonb
            and private.test_delete_closed_empty_candidate(o.id) then
            manifest:=private.test_delete_closed_observation_target(p_subject,participant,o.id,o.id,allow_owner and marked);
          else
            manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,o.id,
              case when allow_owner and marked then o.id end);
          end if;
          eligible:=true;
        exception when no_data_found or insufficient_privilege or lock_not_available then
          eligible_reason:=case
            when exists(select 1 from private.test_delete_jobs where observation_id=o.id
              and target_kind in ('t0_observation','observation_no_media')) then 'existing_request'
            when exists(select 1 from private.owner_preview_sources where observation_id=o.id) then 'preview_only'
            when exists(select 1 from private.original_retirements where observation_id=o.id) then 'original_retirement'
            when exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
              or exists(select 1 from private.media_storage_seals where survey_id=o.survey_id) then 'migration_protected'
            else 'eligibility_unconfirmed' end;
        end;
        items:=items||jsonb_build_array(jsonb_build_object('observationId',o.id,'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),
          'observedAt',o.observed_at,'eligible',eligible,'marked',marked)
          ||case when eligible_reason is null then '{}'::jsonb else jsonb_build_object('holdReason',eligible_reason) end);
        last_item:=jsonb_build_object('at',o.created_at,'id',o.id);
      end loop;
    end if;
    if stream in ('both','jobs') then
      -- Recovery uses current permanent identity, even from another device or
      -- after scope shutdown. No Observation body is retained in this index.
      cursor_active:=(p_preview->'cursor'->>'active')::boolean;
      for j in select * from private.test_delete_jobs x where (target_kind in ('t0_observation','observation_no_media')
        or ((extended and target_kind='t0_observation_v2'
          or (p_preview->'migratedProtocol'='1'::jsonb and target_kind='migrated_empty_observation')) and exists (
          select 1 from public.surveys s join public.session_memberships m on m.survey_id=s.id
          where s.id=(x.identity_manifest->>'survey_id')::uuid and s.authz_version=2
            and s.archived_at is null and s.owner_id=p_subject and s.observer_id=p_subject
            and s.creator_participant_id=participant and m.participant_id=participant
            and m.role='contributor' and m.status='active' and m.valid_from<=clock_timestamp()
            and (m.valid_until is null or m.valid_until>clock_timestamp())
            and not exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()))))
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
        and (target_kind in ('t0_observation','t0_observation_v2','migrated_empty_observation') or (identity_manifest->'request_binding'=p_binding
          and identity_manifest->>'request_auth_session'=p_session::text
          and private.test_delete_ui_scope(p_subject,participant,scope_id,(identity_manifest->>'survey_id')::uuid)))
        and (cursor_at is null or ((state='active'),created_at,request_id)<(coalesce(cursor_active,true),cursor_at,cursor_id))
        order by (state='active') desc,created_at desc,request_id desc limit 21 loop
        if jsonb_array_length(jobs)=20 then next_job:=last_job; exit; end if;
        jobs:=jobs||jsonb_build_array(jsonb_build_object('observationId',j.observation_id,'requestId',j.request_id,
          'status',case when j.state='active' and not exists(select 1 from private.test_delete_jobs child
            where child.parent_job_id=j.id and child.cleanup_evidence->-1->>'result'='needs_check')
          then 'processing' else 'needs_check' end));
        last_job:=jsonb_build_object('at',j.created_at,'id',j.request_id,'active',j.state='active');
      end loop;
    end if;
    return jsonb_build_object('items',items,'jobs',jobs,'nextCursor',next_item,'nextJobsCursor',next_job);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if not found and p_action='inspect' then
    -- A different device has no receipt. Recover the existing parent, never
    -- replace it. An already used request ID above may not be repurposed.
    select * into j from private.test_delete_jobs where observation_id=p_observation and target_kind='t0_observation'
      and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text;
  end if;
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
    return jsonb_build_object('job_id',j.id,'requestId',j.request_id,'state',j.state);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action not in ('preview','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if p_request is null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,p_observation,
    case when allow_owner then p_request end);
  if p_action='request' then
    if manifest->'scope'->>'scope_mode'='owner_observation' then
      if p_preview->'manifest' is distinct from manifest or p_preview->'confirmed' is distinct from 'true'::jsonb
        or p_preview->'confirmationVersion' is distinct from '1'::jsonb
        or coalesce((p_preview->>'expiresMs')::bigint,0) <= extract(epoch from clock_timestamp())*1000 then
        raise exception 'test_delete_unavailable' using errcode='42501';
      end if;
      selected_scope:=jsonb_populate_record(null::private.test_delete_scopes,manifest->'scope');
      selected_scope.reviewed_at:=clock_timestamp();
      selected_scope.review_sha256:=encode(extensions.digest(convert_to(jsonb_build_object(
        'requestId',p_request,'subject',p_subject,'binding',p_binding,'session',p_session,
        'observationId',p_observation,'surveyId',selected_scope.survey_id,'version',selected_scope.confirmation_version,
        'revision',selected_scope.account_revision,'reviewedAt',selected_scope.reviewed_at,
        'closure',encode(extensions.digest(convert_to(manifest::text,'UTF8'),'sha256'),'hex')
      )::text,'UTF8'),'sha256'),'hex');
      insert into private.test_delete_scopes select (selected_scope).*;
      manifest:=jsonb_set(manifest,'{scope}',private.test_delete_scope_snapshot(selected_scope));
      manifest:=jsonb_set(manifest,'{media}',(select coalesce(jsonb_agg(
        jsonb_set(value,'{scope}',manifest->'scope') order by n),'[]'::jsonb)
        from jsonb_array_elements(manifest->'media') with ordinality m(value,n)));
    elsif p_preview is distinct from manifest then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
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

create or replace function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  result jsonb;
  history jsonb;
  participant uuid;
  job private.test_delete_jobs%rowtype;
  finished_id uuid;
  manifest jsonb;
  observation public.observations%rowtype;
begin
  if p_preview->'migratedProtocol'='1'::jsonb then
    if p_action in ('inspect','stop')
      or (p_action='preview' and exists(select 1 from public.observations o
        join private.legacy_survey_cutover_completions c on c.survey_id=o.survey_id
        where o.id=p_observation))
      or (p_action='request' and p_preview->'manifest'->>'kind'='migrated_empty_observation') then
      if p_action<>'inspect' or exists(select 1 from private.test_delete_jobs where
        target_kind='migrated_empty_observation' and (request_id=p_request or
        (observation_id=p_observation and auth_subject=p_subject))) then
        result:=private.migrated_disposal_ui(p_subject,p_expires,p_binding,p_session,
          case when p_action='request' then 'confirm' else p_action end,p_observation,p_request,
          p_preview->'disposalConfig',p_preview->'allowOwner'='true'::jsonb,p_preview);
        return result||jsonb_build_object('kind','migrated_empty_observation','job_id',result->'jobId');
      end if;
    end if;
  end if;
  if p_preview->'protocolVersion'='2'::jsonb and p_action='inspect' then
    perform private.test_delete_assert_caller();
    select * into job from private.test_delete_jobs where request_id=p_request;
    if not found then
      select * into job from private.test_delete_jobs where observation_id=p_observation
        and auth_subject=p_subject and target_kind='t0_observation_v2';
    end if;
    if job.target_kind='t0_observation_v2' then
      participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
      return private.test_delete_closed_observation_read(p_subject,participant,p_observation,job);
    end if;
  elsif p_preview->'protocolVersion'='2'::jsonb and
    ((p_action='request' and p_preview->'manifest'->>'kind'='t0_observation_v2')
    or (p_action='preview' and p_preview->'allowExtended'='true'::jsonb
      and private.test_delete_closed_empty_candidate(p_observation))) then
    perform private.test_delete_assert_caller();
    if p_preview->'allowExtended' is distinct from 'true'::jsonb then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
    manifest:=private.test_delete_closed_observation_target(
      p_subject,participant,p_observation,p_request,p_preview->'allowOwner'='true'::jsonb);
    if p_action='request' then
      finished_id:=private.test_delete_closed_observation_finish(
        p_subject,participant,p_binding,p_session,manifest,p_request,p_preview);
      select * into strict job from private.test_delete_jobs where id=finished_id;
      return private.test_delete_closed_observation_read(p_subject,participant,p_observation,job);
    end if;
    select * into strict observation from public.observations where id=p_observation;
    return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object(
      'observationId',observation.id,
      'name',coalesce(nullif(observation.current_vernacular_name,''),'名前未入力の観察'),
      'observedAt',observation.observed_at,'notes',observation.notes,
      'attachments',jsonb_build_object('photos',0,'videos',0,'bytes',0,'derivatives',0,
        'history',jsonb_array_length(manifest->'dependent_rows'),'delivery',0)));
  end if;
  result:=private.test_delete_bundle_ui_fixed(p_subject,p_expires,p_binding,p_session,
    p_action,p_observation,p_request,p_preview);
  -- The previously deployed app uses a strict response schema. It may still
  -- serve requests while Hosted applies this migration and Vercel rolls out.
  if p_preview->'showHistory' is distinct from 'true'::jsonb then return result; end if;
  if p_action='list' then
    select coalesce(jsonb_agg(entry.value ||
      case when proof.checked_at is not null
        then jsonb_build_object('lastConfirmedAt',proof.checked_at)
        else '{}'::jsonb end order by entry.position),'[]'::jsonb)
    into history
    from jsonb_array_elements(result->'jobs') with ordinality entry(value,position)
    left join private.test_delete_jobs listed
      on listed.request_id=(entry.value->>'requestId')::uuid
      and listed.observation_id=(entry.value->>'observationId')::uuid
      and listed.auth_subject=p_subject and listed.target_kind in ('t0_observation','t0_observation_v2','migrated_empty_observation')
      and listed.state='done'
    left join lateral (
      select event.value->>'at' as checked_at
      from jsonb_array_elements(listed.cleanup_evidence) with ordinality event(value,position)
      where event.value->>'result'='done'
      order by event.position desc limit 1
    ) proof on true;
    return jsonb_set(result,'{jobs}',history);
  elsif p_action='inspect' and result->>'state'='done' and result ? 'job_id' then
    select jsonb_build_object('lastConfirmedAt',event.value->>'at') into history
    from private.test_delete_jobs inspected
    cross join lateral jsonb_array_elements(inspected.cleanup_evidence) with ordinality event(value,position)
    where inspected.id=(result->>'job_id')::uuid and inspected.request_id=(result->>'requestId')::uuid
      and inspected.observation_id=p_observation and inspected.auth_subject=p_subject
      and inspected.target_kind='t0_observation' and inspected.state='done' and event.value->>'result'='done'
      and event.value->>'at' is not null
    order by event.position desc limit 1;
    return result || coalesce(history,'{}'::jsonb);
  end if;
  return result;
end $$;

commit;
