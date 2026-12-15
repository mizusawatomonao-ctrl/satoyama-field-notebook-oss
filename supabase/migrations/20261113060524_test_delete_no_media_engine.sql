-- Accepted v0.5 PR1. Empty scopes, no LOGIN, no Storage delete capability.
-- Only Media-independent native v2 Observations are executable in this slice.
begin;

create role test_delete_server nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant usage on schema private to test_delete_server;

create table private.test_delete_scopes (
  id uuid primary key default gen_random_uuid(),
  auth_subject uuid not null,
  participant_id uuid not null references public.participants(id) on delete restrict,
  survey_id uuid not null references public.surveys(id) on delete restrict,
  stage text not null check (stage in ('T0','T1')),
  created_from timestamptz not null check (isfinite(created_from)),
  created_until timestamptz not null check (isfinite(created_until) and created_until > created_from),
  lineage text not null check (lineage in ('official_operation','reviewed_legacy_T0')),
  -- Opaque digest of PRIVATE owner approval: native origin, no adoption and
  -- completed official/external-use review for this Survey and period.
  review_sha256 text not null check (review_sha256 ~ '^[0-9a-f]{64}$'),
  reviewed_at timestamptz not null check (isfinite(reviewed_at)),
  scientific_nonadoption_confirmed boolean not null default false,
  external_use_review_complete boolean not null default false,
  legacy_native_created_until timestamptz,
  enabled boolean not null default false,
  check (lineage <> 'reviewed_legacy_T0' or (stage='T0' and legacy_native_created_until is not null
    and isfinite(legacy_native_created_until))),
  unique(auth_subject,participant_id,survey_id)
);
create table private.test_delete_jobs (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  auth_subject uuid not null,
  scope_id uuid not null references private.test_delete_scopes(id) on delete restrict,
  observation_id uuid not null unique, -- deliberately no FK to disposable target
  target_kind text not null default 'observation_no_media' check (target_kind='observation_no_media'),
  identity_manifest jsonb not null,
  cleanup_evidence jsonb not null default '[]' check (jsonb_typeof(cleanup_evidence)='array'),
  state text not null default 'active' check (state in ('active','done')),
  created_at timestamptz not null default clock_timestamp(),
  executor_backend integer,
  executor_xid xid8,
  check ((executor_backend is null) = (executor_xid is null))
);
create table private.test_delete_tombstones (
  auth_subject uuid not null,
  id_kind text not null check (id_kind in ('observation','client_sync','media','operation','reservation')),
  target_id uuid not null,
  -- Global ID fence also covers same-ID replay by a different account.
  primary key(id_kind,target_id)
);
do $$ declare t text; begin
  foreach t in array array['test_delete_scopes','test_delete_jobs','test_delete_tombstones'] loop
    execute format('alter table private.%I enable row level security',t);
    execute format('revoke all on private.%I from public,anon,authenticated,service_role,test_delete_server',t);
  end loop;
end $$;

-- Verify SESSION_USER, never SECURITY DEFINER's current_user. Only a dedicated
-- NOINHERIT LOGIN with this sole membership and no direct object ACL is trusted.
create function private.test_delete_assert_caller() returns void
language plpgsql volatile security invoker set search_path='' as $$
declare safe boolean;
begin
  select r.rolcanlogin and not r.rolsuper and not r.rolinherit and not r.rolcreaterole
    and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls
    and not pg_has_role(r.oid,'test_delete_server','USAGE')
    and not exists(select 1 from pg_auth_members m where m.member=r.oid and m.admin_option)
    and (select array_agg(x.rolname::text order by x.rolname) from pg_roles x
      where x.oid<>r.oid and pg_has_role(r.oid,x.oid,'MEMBER'))=array['test_delete_server']::text[]
    and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('public','private','auth','storage','media_upload')
      and (c.relowner=r.oid or exists(select 1 from aclexplode(c.relacl) a where a.grantee=r.oid)))
    and not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('public','private','auth','storage','media_upload')
      and (p.proowner=r.oid or exists(select 1 from aclexplode(p.proacl) a where a.grantee=r.oid)))
    into safe from pg_roles r where r.rolname=session_user;
  if safe is distinct from true or current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
end $$;

create function private.test_delete_identity(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare u auth.users%rowtype; b public.participant_auth_bindings%rowtype;
  p public.participants%rowtype; d public.device_installations%rowtype;
begin
  select * into strict u from auth.users where id=p_subject for share nowait;
  select * into strict b from public.participant_auth_bindings where id=(p_binding->>3)::uuid for share nowait;
  select * into strict p from public.participants where id=b.participant_id for share nowait;
  select * into strict d from public.device_installations where installation_id=(p_binding->>0)::uuid
    and auth_context_id=(p_binding->>1)::uuid for share nowait;
  perform private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  if u.deleted_at is not null or u.is_anonymous is distinct from false
    or b.auth_subject is distinct from p_subject or b.auth_user_id is distinct from u.id
    or b.revoked_at is not null or b.auth_kind<>'permanent'
    or p.status<>'active' or p.current_kind<>'account'
    or d.state<>'active' or d.participant_id<>p.id or d.binding_id<>b.id
    or d.binding_epoch<>b.binding_epoch or d.auth_kind<>'permanent'
    or p_binding is distinct from jsonb_build_array(d.installation_id,d.auth_context_id,p.id,b.id,b.binding_epoch,'permanent') then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return p.id;
end $$;

-- Fail closed on every relational dependent, including future FK dependents.
-- Only same-actor place/time correction history is in the supported closure.
-- Survey reassignment / v1 lifecycle history and every other dependency refuse.
create function private.test_delete_no_dependencies(p_observation uuid,p_subject uuid) returns void
language plpgsql volatile security invoker set search_path='' as $$
declare c record; present boolean;
begin
  for c in select k.conrelid::regclass relation,a.attname column_name,
      cardinality(k.conkey) arity
    from pg_constraint k join pg_attribute a on a.attrelid=k.conrelid and a.attnum=k.conkey[1]
    where k.contype='f' and k.confrelid='public.observations'::regclass loop
    if c.arity<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if c.relation in ('public.place_change_events'::regclass,'public.observation_time_change_events'::regclass) then
      execute format('select exists(select 1 from %s where observation_id=$1 and (owner_id<>$2 or changed_by<>$2))',c.relation)
        into present using p_observation,p_subject;
      if present then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      continue;
    end if;
    execute format('select exists(select 1 from %s where %I=$1)',c.relation,c.column_name)
      into present using p_observation;
    if present then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  end loop;
  if exists(select 1 from private.media_delivery_preparations where observation_id=p_observation)
    or exists(select 1 from private.media_upload_finalization_gate g join private.media_upload_reservations r
      on r.id=g.reservation_id where r.observation_id=p_observation)
    or exists(select 1 from private.observation_survey_change_gate where observation_id=p_observation) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
end $$;

create function private.test_delete_manifest(p_scope uuid,p_observation uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare s private.test_delete_scopes%rowtype; o public.observations%rowtype;
  survey public.surveys%rowtype; op private.official_survey_create_operations%rowtype;
begin
  select * into strict s from private.test_delete_scopes where id=p_scope for share nowait;
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict survey from public.surveys where id=o.survey_id for update nowait;
  if not s.enabled or not s.scientific_nonadoption_confirmed or not s.external_use_review_complete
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
    'scope',to_jsonb(s),'official_operation',op.operation_id,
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

-- Replace only these two table-specific trigger bindings. The shared immutable
-- function, all other bindings, RESTRICT FKs and ordinary UPDATE denial remain.
create function private.test_delete_history_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op<>'DELETE' then raise exception 'history_is_append_only' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id;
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
drop trigger place_change_events_append_only on public.place_change_events;
create trigger place_change_events_append_only before update or delete on public.place_change_events
  for each row execute function private.test_delete_history_guard();
drop trigger observation_time_change_events_append_only on public.observation_time_change_events;
create trigger observation_time_change_events_append_only before update or delete on public.observation_time_change_events
  for each row execute function private.test_delete_history_guard();
create trigger place_change_events_test_delete_no_truncate before truncate on public.place_change_events
  execute function private.reject_preservation_mutation();
create trigger observation_time_change_events_test_delete_no_truncate before truncate on public.observation_time_change_events
  execute function private.reject_preservation_mutation();

create function private.test_delete_job_guard() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op<>'UPDATE' then raise exception 'test_delete_immutable' using errcode='42501'; end if;
  if (to_jsonb(new)-array['cleanup_evidence','state','executor_backend','executor_xid'])
      is distinct from (to_jsonb(old)-array['cleanup_evidence','state','executor_backend','executor_xid'])
    or old.state='done' or jsonb_array_length(new.cleanup_evidence)<jsonb_array_length(old.cleanup_evidence)
    or exists(select 1 from jsonb_array_elements(old.cleanup_evidence) with ordinality e(value,n)
      where new.cleanup_evidence->(e.n::int-1) is distinct from e.value) then
    raise exception 'test_delete_immutable' using errcode='42501';
  end if;
  return new;
end $$;
create trigger test_delete_jobs_guard before update or delete on private.test_delete_jobs
  for each row execute function private.test_delete_job_guard();
create trigger test_delete_jobs_no_truncate before truncate on private.test_delete_jobs
  execute function private.reject_preservation_mutation();
create trigger test_delete_tombstones_immutable before update or delete on private.test_delete_tombstones
  for each row execute function private.reject_preservation_mutation();
create trigger test_delete_tombstones_no_truncate before truncate on private.test_delete_tombstones
  execute function private.reject_preservation_mutation();

create function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where observation_id=old.id;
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
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where observation_id=new.id
      or identity_manifest->>'client_sync_id'=new.client_sync_id::text)
    or exists(select 1 from private.test_delete_tombstones
      where (id_kind='observation' and target_id=new.id)
      or (id_kind='client_sync' and target_id=new.client_sync_id)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  return new;
end $$;
create trigger observations_000_test_delete before insert or update or delete on public.observations
  for each row execute function private.test_delete_observation_guard();
-- Explicitly close TRUNCATE (row guards do not run for it).
create trigger observations_test_delete_no_truncate before truncate on public.observations
  execute function private.reject_preservation_mutation();

-- All new references serialize on their parent Observation before checking
-- the fresh active-job snapshot. NOWAIT prevents inversion with R3/M4 locks.
create function private.test_delete_assert_unfenced(p_observation uuid) returns void
language plpgsql volatile security definer set search_path='' as $$
begin
  -- A pre-fence Repeatable Read snapshot cannot see a newly committed job or
  -- tombstone. Never permit a writer to rely on that stale snapshot.
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  perform 1 from public.observations where id=p_observation for share nowait;
  if exists(select 1 from private.test_delete_jobs where observation_id=p_observation)
    or exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=p_observation) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
end $$;
create function private.test_delete_reference_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare row_data jsonb:=to_jsonb(new); parent uuid; media uuid; protected_id uuid;
begin
  parent:=(row_data->>'observation_id')::uuid;
  if parent is not null then perform private.test_delete_assert_unfenced(parent); end if;
  for media in select x from unnest(array[(row_data->>'media_asset_id')::uuid,
    (row_data->>'source_media_asset_id')::uuid,
    case when tg_table_name='media_assets' then (row_data->>'id')::uuid else null end]) x where x is not null loop
    if exists(select 1 from private.test_delete_tombstones where id_kind='media' and target_id=media) then
      raise exception 'test_delete_fenced' using errcode='42501'; end if;
    select observation_id into parent from public.media_assets where id=media;
    perform private.test_delete_assert_unfenced(parent);
  end loop;
  protected_id:=(row_data->>'protected_media_object_id')::uuid;
  if protected_id is not null then
    select ma.observation_id into parent from private.protected_media_objects po
      join public.media_assets ma on ma.id=po.media_asset_id where po.id=protected_id;
    perform private.test_delete_assert_unfenced(parent);
  end if;
  if tg_table_name='media_upload_reservations' and exists(select 1 from private.test_delete_tombstones
    where (id_kind='operation' and target_id=(row_data->>'operation_id')::uuid)
      or (id_kind='reservation' and target_id=(row_data->>'id')::uuid)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  if row_data->>'reservation_id' is not null then
    select observation_id into parent from private.media_upload_reservations where id=(row_data->>'reservation_id')::uuid;
    perform private.test_delete_assert_unfenced(parent);
  end if;
  return new;
end $$;
do $$ declare t text; begin
  foreach t in array array['public.media_assets','public.media_derivatives','public.media_metadata_extractions',
    'public.place_change_events','public.observation_time_change_events','public.observation_survey_change_events',
    'public.v1_archive_state_events','private.media_upload_reservations','private.media_upload_receipts',
    'private.media_upload_resume_permits','private.media_creator_attributions','private.protected_media_objects',
    'private.protected_media_object_keys','private.media_delivery_preparations','private.media_original_release_events'] loop
    execute format('create trigger test_delete_reference_fence before insert or update on %s for each row execute function private.test_delete_reference_guard()',t);
  end loop;
end $$;

create function private.test_delete_request_or_inspect(p_subject uuid,p_expires timestamptz,p_binding jsonb,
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
    if j.auth_subject<>p_subject or j.scope_id<>p_scope or j.observation_id<>p_observation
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

-- Server-only lookup accepts no target, key, binding, backend or xid argument.
-- False = READ ONLY reconciliation after COMMIT uncertainty; never auto-retry.
create function private.test_delete_reconcile(p_job uuid,p_finalize boolean) returns jsonb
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
  delete from public.observations where id=j.observation_id;
  get diagnostics n=row_count;
  if n<>1 then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,
    cleanup_evidence=cleanup_evidence || jsonb_build_array(jsonb_build_object('db_deleted',1,
      'storage','not_applicable_no_reservations_or_media','at',clock_timestamp())) where id=j.id;
  return jsonb_build_object('job_id',j.id,'state','done');
end $$;

do $$ declare f record; begin
  for f in select oid::regprocedure signature from pg_proc where pronamespace='private'::regnamespace
    and proname like 'test_delete_%' loop
    execute format('alter function %s owner to postgres',f.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role,test_delete_server',f.signature);
  end loop;
end $$;
create function private.test_delete_find_job(p_request uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  perform private.test_delete_assert_caller();
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is null then return jsonb_build_object('state','not_found'); end if;
  return private.test_delete_reconcile(j.id,false);
end $$;
revoke all on function private.test_delete_find_job(uuid) from public,anon,authenticated,service_role;
grant execute on function private.test_delete_find_job(uuid) to test_delete_server;
grant execute on function private.test_delete_request_or_inspect(uuid,timestamptz,jsonb,uuid,uuid,uuid,uuid,jsonb,boolean),
  private.test_delete_reconcile(uuid,boolean) to test_delete_server;

-- Fence inspect/finish/resume as well as INSERT, including receipt replays.
alter function private.lock_native_media_upload(uuid,timestamptz,jsonb,uuid) rename to lock_native_media_upload_before_test_delete;
create function private.lock_native_media_upload(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_observation uuid)
returns table(participant_id uuid,binding_id uuid,binding_epoch bigint,membership_generation bigint,survey_id uuid,owner_id uuid)
language plpgsql volatile security invoker set search_path='' as $$
begin
  return query select * from private.lock_native_media_upload_before_test_delete(p_subject,p_expires,p_binding,p_observation);
  perform private.test_delete_assert_unfenced(p_observation);
end $$;
revoke all on function private.lock_native_media_upload(uuid,timestamptz,jsonb,uuid),
  private.lock_native_media_upload_before_test_delete(uuid,timestamptz,jsonb,uuid) from public,anon,authenticated,service_role,media_upload_server;

alter function private.lock_media_delivery_state(uuid,boolean,uuid,text,smallint,timestamptz) rename to lock_media_delivery_state_before_test_delete;
create function private.lock_media_delivery_state(p_subject uuid,p_anonymous boolean,p_media uuid,p_class text,p_version smallint,p_verified_auth_expires_at timestamptz)
returns table(participant_id uuid,binding_id uuid,binding_epoch bigint,observation_id uuid,survey_id uuid,
  protected_object_id uuid,protected_key_id uuid,membership_generation bigint,checked_at timestamptz,storage_bucket text,storage_path text)
language plpgsql volatile security invoker set search_path='' as $$
declare r record;
begin
  for r in select * from private.lock_media_delivery_state_before_test_delete(p_subject,p_anonymous,p_media,p_class,p_version,p_verified_auth_expires_at) loop
    perform private.test_delete_assert_unfenced(r.observation_id);
    return query select r.participant_id,r.binding_id,r.binding_epoch,r.observation_id,r.survey_id,
      r.protected_object_id,r.protected_key_id,r.membership_generation,r.checked_at,r.storage_bucket,r.storage_path;
  end loop;
end $$;
revoke all on function private.lock_media_delivery_state(uuid,boolean,uuid,text,smallint,timestamptz),
  private.lock_media_delivery_state_before_test_delete(uuid,boolean,uuid,text,smallint,timestamptz) from public,anon,authenticated,service_role,media_delivery_server;

create function private.test_delete_upload_unfenced(p_observation uuid,p_reservation uuid,p_operation uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_unfenced(p_observation);
  return not exists(select 1 from private.test_delete_tombstones
    where (id_kind='reservation' and target_id=p_reservation) or (id_kind='operation' and target_id=p_operation));
exception when others then return false;
end $$;
revoke all on function private.test_delete_upload_unfenced(uuid,uuid,uuid) from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.test_delete_upload_unfenced(uuid,uuid,uuid) to media_upload_policy_reader;
grant media_upload_policy_reader to postgres;
grant create on schema media_upload to media_upload_policy_reader;
set local role media_upload_policy_reader;
create or replace function media_upload.may_insert_reserved_object(p_bucket text,p_key text)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_identity record; v_at timestamptz:=clock_timestamp(); v_subject uuid; claims jsonb;
begin
  claims:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
  v_subject:=coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),claims->>'sub')::uuid;
  if p_bucket is distinct from 'v2-media' or p_key is null or v_subject is null
    or split_part(p_key,'/',1) is distinct from v_subject::text
    or not storage.allow_only_operation('storage.object.upload') then return false; end if;
  select * into strict v_identity from private.current_identity();
  if v_identity.auth_kind<>'permanent' then return false; end if;
  return exists(
    select 1 from private.media_upload_reservations r
    join public.observations o on o.id=r.observation_id and o.survey_id=r.survey_id
    join public.surveys s on s.id=o.survey_id
    join public.sites st on st.id=s.site_id
    join public.programs pr on pr.id=s.program_id
    join public.session_memberships m on m.survey_id=s.id and m.participant_id=r.participant_id
    where r.storage_bucket=p_bucket and r.storage_path=p_key
      and r.auth_subject=v_subject and r.participant_id=v_identity.participant_id
      and r.binding_id=v_identity.binding_id and r.binding_epoch=v_identity.binding_epoch
      and r.revoked_at is null and private.test_delete_upload_unfenced(r.observation_id,r.id,r.operation_id)
      and ((r.state='reserved' and r.expires_at>v_at)
        or (r.state in ('reserved','uncertain') and r.expires_at<=v_at
          and private.native_media_resume_insert_live(r.id,(claims->>'session_id')::uuid,to_timestamp((claims->>'exp')::double precision))))
      and o.creator_participant_id=r.participant_id and o.archived_at is null
      and s.authz_version=2 and s.ended_at is null and s.archived_at is null
      and st.authz_version=2 and st.archived_at is null and pr.state='active'
      and m.status='active' and m.role='contributor' and m.generation=r.membership_generation
      and m.valid_from<=v_at and (m.valid_until is null or v_at<m.valid_until)
  );
exception when others then return false;
end;
$$;
reset role;
revoke create on schema media_upload from media_upload_policy_reader;
revoke media_upload_policy_reader from postgres;
commit;
