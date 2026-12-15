-- T0-UX-1. Existing table/role grants and exact-key Storage policies stay in use.
begin;

create table private.test_delete_owner_accounts (
  auth_subject uuid primary key,
  participant_id uuid not null unique references public.participants(id) on delete restrict,
  enabled boolean not null default false,
  revision bigint not null check (revision > 0),
  mode text not null default 'owner_observation' check (mode = 'owner_observation'),
  registered_by name not null,
  registered_at timestamptz not null,
  changed_by name not null,
  changed_at timestamptz not null
);

create table private.test_delete_candidates (
  auth_subject uuid not null,
  participant_id uuid not null,
  observation_id uuid not null,
  marked_at timestamptz not null default clock_timestamp(),
  primary key (auth_subject, participant_id, observation_id)
);
alter table private.test_delete_owner_accounts enable row level security;
alter table private.test_delete_candidates enable row level security;
revoke all on private.test_delete_owner_accounts, private.test_delete_candidates
  from public, anon, authenticated, service_role, test_delete_server;

-- Owner-only administrative entry point. No installation/user-facing caller
-- can enrol, advance a revision, or change the registered subject/participant.
create function private.test_delete_manage_owner_account(
  p_subject uuid, p_participant uuid, p_enabled boolean default false
) returns bigint language plpgsql volatile security invoker set search_path='' as $$
declare next_revision bigint;
begin
  if (p_enabled is distinct from false or not exists(select 1 from private.test_delete_owner_accounts
      where auth_subject=p_subject and participant_id=p_participant)) and not exists (
    select 1 from auth.users u
    join public.participant_auth_bindings b on b.auth_user_id=u.id and b.auth_subject=u.id
    join public.participants p on p.id=b.participant_id
    where u.id=p_subject and u.deleted_at is null and not u.is_anonymous
      and p.id=p_participant and p.status='active' and p.current_kind='account'
      and b.revoked_at is null and b.auth_kind='permanent'
  ) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  insert into private.test_delete_owner_accounts as a(
    auth_subject,participant_id,enabled,revision,registered_by,registered_at,changed_by,changed_at
  ) values(p_subject,p_participant,p_enabled,1,session_user,clock_timestamp(),session_user,clock_timestamp())
  on conflict (auth_subject) do update set enabled=excluded.enabled,revision=a.revision+1,
    changed_by=session_user,changed_at=clock_timestamp()
  where a.participant_id=excluded.participant_id
  returning revision into strict next_revision;
  return next_revision;
end $$;
revoke all on function private.test_delete_manage_owner_account(uuid,uuid,boolean)
  from public, anon, authenticated, service_role, test_delete_server;

create function private.test_delete_owner_account_history() returns trigger
language plpgsql volatile security invoker set search_path='' as $$
begin
  if tg_op='DELETE' then raise exception 'test_delete_account_history_required' using errcode='42501'; end if;
  if (new.auth_subject,new.participant_id,new.mode,new.registered_by,new.registered_at)
       is distinct from (old.auth_subject,old.participant_id,old.mode,old.registered_by,old.registered_at)
    or new.revision is distinct from old.revision+1 then
    raise exception 'test_delete_account_revision_required' using errcode='42501';
  end if;
  return new;
end $$;
create trigger test_delete_owner_account_history before update or delete on private.test_delete_owner_accounts
  for each row execute function private.test_delete_owner_account_history();
create trigger test_delete_owner_account_no_truncate before truncate on private.test_delete_owner_accounts
  execute function private.reject_preservation_mutation();
revoke all on function private.test_delete_owner_account_history()
  from public,anon,authenticated,service_role,test_delete_server;

alter table private.test_delete_scopes
  add column scope_mode text not null default 'legacy_survey',
  add column review_observation_id uuid,
  add column account_revision bigint,
  add column confirmation_version integer,
  add column confirmation_actor uuid,
  add constraint test_delete_scope_mode_shape check (
    (scope_mode='legacy_survey' and review_observation_id is null and account_revision is null
      and confirmation_version is null and confirmation_actor is null)
    or (scope_mode='owner_observation' and review_observation_id is not null
      and account_revision is not null and account_revision>0
      and confirmation_version is not null and confirmation_version=1
      and confirmation_actor is not null and confirmation_actor=auth_subject
      and stage='T0' and lineage='official_operation' and legacy_native_created_until is null
      and scientific_nonadoption_confirmed and external_use_review_complete));
alter table private.test_delete_scopes drop constraint test_delete_scopes_auth_subject_participant_id_survey_id_key;
create unique index test_delete_legacy_scope on private.test_delete_scopes(auth_subject,participant_id,survey_id)
  where scope_mode='legacy_survey';
create unique index test_delete_owner_scope on private.test_delete_scopes(auth_subject,participant_id,survey_id,review_observation_id)
  where scope_mode='owner_observation';

-- Existing administrative INSERT/UPDATE operations take the same Survey lock
-- as admission and first destructive start. NOWAIT also handles UPDATE's
-- implicit scope-row lock, which PostgreSQL takes before the row trigger.
create function private.test_delete_lock_scope_writer() returns trigger
language plpgsql volatile security invoker set search_path='' as $$
begin
  if tg_op='DELETE' then raise exception 'test_delete_scope_history_required' using errcode='42501'; end if;
  if tg_op='UPDATE' and
    ((new.id,new.auth_subject,new.participant_id,new.survey_id,new.scope_mode,new.review_observation_id)
       is distinct from
     (old.id,old.auth_subject,old.participant_id,old.survey_id,old.scope_mode,old.review_observation_id)
     or old.scope_mode='owner_observation') then
    raise exception 'test_delete_scope_identity_immutable' using errcode='42501';
  end if;
  perform 1 from public.surveys where id=new.survey_id for update nowait;
  return new;
end $$;
create trigger test_delete_lock_scope_writer before insert or update or delete on private.test_delete_scopes
  for each row execute function private.test_delete_lock_scope_writer();
create trigger test_delete_scope_no_truncate before truncate on private.test_delete_scopes
  execute function private.reject_preservation_mutation();
revoke all on function private.test_delete_lock_scope_writer() from public,anon,authenticated,service_role,test_delete_server;

-- Explicit v1 projection preserves the historical JSON keys and timestamp
-- rendering. Callers retain their separate enabled comparison semantics.
create function private.test_delete_scope_snapshot(s private.test_delete_scopes) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'id',s.id,'auth_subject',s.auth_subject,'participant_id',s.participant_id,'survey_id',s.survey_id,
    'stage',s.stage,'created_from',s.created_from,'created_until',s.created_until,'lineage',s.lineage,
    'review_sha256',s.review_sha256,'reviewed_at',s.reviewed_at,
    'scientific_nonadoption_confirmed',s.scientific_nonadoption_confirmed,
    'external_use_review_complete',s.external_use_review_complete,
    'legacy_native_created_until',s.legacy_native_created_until,'enabled',s.enabled
  ) || case when s.scope_mode='owner_observation' then jsonb_build_object(
    'scope_mode',s.scope_mode,'review_observation_id',s.review_observation_id,
    'account_revision',s.account_revision::text,'confirmation_version',s.confirmation_version,
    'confirmation_actor',s.confirmation_actor
  ) else '{}'::jsonb end;
$$;

create function private.test_delete_owner_native(o public.observations,p_subject uuid,p_participant uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  select o.owner_id=p_subject and o.observer_id=p_subject and o.creator_participant_id=p_participant
    and o.observation_visibility='private' and o.archived_at is null
    and exists (
      select 1 from public.surveys v join private.official_survey_create_operations op on op.survey_id=v.id
      join public.sites site on site.id=v.site_id join public.programs pr on pr.id=v.program_id
      where v.id=o.survey_id and v.authz_version=2 and v.creator_participant_id=p_participant
        and v.owner_id=p_subject and v.observer_id=p_subject and v.archived_at is null and v.ended_at is null
        and site.archived_at is null and pr.archived_at is null
        and op.creator_participant_id=p_participant and op.site_id=v.site_id
        and op.program_id=v.program_id and op.created_at<=o.created_at
    )
    and not exists(select 1 from private.media_storage_seals where survey_id=o.survey_id)
    and not exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
    and not exists(select 1 from private.media_cutover_target_registrations where survey_id=o.survey_id)
    and not exists(select 1 from private.cutover_readiness_artifacts where survey_id=o.survey_id)
    and not exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    and not exists(select 1 from private.original_retirements where observation_id=o.id);
$$;

-- Callers lock the Observation before this resolver. The resolver locks the
-- Survey before looking for a legacy scope, including the absent-row case.
create function private.test_delete_resolve_scope(
  o public.observations,p_subject uuid,p_participant uuid,p_provisional uuid default null
) returns private.test_delete_scopes language plpgsql volatile security invoker set search_path='' as $$
declare s private.test_delete_scopes%rowtype; a private.test_delete_owner_accounts%rowtype;
begin
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  select * into s from private.test_delete_scopes
    where auth_subject=p_subject and participant_id=p_participant and survey_id=o.survey_id
      and scope_mode='legacy_survey' for share nowait;
  if found then return s; end if;
  if p_provisional is null
    or exists(select 1 from private.test_delete_scopes where survey_id=o.survey_id
      and (scope_mode='legacy_survey' or review_observation_id=o.id))
    or private.test_delete_owner_native(o,p_subject,p_participant) is distinct from true then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into strict a from private.test_delete_owner_accounts where auth_subject=p_subject
    and participant_id=p_participant and enabled and mode='owner_observation' for share nowait;
  s.id:=p_provisional;
  s.auth_subject:=p_subject;
  s.participant_id:=p_participant;
  s.survey_id:=o.survey_id;
  s.stage:='T0';
  s.created_from:=o.created_at;
  s.created_until:=o.created_at+interval '1 microsecond';
  s.lineage:='official_operation';
  s.scientific_nonadoption_confirmed:=true;
  s.external_use_review_complete:=true;
  s.enabled:=true;
  s.scope_mode:='owner_observation';
  s.review_observation_id:=o.id;
  s.account_revision:=a.revision;
  s.confirmation_version:=1;
  s.confirmation_actor:=p_subject;
  return s;
exception when no_data_found then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create function private.test_delete_candidate(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_observation uuid,p_marked boolean default null
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select x.* into strict o from public.observations x join public.surveys v on v.id=x.survey_id
    where x.id=p_observation and x.owner_id=p_subject and x.observer_id=p_subject
      and x.creator_participant_id=participant and x.observation_visibility='private'
      and v.authz_version=2 for update of x nowait;
  if exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=o.id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  if p_marked is true then
    insert into private.test_delete_candidates(auth_subject,participant_id,observation_id)
      values(p_subject,participant,o.id) on conflict do nothing;
  elsif p_marked is false then
    delete from private.test_delete_candidates
      where auth_subject=p_subject and participant_id=participant and observation_id=o.id;
  end if;
  return jsonb_build_object('status','candidate','marked',exists(select 1 from private.test_delete_candidates
    where auth_subject=p_subject and participant_id=participant and observation_id=o.id));
exception when no_data_found then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;
revoke all on function private.test_delete_candidate(uuid,timestamptz,jsonb,uuid,uuid,boolean)
  from public,anon,authenticated,service_role;
grant execute on function private.test_delete_candidate(uuid,timestamptz,jsonb,uuid,uuid,boolean)
  to test_delete_server;
revoke all on function private.test_delete_scope_snapshot(private.test_delete_scopes),
  private.test_delete_owner_native(public.observations,uuid,uuid),
  private.test_delete_resolve_scope(public.observations,uuid,uuid,uuid)
  from public,anon,authenticated,service_role,test_delete_server;

create or replace function private.test_delete_manifest(p_scope uuid,p_observation uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare s private.test_delete_scopes%rowtype; requested private.test_delete_scopes%rowtype; o public.observations%rowtype;
  survey public.surveys%rowtype; op private.official_survey_create_operations%rowtype;
begin
  select * into strict requested from private.test_delete_scopes where id=p_scope and scope_mode='legacy_survey';
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict survey from public.surveys where id=o.survey_id for update nowait;
  s:=private.test_delete_resolve_scope(o,requested.auth_subject,requested.participant_id);
  if s.id is distinct from p_scope or s.scope_mode<>'legacy_survey' or not s.enabled or not s.scientific_nonadoption_confirmed or not s.external_use_review_complete
    or o.creator_participant_id is distinct from s.participant_id or o.survey_id<>s.survey_id
    or o.observer_id is distinct from s.auth_subject or o.observation_visibility<>'private'
    or o.created_at<s.created_from or o.created_at>=s.created_until
    or survey.authz_version<>2 or survey.creator_participant_id is distinct from s.participant_id
    or exists(select 1 from private.media_storage_seals where survey_id=survey.id)
    or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=survey.id)
    or exists(select 1 from private.media_cutover_target_registrations where survey_id=survey.id)
    or exists(select 1 from private.cutover_readiness_artifacts where survey_id=survey.id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into op from private.official_survey_create_operations where survey_id=survey.id;
  if s.lineage='official_operation' then
    if op.survey_id is null or op.creator_participant_id<>s.participant_id
      or op.program_id is distinct from survey.program_id or op.site_id is distinct from survey.site_id
      or op.created_at>o.created_at then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
  elsif op.survey_id is not null or survey.created_at>=s.legacy_native_created_until then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  perform private.test_delete_no_dependencies(o.id,s.auth_subject);
  return jsonb_build_object('version',1,'kind','observation_no_media','observation_id',o.id,
    'survey_id',o.survey_id,'creator_participant_id',o.creator_participant_id,'client_sync_id',o.client_sync_id,
    'observation_sha256',encode(extensions.digest(convert_to(to_jsonb(o)::text,'UTF8'),'sha256'),'hex'),
    'scope',private.test_delete_scope_snapshot(s),'official_operation',op.operation_id,
    'storage_keys','[]'::jsonb,'dependent_rows',coalesce((select jsonb_agg(x.row order by x.row->>'table',x.row->>'id') from (
      select jsonb_build_object('table','place_change_events','id',h.id,
        'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex')) row
        from public.place_change_events h where observation_id=o.id
      union all
      select jsonb_build_object('table','observation_time_change_events','id',h.id,
        'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex')) row
        from public.observation_time_change_events h where observation_id=o.id
    ) x),'[]'::jsonb));
end $$;

create or replace function private.test_delete_request_or_inspect(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_scope uuid,p_observation uuid,p_request uuid,p_preview jsonb,p_preview_only boolean)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; manifest jsonb; j private.test_delete_jobs%rowtype;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_preview_only is null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  -- Request IDs cannot change targets, scopes or accounts, even after completion.
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is not null then
    if j.target_kind<>'observation_no_media' or j.auth_subject<>p_subject or j.scope_id<>p_scope or j.observation_id<>p_observation
      or (j.identity_manifest->>'creator_participant_id')::uuid<>actor then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('job_id',j.id,'state',j.state);
  end if;
  manifest:=private.test_delete_manifest(p_scope,p_observation);
  if manifest->'scope'->>'auth_subject' is distinct from p_subject::text
    or manifest->>'creator_participant_id' is distinct from actor::text then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  manifest:=manifest || jsonb_build_object('scope_id',p_scope);
  if p_preview_only then return manifest; end if;
  if p_request is null or p_preview is distinct from manifest then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,identity_manifest)
    values(p_request,p_subject,p_scope,p_observation,manifest || jsonb_build_object(
      'request_binding',p_binding,'request_auth_session',p_session,'request_auth_expires',p_expires)) returning * into j;
  return jsonb_build_object('job_id',j.id,'state',j.state);
end $$;

create or replace function private.test_delete_ui_scope(p_subject uuid,p_participant uuid,p_scope uuid,p_survey uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  -- Read authorization uses a statement snapshot. Admission still obtains the
  -- PR1 scope/Observation/Survey locks and compares the sealed manifest there.
  select exists(select 1 from private.test_delete_scopes s join public.surveys v on v.id=s.survey_id
    left join private.official_survey_create_operations op on op.survey_id=v.id
    where s.scope_mode='legacy_survey' and s.id=p_scope and s.auth_subject=p_subject and s.participant_id=p_participant
      and s.survey_id=p_survey and s.enabled and s.scientific_nonadoption_confirmed
      and s.external_use_review_complete and v.authz_version=2 and v.creator_participant_id=p_participant
      and ((s.lineage='official_operation' and op.creator_participant_id=p_participant
        and op.program_id is not distinct from v.program_id and op.site_id is not distinct from v.site_id)
        or (s.lineage='reviewed_legacy_T0' and s.stage='T0' and op.survey_id is null
          and v.created_at<s.legacy_native_created_until))
      and not exists(select 1 from private.media_storage_seals where survey_id=v.id)
      and not exists(select 1 from private.legacy_survey_cutover_completions where survey_id=v.id)
      and not exists(select 1 from private.media_cutover_target_registrations where survey_id=v.id)
      and not exists(select 1 from private.cutover_readiness_artifacts where survey_id=v.id)
  );
$$;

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
          s:=private.test_delete_resolve_scope(o,p_subject,participant);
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
  s:=private.test_delete_resolve_scope(o,p_subject,participant);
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

create or replace function private.test_delete_photo_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_media uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare target jsonb; participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select o1.* into strict o from public.observations o1 join public.media_assets m on m.observation_id=o1.id
    where m.id=p_media for update of o1 nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  s:=private.test_delete_resolve_scope(o,p_subject,participant);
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
  return target||jsonb_build_object('creator_participant_id',participant,'scope',private.test_delete_scope_snapshot(s),
    'dependent_rows',private.test_delete_photo_rows(p_media,(target->>'reservation_id')::uuid));
exception when no_data_found or too_many_rows then
  raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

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
  s:=private.test_delete_resolve_scope(o,p_subject,participant);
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
    or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select private.test_delete_scope_snapshot(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
    or not exists(select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
      where e->>'table'=tg_table_name and e->>'id'=old.id::text
      and e->>'sha256'=encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return old;
end $$;

create or replace function private.test_delete_photo_validate(p_job uuid) returns jsonb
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
      or (s.scope_mode='owner_observation' and (j.parent_job_id is null or s.review_observation_id<>o.id
        or not exists(select 1 from private.test_delete_jobs parent where parent.id=j.parent_job_id
          and parent.scope_id=s.id and parent.observation_id=o.id)))
      or not s.scientific_nonadoption_confirmed or not s.external_use_review_complete
      or (not s.enabled and not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) e where e->>'destructive_started'='true'))
      or (private.test_delete_scope_snapshot(s)-'enabled') is distinct from ((j.identity_manifest->'scope')-'enabled')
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

create or replace function private.test_delete_bundle_media_preview(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid, p_media uuid, s private.test_delete_scopes
) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  participant uuid;
  m public.media_assets%rowtype;
  o public.observations%rowtype;
  r private.media_upload_reservations%rowtype;
  receipt private.media_upload_receipts%rowtype;
  thumbnail_path text;
begin
  perform private.test_delete_assert_caller();
  participant := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict m from public.media_assets where id=p_media;
  select * into strict o from public.observations where id=m.observation_id;

  if s.stage<>'T0'
    or s.auth_subject is distinct from p_subject or s.participant_id is distinct from participant
    or s.survey_id is distinct from o.survey_id
    or (s.scope_mode='legacy_survey' and not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id))
    or (s.scope_mode='owner_observation' and s.review_observation_id is distinct from o.id)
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

create or replace function private.test_delete_bundle_media_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_media uuid,s private.test_delete_scopes) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare target jsonb; participant uuid; o public.observations%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select o1.* into strict o from public.observations o1 join public.media_assets m on m.observation_id=o1.id
    where m.id=p_media for update of o1 nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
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
  target:=private.test_delete_bundle_media_preview(p_subject,p_expires,p_binding,p_session,p_media,s);
  if exists(select 1 from public.media_metadata_extractions where media_asset_id=p_media and owner_id<>p_subject) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return target||jsonb_build_object('creator_participant_id',participant,'scope',private.test_delete_scope_snapshot(s),
    'dependent_rows',private.test_delete_photo_rows(p_media,(target->>'reservation_id')::uuid));
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create or replace function private.test_delete_bundle_target(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_observation uuid,p_provisional uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
  media jsonb:='[]'; m record; target jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict o from public.observations where id=p_observation for update nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  s:=private.test_delete_resolve_scope(o,p_subject,participant,p_provisional);
  if s.stage<>'T0' or (s.scope_mode='legacy_survey' and not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id))
    or exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    or exists(select 1 from private.original_retirements where observation_id=o.id)
    or o.creator_participant_id is distinct from participant or o.observer_id is distinct from p_subject
    or o.observation_visibility<>'private' or o.created_at<s.created_from or o.created_at>=s.created_until
    or (s.lineage='official_operation' and not exists(select 1 from private.official_survey_create_operations op where op.survey_id=o.survey_id and op.created_at<=o.created_at))
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id and
      (target_kind<>'t0_photo' or state<>'done' or auth_subject<>p_subject or scope_id<>s.id
        or identity_manifest->>'creator_participant_id' is distinct from participant::text)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  for m in select id from public.media_assets where observation_id=o.id order by id loop
    target:=private.test_delete_bundle_media_target(p_subject,p_expires,p_binding,p_session,m.id,s);
    media:=media||jsonb_build_array(target);
  end loop;
  return jsonb_build_object('kind','t0_observation','scope_id',s.id,'scope',private.test_delete_scope_snapshot(s),
    'observation_id',o.id,'survey_id',o.survey_id,'creator_participant_id',participant,'client_sync_id',o.client_sync_id,
    'observation_sha256',encode(extensions.digest(convert_to(to_jsonb(o)::text,'UTF8'),'sha256'),'hex'),
    'dependent_rows',private.test_delete_bundle_rows(o.id,p_subject,media),'media',media,
    'prior_jobs',coalesce((select jsonb_agg(id order by id) from private.test_delete_jobs
      where observation_id=o.id and target_kind='t0_photo' and state='done'),'[]'::jsonb));
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create or replace function private.test_delete_bundle_validate(p_job uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare j private.test_delete_jobs%rowtype; s private.test_delete_scopes%rowtype; o public.observations%rowtype;
  child private.test_delete_jobs%rowtype; media jsonb:='[]'; target jsonb;
begin
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_observation';
  if j.state='active' then
    select * into strict o from public.observations where id=j.observation_id for update nowait;
    perform 1 from public.surveys where id=o.survey_id for update nowait;
    select * into strict s from private.test_delete_scopes where id=j.scope_id for share nowait;
    if s.scope_mode='owner_observation' then
      if s.review_observation_id is distinct from o.id
        or private.test_delete_owner_native(o,j.auth_subject,s.participant_id) is distinct from true then
        raise exception 'test_delete_unavailable' using errcode='42501';
      end if;
      if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) e where e->>'destructive_started'='true') then
        if exists(select 1 from private.test_delete_scopes where scope_mode='legacy_survey' and survey_id=o.survey_id) then
          raise exception 'test_delete_unavailable' using errcode='42501';
        end if;
        perform 1 from private.test_delete_owner_accounts
          where auth_subject=j.auth_subject and participant_id=s.participant_id and enabled
            and mode='owner_observation' and revision=s.account_revision for share nowait;
        if not found then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      end if;
    end if;
  end if;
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
    if (private.test_delete_scope_snapshot(s)-'enabled') is distinct from ((j.identity_manifest->'scope')-'enabled')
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

create or replace function private.test_delete_bundle_internal(p_job uuid,p_action text) returns jsonb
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
    return jsonb_build_object('state',j.state);
  elsif p_action='finalize' then
    -- Hold the latest child proofs through the parent's COMMIT, including
    -- ordinary photo jobs that another device can still inspect separately.
    perform c.id from private.test_delete_jobs c
      where c.parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id)
      order by c.id for update nowait;
    if exists(select 1 from private.test_delete_jobs c join storage.objects o on o.bucket_id='v2-media'
      and o.name in(c.identity_manifest->'original'->>'path',c.identity_manifest->'thumbnail'->>'path')
      where c.parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id)) then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if exists(select 1 from private.test_delete_jobs c where (parent_job_id=j.id or j.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id)) and
      (state<>'done' or cleanup_evidence->-1->>'result' is distinct from 'done'
        or checkpoint is null or (cleanup_evidence->-1->>'at')::timestamptz<=checkpoint
        or (cleanup_evidence->-1->>'at')::timestamptz<clock_timestamp()-interval '2 minutes')) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if j.state='active' then
      if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) as started(event)
        where started.event->>'destructive_started'='true') then
        raise exception 'test_delete_unavailable' using errcode='42501';
      end if;
      perform set_config('synchronous_commit','on',true);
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
      delete from private.test_delete_candidates
        where observation_id=j.observation_id and auth_subject=j.auth_subject
          and participant_id=(manifest->>'creator_participant_id')::uuid;
      delete from public.observations where id=j.observation_id;
      get diagnostics n=row_count;
      if n<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null where id=j.id;
    end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('result','done','at',clock_timestamp())) where id=j.id;
  else raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('state','done','checkedAt',clock_timestamp());
end $$;

create or replace function private.test_delete_reconcile_no_media(p_job uuid,p_finalize boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype; manifest jsonb; n bigint; history_count bigint; total_history bigint:=0; t text;
begin
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where id=p_job for update nowait;
  if j.state='done' then
    if exists(select 1 from public.observations where id=j.observation_id)
      or not exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=j.observation_id)
      or (j.identity_manifest->>'client_sync_id' is not null and not exists(select 1 from private.test_delete_tombstones
        where id_kind='client_sync' and target_id=(j.identity_manifest->>'client_sync_id')::uuid)) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('job_id',j.id,'state','done');
  end if;
  if p_finalize is distinct from true then return jsonb_build_object('job_id',j.id,'state','active'); end if;
  manifest:=private.test_delete_manifest(j.scope_id,j.observation_id) || jsonb_build_object('scope_id',j.scope_id);
  if manifest is distinct from j.identity_manifest-array['request_binding','request_auth_session','request_auth_expires'] then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id() where id=j.id;
  insert into private.test_delete_tombstones values(j.auth_subject,'observation',j.observation_id);
  if j.identity_manifest->>'client_sync_id' is not null then
    insert into private.test_delete_tombstones values(j.auth_subject,'client_sync',(j.identity_manifest->>'client_sync_id')::uuid);
  end if;
  foreach t in array array['place_change_events','observation_time_change_events'] loop
    execute format('delete from public.%I where observation_id=$1 and id in
      (select (e->>''id'')::uuid from jsonb_array_elements($2->''dependent_rows'') e where e->>''table''=$3)',t)
      using j.observation_id,j.identity_manifest,t;
    get diagnostics history_count=row_count;
    total_history:=total_history+history_count;
  end loop;
  if total_history<>jsonb_array_length(j.identity_manifest->'dependent_rows') then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  delete from private.test_delete_candidates
    where observation_id=j.observation_id and auth_subject=j.auth_subject
      and participant_id=(manifest->>'creator_participant_id')::uuid;
  delete from public.observations where id=j.observation_id;
  get diagnostics n=row_count;
  if n<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,
    cleanup_evidence=cleanup_evidence || jsonb_build_array(jsonb_build_object('db_deleted',1,
      'storage','not_applicable_no_reservations_or_media','at',clock_timestamp())) where id=j.id;
  return jsonb_build_object('job_id',j.id,'state','done');
end $$;

create or replace function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; j private.test_delete_jobs%rowtype;
  manifest jsonb; target jsonb; parent_id uuid; eligible boolean; items jsonb:='[]'; jobs jsonb:='[]';
  selected_scope private.test_delete_scopes%rowtype; allow_owner boolean;
  eligible_reason text; marked boolean; cursor_active boolean;
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb; next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  allow_owner:=coalesce((p_preview->>'allowOwner')::boolean,false);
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
          manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,o.id,
            case when allow_owner and marked then o.id end);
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
      for j in select * from private.test_delete_jobs x where target_kind in ('t0_observation','observation_no_media')
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
        and (target_kind='t0_observation' or (identity_manifest->'request_binding'=p_binding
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

drop function private.test_delete_bundle_target(uuid,timestamptz,jsonb,uuid,uuid);
drop function private.test_delete_bundle_media_target(uuid,timestamptz,jsonb,uuid,uuid);
drop function private.test_delete_bundle_media_preview(uuid,timestamptz,jsonb,uuid,uuid);
revoke all on function
  private.test_delete_bundle_target(uuid,timestamptz,jsonb,uuid,uuid,uuid),
  private.test_delete_bundle_media_target(uuid,timestamptz,jsonb,uuid,uuid,private.test_delete_scopes),
  private.test_delete_bundle_media_preview(uuid,timestamptz,jsonb,uuid,uuid,private.test_delete_scopes)
  from public,anon,authenticated,service_role,test_delete_server;

-- Recheck the recovering installation and the fixed parent in the same short
-- transaction as the claimed step, including first irreversible start.
alter function private.test_delete_bundle_internal(uuid,text) rename to test_delete_bundle_internal_fixed;
alter function private.test_delete_photo_internal(uuid,text,jsonb) rename to test_delete_photo_internal_fixed;
revoke all on function private.test_delete_bundle_internal_fixed(uuid,text),
  private.test_delete_photo_internal_fixed(uuid,text,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;

-- Preserve the existing server-only adapters for the old modes. In particular
-- the single-photo adapter cannot use an observation review or its children.
create function private.test_delete_bundle_internal(p_job uuid,p_action text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs j join private.test_delete_scopes s on s.id=j.scope_id
    where j.id=p_job and j.target_kind='t0_observation' and s.scope_mode='legacy_survey') then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return private.test_delete_bundle_internal_fixed(p_job,p_action);
end $$;
create function private.test_delete_photo_internal(p_job uuid,p_action text,p_evidence jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs j join private.test_delete_scopes s on s.id=j.scope_id
    where j.id=p_job and j.target_kind='t0_photo' and s.scope_mode='legacy_survey') then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return private.test_delete_photo_internal_fixed(p_job,p_action,p_evidence);
end $$;
create function private.test_delete_bundle_step(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_parent uuid,p_child uuid,p_action text,p_evidence jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; parent private.test_delete_jobs%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict parent from private.test_delete_jobs where id=p_parent and target_kind='t0_observation'
    and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
    for update nowait;
  if p_child is null then return private.test_delete_bundle_internal_fixed(p_parent,p_action); end if;
  if not exists(select 1 from jsonb_array_elements(parent.cleanup_evidence) as started(event)
    where started.event->>'destructive_started'='true') then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  if not exists(select 1 from private.test_delete_jobs c where c.id=p_child and c.target_kind='t0_photo'
    and c.auth_subject=p_subject and c.observation_id=parent.observation_id and c.scope_id=parent.scope_id
    and (c.parent_job_id=p_parent or parent.identity_manifest->'prior_jobs' @> jsonb_build_array(c.id))) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  perform private.test_delete_bundle_validate(p_parent);
  return private.test_delete_photo_internal_fixed(p_child,p_action,p_evidence);
end $$;
revoke all on function private.test_delete_bundle_internal(uuid,text),
  private.test_delete_photo_internal(uuid,text,jsonb),
  private.test_delete_bundle_step(uuid,timestamptz,jsonb,uuid,uuid,uuid,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.test_delete_bundle_internal(uuid,text),
  private.test_delete_photo_internal(uuid,text,jsonb),
  private.test_delete_bundle_step(uuid,timestamptz,jsonb,uuid,uuid,uuid,text,jsonb)
  to test_delete_server;
commit;
