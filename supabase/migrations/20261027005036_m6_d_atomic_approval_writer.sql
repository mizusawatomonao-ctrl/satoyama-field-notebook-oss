-- Local M6-D capability only. No LOGIN, readiness producer, seal or cutover.
begin;

do $$ begin
  if exists (select 1 from pg_roles where rolname='m6_approval_writer') then
    raise exception 'm6_writer_role_conflict';
  end if;
  if exists (select 1 from private.media_cutover_target_registrations) then
    raise exception 'm6_writer_requires_empty_inactive_ledger';
  end if;
end $$;
create role m6_approval_writer nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant usage on schema private to m6_approval_writer;

create table private.media_cutover_approval_audits (
  id uuid primary key,
  action text not null check(action='survey_migration_approved'),
  survey_id uuid not null references public.surveys(id) on delete restrict,
  revision bigint not null check(revision>0),
  operation_id uuid not null unique,
  actor_participant_id uuid not null references public.participants(id) on delete restrict,
  actor_binding_id uuid not null references public.participant_auth_bindings(id) on delete restrict,
  actor_auth_subject uuid not null,
  actor_binding_epoch bigint not null check(actor_binding_epoch>0),
  program_authority_audit_reference uuid not null references public.audit_events(id) on delete restrict,
  site_authority_audit_reference uuid not null references public.site_role_events(id) on delete restrict,
  scope_digest_sha256 text not null check(scope_digest_sha256 ~ '^[0-9a-f]{64}$'),
  approved_scope jsonb not null,
  approved_at timestamptz not null,
  unique(survey_id,revision),
  unique(id,survey_id,revision,operation_id,scope_digest_sha256)
);
alter table private.media_cutover_approval_audits enable row level security;
alter table private.media_cutover_approval_audits owner to postgres;
revoke all on private.media_cutover_approval_audits from public,anon,authenticated,service_role,m6_approval_writer;
comment on table private.media_cutover_approval_audits is
  'Immutable typed approval audit, not readiness. Scope is m6_approval_scope_v1 using PostgreSQL jsonb text UTF-8 SHA-256, separate from unchanged M6-B manifest canonicalization. No tokens or scientific records.';
alter table private.media_cutover_target_registrations
  add constraint media_target_registration_approval_audit_fk
  foreign key(approval_audit_reference,survey_id,revision,operation_id,scope_digest_sha256)
  references private.media_cutover_approval_audits(id,survey_id,revision,operation_id,scope_digest_sha256)
  on delete restrict;

create table private.m6_approval_insert_gate (
  backend integer not null,
  transaction_id xid8 not null,
  expected_audit jsonb not null,
  expected_registration jsonb not null,
  audit_used boolean not null default false,
  registration_used boolean not null default false,
  primary key(backend,transaction_id)
);
alter table private.m6_approval_insert_gate enable row level security;
alter table private.m6_approval_insert_gate owner to postgres;
revoke all on private.m6_approval_insert_gate from public,anon,authenticated,service_role,m6_approval_writer;

-- Statement guard still refuses zero-row DML. Only the fixed producer below
-- creates a backend/transaction/exact-row gate; no GUC or caller UUID opens it.
create or replace function private.reject_inactive_media_target_registration()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' and tg_table_name='media_cutover_target_registrations'
    and exists(select 1 from private.m6_approval_insert_gate
      where backend=pg_backend_pid() and transaction_id=pg_current_xact_id()
        and audit_used and not registration_used) then return null; end if;
  raise exception 'media_target_registration_inactive' using errcode='42501';
end $$;

create function private.guard_m6_approval_audit_insert()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if not exists(select 1 from private.m6_approval_insert_gate
    where backend=pg_backend_pid() and transaction_id=pg_current_xact_id()
      and not audit_used and not registration_used) then
    raise exception 'm6_approval_insert_closed' using errcode='42501';
  end if;
  return null;
end $$;
create function private.consume_m6_approval_insert()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if tg_table_name='media_cutover_approval_audits' then
    update private.m6_approval_insert_gate set audit_used=true
      where backend=pg_backend_pid() and transaction_id=pg_current_xact_id()
        and not audit_used and not registration_used and expected_audit=to_jsonb(new);
  else
    update private.m6_approval_insert_gate set registration_used=true
      where backend=pg_backend_pid() and transaction_id=pg_current_xact_id()
        and audit_used and not registration_used and expected_registration=to_jsonb(new);
  end if;
  if not found then raise exception 'm6_approval_insert_closed' using errcode='42501'; end if;
  return new;
end $$;
alter function private.guard_m6_approval_audit_insert() owner to postgres;
alter function private.consume_m6_approval_insert() owner to postgres;
revoke all on function private.guard_m6_approval_audit_insert(),private.consume_m6_approval_insert()
  from public,anon,authenticated,service_role,m6_approval_writer;
create trigger m6_approval_audit_insert before insert on private.media_cutover_approval_audits
  for each statement execute function private.guard_m6_approval_audit_insert();
create trigger m6_approval_audit_exact_row before insert on private.media_cutover_approval_audits
  for each row execute function private.consume_m6_approval_insert();
create trigger m6_approval_registration_exact_row before insert on private.media_cutover_target_registrations
  for each row execute function private.consume_m6_approval_insert();
create trigger m6_approval_audit_immutable before update or delete on private.media_cutover_approval_audits
  for each statement execute function private.reject_preservation_mutation();
create trigger m6_approval_audit_no_truncate before truncate on private.media_cutover_approval_audits
  for each statement execute function private.reject_preservation_mutation();

-- Reused dedicated-server LOGIN pattern. Migration grants no membership and
-- provisions no credential. A superuser/SET SESSION AUTHORIZATION in a test is
-- never evidence of a protected production operator process.
create function private.m6_approval_caller_is_safe()
returns boolean language sql stable security invoker set search_path='' as $$
  select coalesce((select
    r.rolcanlogin and not r.rolsuper and not r.rolinherit and not r.rolcreaterole
    and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls
    and not pg_has_role(r.oid,'m6_approval_writer','USAGE')
    and not exists(select 1 from pg_auth_members m where m.member=r.oid and m.admin_option)
    and (select array_agg(x.rolname::text order by x.rolname) from pg_roles x
      where x.oid<>r.oid and pg_has_role(r.oid,x.oid,'MEMBER'))=array['m6_approval_writer']::text[]
    and not exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname in('public','private','auth','storage') and (c.relowner=r.oid or exists
        (select 1 from aclexplode(c.relacl) a where a.grantee=r.oid)))
    and not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname in('public','private','auth','storage') and (p.proowner=r.oid or exists
        (select 1 from aclexplode(p.proacl) a where a.grantee=r.oid)))
    from pg_roles r where r.rolname=session_user),false)
$$;
alter function private.m6_approval_caller_is_safe() owner to postgres;
revoke all on function private.m6_approval_caller_is_safe() from public,anon,authenticated,service_role;
grant execute on function private.m6_approval_caller_is_safe() to m6_approval_writer;

create function private.register_m6_survey_approval(p_intent jsonb,p_manifest jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  a record; t record;
  s public.surveys%rowtype; source public.surveys%rowtype;
  pr public.program_roles%rowtype; sr public.site_roles%rowtype;
  program_audit uuid; site_audit uuid; scope jsonb; scope_digest text;
  audit private.media_cutover_approval_audits%rowtype;
  registration private.media_cutover_target_registrations%rowtype;
  existing private.media_cutover_target_registrations%rowtype;
  latest bigint; at_time timestamptz;
begin
  if not private.m6_approval_caller_is_safe()
    or current_setting('role')<>'m6_approval_writer'
    or current_setting('transaction_isolation')<>'read committed' then
    raise exception 'm6_writer_caller_rejected' using errcode='42501';
  end if;
  if p_intent->>'status' is distinct from 'authenticated_intent_only'
    or p_intent->'target'->>'consent' is distinct from 'approve_this_survey_only' then
    raise exception 'm6_approval_request_rejected' using errcode='22023';
  end if;
  select * into a from jsonb_to_record(p_intent->'actor') as x(
    auth_subject uuid,participant_id uuid,binding_id uuid,binding_epoch bigint,
    installation_id uuid,auth_context_id uuid,verified_auth_expires_at timestamptz);
  select * into t from jsonb_to_record(p_intent->'target') as x(
    operation_id uuid,approval_revision bigint,survey_id uuid,intended_program_id uuid,
    site_id uuid,source_survey_updated_at timestamptz,site_role_generation bigint,
    intended_manifest_revision bigint,manifest_format_version integer,manifest_digest_sha256 text);
  if t.operation_id is null or t.approval_revision is null or t.approval_revision<=0
    or t.intended_manifest_revision is null or t.intended_manifest_revision<=0
    or t.manifest_format_version is distinct from 1
    or t.manifest_digest_sha256 is null or t.manifest_digest_sha256 !~ '^[0-9a-f]{64}$'
    or p_manifest->>'survey_id' is distinct from t.survey_id::text
    or (p_manifest->>'manifest_format_version')::int is distinct from t.manifest_format_version
    or p_manifest->>'manifest_digest_sha256' is distinct from t.manifest_digest_sha256 then
    raise exception 'm6_manifest_mismatch' using errcode='22023';
  end if;
  -- Global operation serialization, then one Survey. Subordinate NOWAIT locks
  -- avoid reverse paths from Auth deletion, Site/Program management and binding.
  perform pg_advisory_xact_lock(hashtextextended(t.operation_id::text,0));
  select * into strict s from public.surveys where id=t.survey_id for update;
  perform 1 from auth.users where id=a.auth_subject for share nowait;
  perform 1 from public.participant_auth_bindings where id=a.binding_id for share nowait;
  perform 1 from public.participants where id=a.participant_id for share nowait;
  perform 1 from public.device_installations where installation_id=a.installation_id
    and auth_context_id=a.auth_context_id for share nowait;
  perform 1 from public.sites where id=t.site_id for share nowait;
  perform 1 from public.programs where id=t.intended_program_id for share nowait;
  select * into strict pr from public.program_roles where program_id=t.intended_program_id
    and participant_id=a.participant_id and role='leader' and revoked_at is null for share nowait;
  select * into strict sr from public.site_roles where site_id=t.site_id
    and participant_id=a.participant_id for share nowait;
  -- M1 currently has no Survey-locking INSERT producer. This transient table
  -- lock prevents a newer header appearing during approval; no persistent barrier.
  lock table private.cutover_readiness_artifacts in share mode nowait;
  if not private.inspect_m6_approval_actor_target(a.auth_subject,a.participant_id,a.binding_id,
    a.binding_epoch,a.installation_id,a.auth_context_id,a.verified_auth_expires_at,
    t.survey_id,t.intended_program_id,t.site_id,t.source_survey_updated_at,t.site_role_generation) then
    raise exception 'm6_current_authority_rejected' using errcode='42501';
  end if;
  select * into source from jsonb_populate_record(null::public.surveys,p_manifest->'source_survey');
  if s is distinct from source then
    raise exception 'm6_source_snapshot_mismatch' using errcode='22023';
  end if;
  -- Approval may precede its intended artifact (D0). If a relevant header exists,
  -- reject mismatches and superseded revisions; never create or promote readiness.
  if exists(select 1 from private.cutover_readiness_artifacts m where m.survey_id=t.survey_id
    and (m.revision>t.intended_manifest_revision or (m.revision=t.intended_manifest_revision
      and (m.intended_program_id is distinct from t.intended_program_id
        or m.manifest_format_version is distinct from t.manifest_format_version
        or m.manifest_digest_sha256 is distinct from t.manifest_digest_sha256)))) then
    raise exception 'm6_manifest_mismatch' using errcode='22023';
  end if;
  -- Derive grant provenance; accept a distinct historical grantor. UUID inputs
  -- cannot substitute for these typed, immutable domain/security audit records.
  select e.id into strict program_audit from public.audit_events e
    join public.participant_auth_bindings b on b.id=e.actor_binding_id
    where e.action='program_leader_granted' and e.target_type='program_role' and e.target_id=pr.id
      and e.actor_kind='participant' and e.actor_participant_id=pr.granted_by_participant_id
      and e.occurred_at=pr.granted_at and e.reason=pr.grant_reason
      and b.participant_id=e.actor_participant_id and b.auth_subject=e.actor_auth_subject
      and b.binding_epoch=e.actor_binding_epoch;
  select e.id into strict site_audit from public.site_role_events e
    where e.site_id=sr.site_id and e.participant_id=sr.participant_id and e.generation=sr.generation
      and e.action in('granted','role_changed') and e.status_after='active' and e.role_after=sr.role
      and e.valid_from=sr.valid_from and e.valid_until is not distinct from sr.valid_until
      and e.actor_participant_id=sr.granted_by_participant_id and e.reason=sr.grant_reason;
  scope:=jsonb_build_object('kind','m6_approval_scope_v1','target',p_intent->'target',
    'actor',(p_intent->'actor')-'verified_auth_expires_at');
  scope_digest:=encode(extensions.digest(convert_to(scope::text,'UTF8'),'sha256'),'hex');
  select * into existing from private.media_cutover_target_registrations where operation_id=t.operation_id;
  select coalesce(max(revision),0) into latest from private.media_cutover_target_registrations where survey_id=t.survey_id;
  if existing.operation_id is not null then
    if existing.scope_digest_sha256<>scope_digest or existing.survey_id<>t.survey_id
      or existing.revision<>latest or existing.program_authority_audit_reference<>program_audit
      or existing.site_authority_audit_reference<>site_audit
      or not exists(select 1 from private.media_cutover_approval_audits e
        where e.id=existing.approval_audit_reference and e.approved_scope=scope) then
      raise exception 'm6_operation_reuse_rejected' using errcode='22023';
    end if;
    return jsonb_build_object('status','replayed','operation_id',existing.operation_id,
      'survey_id',existing.survey_id,'revision',existing.revision,'approval_audit_id',existing.approval_audit_reference);
  end if;
  if t.approval_revision<>latest+1 then
    raise exception 'm6_approval_revision_conflict' using errcode='23505';
  end if;
  at_time:=clock_timestamp();
  audit:=jsonb_populate_record(null::private.media_cutover_approval_audits,jsonb_build_object(
    'id',gen_random_uuid(),'action','survey_migration_approved','survey_id',t.survey_id,
    'revision',t.approval_revision,'operation_id',t.operation_id,
    'actor_participant_id',a.participant_id,'actor_binding_id',a.binding_id,
    'actor_auth_subject',a.auth_subject,'actor_binding_epoch',a.binding_epoch,
    'program_authority_audit_reference',program_audit,'site_authority_audit_reference',site_audit,
    'scope_digest_sha256',scope_digest,'approved_scope',scope,'approved_at',at_time));
  registration:=jsonb_populate_record(null::private.media_cutover_target_registrations,jsonb_build_object(
    'survey_id',t.survey_id,'revision',t.approval_revision,'operation_id',t.operation_id,
    'intended_program_id',t.intended_program_id,'site_id',t.site_id,'source_authz_version',1,
    'source_survey_updated_at',t.source_survey_updated_at,'scope_digest_sha256',scope_digest,
    'actor_participant_id',a.participant_id,'actor_binding_id',a.binding_id,
    'actor_auth_subject',a.auth_subject,'actor_binding_epoch',a.binding_epoch,
    'program_authority_audit_reference',program_audit,'site_authority_audit_reference',site_audit,
    'approval_audit_reference',audit.id,'approved_at',at_time,'registered_at',at_time,
    'intended_manifest_revision',t.intended_manifest_revision,'manifest_format_version',t.manifest_format_version,
    'manifest_digest_sha256',t.manifest_digest_sha256));
  insert into private.m6_approval_insert_gate(backend,transaction_id,expected_audit,expected_registration)
    values(pg_backend_pid(),pg_current_xact_id(),to_jsonb(audit),to_jsonb(registration));
  insert into private.media_cutover_approval_audits select (audit).*;
  insert into private.media_cutover_target_registrations select (registration).*;
  delete from private.m6_approval_insert_gate where backend=pg_backend_pid()
    and transaction_id=pg_current_xact_id() and audit_used and registration_used;
  if not found then raise exception 'm6_gate_not_consumed' using errcode='42501'; end if;
  return jsonb_build_object('status','registered','operation_id',t.operation_id,
    'survey_id',t.survey_id,'revision',t.approval_revision,'approval_audit_id',audit.id);
end $$;
alter function private.register_m6_survey_approval(jsonb,jsonb) owner to postgres;
revoke all on function private.register_m6_survey_approval(jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function private.register_m6_survey_approval(jsonb,jsonb) to m6_approval_writer;
comment on function private.register_m6_survey_approval(jsonb,jsonb) is
  'Dedicated trusted server only: exact Auth-verified intent plus independently rebuilt M6-A/B/C reference. Atomic audit/registration, live revalidation, no readiness/seal/cutover. No production LOGIN is provisioned by this migration.';
commit;
