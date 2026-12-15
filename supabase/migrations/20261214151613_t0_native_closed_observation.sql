begin;

-- Version 2 starts with an atomic empty closure. Its job is never visible
-- active outside the finalizing transaction, and never enters a v1 executor.
alter table private.test_delete_jobs drop constraint test_delete_jobs_target_kind_check;
alter table private.test_delete_jobs add constraint test_delete_jobs_target_kind_check check (
  (target_kind in ('observation_no_media','t0_observation') and media_id is null)
  or (target_kind='t0_photo' and media_id is not null)
  or (target_kind='t0_observation_v2' and media_id is null and parent_job_id is null
    and coalesce(identity_manifest->'version'='2'::jsonb
      and identity_manifest->>'kind'=target_kind
      and identity_manifest->>'request_id'=request_id::text, false))
);
drop index private.test_delete_observation_target;
create unique index test_delete_observation_target on private.test_delete_jobs(observation_id)
  where target_kind in ('observation_no_media','t0_observation','t0_observation_v2');

-- Leave supported legacy attachment bundles with their existing resolver.
-- The new validator independently checks the entire empty closure.
create function private.test_delete_closed_empty_candidate(p_observation uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  select exists (
    select 1 from public.observations o join public.surveys s on s.id=o.survey_id
    where o.id=p_observation and (o.archived_at is not null or s.ended_at is not null)
      and not exists(select 1 from public.media_assets where observation_id=o.id)
      and not exists(select 1 from private.media_upload_reservations where observation_id=o.id)
      and not exists(select 1 from private.owner_preview_sources where observation_id=o.id)
      and not exists(select 1 from private.original_retirements where observation_id=o.id)
  );
$$;

-- A current contributor can make this limited disposal even when ordinary
-- writes to the observation or Survey are closed.
create function private.test_delete_closed_membership(p_survey uuid,p_subject uuid,p_actor uuid)
returns bigint language plpgsql volatile security invoker set search_path='' as $$
declare current_generation bigint;
begin
  select m.generation into strict current_generation from public.session_memberships m
  join public.surveys s on s.id=m.survey_id
  where m.survey_id=p_survey and m.participant_id=p_actor and m.role='contributor'
    and m.status='active' and m.valid_from<=clock_timestamp()
    and (m.valid_until is null or m.valid_until>clock_timestamp())
    and s.authz_version=2 and s.creator_participant_id=p_actor and s.owner_id=p_subject
    and s.observer_id=p_subject and s.archived_at is null
    and not exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp())
  for share of m,s nowait;
  return current_generation;
end $$;

create function private.test_delete_closed_observation_target(
  p_subject uuid,p_actor uuid,p_observation uuid,p_request uuid,p_allow_owner boolean
) returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare
  o public.observations%rowtype;
  survey public.surveys%rowtype;
  op private.official_survey_create_operations%rowtype;
  scope private.test_delete_scopes%rowtype;
  registration private.test_delete_owner_accounts%rowtype;
  current_generation bigint;
begin
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict survey from public.surveys where id=o.survey_id for update nowait;
  current_generation:=private.test_delete_closed_membership(survey.id,p_subject,p_actor);
  select * into strict op from private.official_survey_create_operations
    where survey_id=survey.id and creator_participant_id=p_actor
      and site_id=survey.site_id and program_id=survey.program_id and created_at<=o.created_at
    for share nowait;
  perform 1 from public.sites where id=survey.site_id and archived_at is null for share nowait;
  if not found then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  perform 1 from public.programs where id=survey.program_id and archived_at is null for share nowait;
  if not found then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if p_request is null or (o.archived_at is null and survey.ended_at is null)
    or o.owner_id<>p_subject or o.observer_id<>p_subject
    or o.creator_participant_id is distinct from p_actor or o.observation_visibility<>'private'
    or exists(select 1 from private.media_storage_seals where survey_id=survey.id)
    or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=survey.id)
    or exists(select 1 from private.media_cutover_target_registrations where survey_id=survey.id)
    or exists(select 1 from private.cutover_readiness_artifacts where survey_id=survey.id)
    or exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    or exists(select 1 from private.original_retirements where observation_id=o.id)
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id)
    or exists(select 1 from private.test_delete_tombstones where
      (id_kind='observation' and target_id=o.id) or (id_kind='client_sync' and target_id=o.client_sync_id))
    then raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  -- The Survey lock also protects the absence of a legacy scope.
  select * into scope from private.test_delete_scopes
    where auth_subject=p_subject and participant_id=p_actor and survey_id=survey.id
      and scope_mode='legacy_survey' for share nowait;
  if found then
    if scope.stage<>'T0' or not private.test_delete_ui_scope(p_subject,p_actor,scope.id,survey.id)
      or o.created_at<scope.created_from or o.created_at>=scope.created_until then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
  else
    if p_allow_owner is distinct from true
      or exists(select 1 from private.test_delete_scopes where survey_id=survey.id
        and (scope_mode='legacy_survey' or review_observation_id=o.id)) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    select * into strict registration from private.test_delete_owner_accounts
      where auth_subject=p_subject and participant_id=p_actor and enabled and mode='owner_observation'
      for share nowait;
    scope.id:=p_request;
    scope.auth_subject:=p_subject;
    scope.participant_id:=p_actor;
    scope.survey_id:=survey.id;
    scope.stage:='T0';
    scope.created_from:=o.created_at;
    scope.created_until:=o.created_at+interval '1 microsecond';
    scope.lineage:='official_operation';
    scope.scientific_nonadoption_confirmed:=true;
    scope.external_use_review_complete:=true;
    scope.enabled:=true;
    scope.scope_mode:='owner_observation';
    scope.review_observation_id:=o.id;
    scope.account_revision:=registration.revision;
    scope.confirmation_version:=1;
    scope.confirmation_actor:=p_subject;
  end if;
  -- An empty media array disallows all media, reservations, delivery,
  -- protected references and prior jobs, including unknown incoming FKs.
  return jsonb_build_object('kind','t0_observation_v2','version',2,
    'request_id',p_request,'scope_id',scope.id,'scope',private.test_delete_scope_snapshot(scope),
    'observation_id',o.id,'survey_id',survey.id,'creator_participant_id',p_actor,
    'client_sync_id',o.client_sync_id,'official_operation',op.operation_id,
    'membership_generation',current_generation,'archived_at',o.archived_at,'ended_at',survey.ended_at,
    'observation_sha256',encode(extensions.digest(convert_to(to_jsonb(o)::text,'UTF8'),'sha256'),'hex'),
    'dependent_rows',private.test_delete_bundle_rows(o.id,p_subject,'[]'::jsonb),
    'media','[]'::jsonb,'prior_jobs','[]'::jsonb);
end $$;

create function private.test_delete_closed_observation_finish(
  p_subject uuid,p_actor uuid,p_binding jsonb,p_session uuid,p_manifest jsonb,p_request uuid,p_confirmation jsonb
) returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare scope private.test_delete_scopes%rowtype; job_id uuid; entry jsonb; affected integer;
  target uuid:=(p_manifest->>'observation_id')::uuid; checked_at timestamptz;
begin
  if p_confirmation->'allowExtended' is distinct from 'true'::jsonb
    or p_confirmation->'confirmed' is distinct from 'true'::jsonb
    or p_confirmation->'confirmationVersion' is distinct from '1'::jsonb
    or p_confirmation->'manifest' is distinct from p_manifest
    or coalesce((p_confirmation->>'expiresMs')::bigint,0)<=extract(epoch from clock_timestamp())*1000
    then raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  perform set_config('synchronous_commit','on',true);
  if p_manifest->'scope'->>'scope_mode'='owner_observation' then
    scope:=jsonb_populate_record(null::private.test_delete_scopes,p_manifest->'scope');
    scope.reviewed_at:=clock_timestamp();
    scope.review_sha256:=encode(extensions.digest(convert_to(jsonb_build_object(
      'requestId',p_request,'subject',p_subject,'binding',p_binding,'session',p_session,
      'reviewedAt',scope.reviewed_at,'closure',p_manifest
    )::text,'UTF8'),'sha256'),'hex');
    insert into private.test_delete_scopes select (scope).*;
    p_manifest:=jsonb_set(p_manifest,'{scope}',private.test_delete_scope_snapshot(scope));
  end if;
  insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,
    identity_manifest,executor_backend,executor_xid)
  values(p_request,p_subject,(p_manifest->>'scope_id')::uuid,target,'t0_observation_v2',
    p_manifest||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session),
    pg_backend_pid(),pg_current_xact_id()) returning id into job_id;
  insert into private.test_delete_tombstones values(p_subject,'observation',target);
  if p_manifest->>'client_sync_id' is not null then
    insert into private.test_delete_tombstones values(p_subject,'client_sync',(p_manifest->>'client_sync_id')::uuid);
  end if;
  for entry in select value from jsonb_array_elements(p_manifest->'dependent_rows') loop
    case entry->>'table'
      when 'place_change_events' then delete from public.place_change_events where id=(entry->>'id')::uuid;
      when 'observation_time_change_events' then delete from public.observation_time_change_events where id=(entry->>'id')::uuid;
      else raise exception 'test_delete_unavailable' using errcode='42501';
    end case;
    get diagnostics affected=row_count;
    if affected<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  end loop;
  delete from private.test_delete_candidates
    where observation_id=target and auth_subject=p_subject and participant_id=p_actor;
  delete from public.observations where id=target;
  get diagnostics affected=row_count;
  if affected<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  checked_at:=clock_timestamp();
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,
    cleanup_evidence=jsonb_build_array(jsonb_build_object(
      'result','done','at',checked_at,'storage','not_applicable_no_reservations_or_media'))
    where id=job_id;
  return job_id;
end $$;

create function private.test_delete_closed_observation_read(
  p_subject uuid,p_actor uuid,p_observation uuid,p_job private.test_delete_jobs
) returns jsonb language plpgsql volatile security invoker set search_path='' as $$
begin
  if p_job.target_kind<>'t0_observation_v2' or p_job.state<>'done'
    or p_job.auth_subject<>p_subject or p_job.observation_id<>p_observation
    or p_job.identity_manifest->>'creator_participant_id' is distinct from p_actor::text
    or p_job.cleanup_evidence->0->>'result' is distinct from 'done'
    or p_job.cleanup_evidence->0->>'at' is null
    or exists(select 1 from public.observations where id=p_observation)
    or not exists(select 1 from private.test_delete_tombstones
      where auth_subject=p_subject and id_kind='observation' and target_id=p_observation)
    or (p_job.identity_manifest->>'client_sync_id' is not null and not exists(
      select 1 from private.test_delete_tombstones where auth_subject=p_subject and id_kind='client_sync'
        and target_id=(p_job.identity_manifest->>'client_sync_id')::uuid))
    then raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  perform private.test_delete_closed_membership((p_job.identity_manifest->>'survey_id')::uuid,p_subject,p_actor);
  return jsonb_build_object('job_id',p_job.id,'requestId',p_job.request_id,'kind',p_job.target_kind,
    'state','done','checkedAt',clock_timestamp(),'lastConfirmedAt',p_job.cleanup_evidence->0->>'at');
end $$;

revoke all on function private.test_delete_closed_empty_candidate(uuid),
  private.test_delete_closed_membership(uuid,uuid,uuid),
  private.test_delete_closed_observation_target(uuid,uuid,uuid,uuid,boolean),
  private.test_delete_closed_observation_finish(uuid,uuid,jsonb,uuid,jsonb,uuid,jsonb),
  private.test_delete_closed_observation_read(uuid,uuid,uuid,private.test_delete_jobs)
  from public,anon,authenticated,service_role,test_delete_server;

create or replace function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2') and observation_id=old.id;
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
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2') and observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2') and (observation_id=new.id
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
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id and target_kind in ('observation_no_media','t0_observation','t0_observation_v2');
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
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2') and observation_id=p_observation)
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
    and job.target_kind in ('t0_observation','observation_no_media','t0_observation_v2') and job.state='active'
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

create or replace function private.test_delete_bundle_ui_fixed(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; j private.test_delete_jobs%rowtype;
  manifest jsonb; target jsonb; parent_id uuid; eligible boolean; items jsonb:='[]'; jobs jsonb:='[]';
  selected_scope private.test_delete_scopes%rowtype; allow_owner boolean;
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
          if extended and p_preview->'allowExtended'='true'::jsonb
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
        or (extended and target_kind='t0_observation_v2' and exists (
          select 1 from public.surveys s join public.session_memberships m on m.survey_id=s.id
          where s.id=(x.identity_manifest->>'survey_id')::uuid and s.authz_version=2
            and s.archived_at is null and s.owner_id=p_subject and s.observer_id=p_subject
            and s.creator_participant_id=participant and m.participant_id=participant
            and m.role='contributor' and m.status='active' and m.valid_from<=clock_timestamp()
            and (m.valid_until is null or m.valid_until>clock_timestamp())
            and not exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()))))
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
        and (target_kind in ('t0_observation','t0_observation_v2') or (identity_manifest->'request_binding'=p_binding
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
      and listed.auth_subject=p_subject and listed.target_kind in ('t0_observation','t0_observation_v2')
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
