-- 0012_program_session_versioned_rls
-- PR3: Programs, official Survey Sessions, current membership projection,
-- immutable membership history, participant scientific provenance, and
-- mutually-exclusive v1/v2 RLS.
--
-- The audit enum additions intentionally commit before the main transaction:
-- PostgreSQL does not allow a newly-added enum value to be used until the
-- transaction that added it commits. All substantive schema/data/RLS changes
-- below remain one fail-closed transaction.

alter type public.security_audit_action add value if not exists 'program_created';
alter type public.security_audit_action add value if not exists 'program_archived';
alter type public.security_audit_action add value if not exists 'program_leader_granted';
alter type public.security_audit_action add value if not exists 'program_leader_revoked';
alter type public.security_audit_action add value if not exists 'survey_authz_upgraded';

alter type public.security_audit_target_type add value if not exists 'program';
alter type public.security_audit_target_type add value if not exists 'program_role';
alter type public.security_audit_target_type add value if not exists 'survey';

begin;

create type public.program_state as enum ('active', 'archived');
create type public.program_role as enum ('leader');
create type public.session_membership_role as enum ('viewer', 'contributor');
create type public.session_membership_status as enum ('active', 'revoked');
create type public.session_membership_event_action as enum ('granted', 'role_changed', 'revoked');

-- -------------------------------------------------------------------------
-- Program authority. global_administrators are the already-accepted
-- operational authority root for Program administration, but receive no
-- Session creation or scientific-data access unless separately assigned as
-- an active Program leader/member.
-- -------------------------------------------------------------------------
create table public.programs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 200),
  state public.program_state not null default 'active',
  created_by_participant_id uuid not null references public.participants (id) on delete restrict,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  archived_by_participant_id uuid references public.participants (id) on delete restrict,
  archive_reason text check (
    archive_reason is null or char_length(btrim(archive_reason)) between 1 and 2000
  ),
  constraint programs_archive_shape check (
    (state = 'active' and archived_at is null and archived_by_participant_id is null and archive_reason is null)
    or
    (state = 'archived' and archived_at is not null and archived_by_participant_id is not null and archive_reason is not null)
  )
);

comment on table public.programs is
  'Stable authority root for official Survey Sessions. Archived Programs are retained and cannot create new Sessions or leader grants.';

create table public.program_roles (
  id uuid primary key default gen_random_uuid(),
  program_id uuid not null references public.programs (id) on delete restrict,
  participant_id uuid not null references public.participants (id) on delete restrict,
  role public.program_role not null default 'leader',
  valid_from timestamptz not null default now(),
  valid_until timestamptz,
  granted_at timestamptz not null default now(),
  grant_reason text not null check (char_length(btrim(grant_reason)) between 1 and 2000),
  granted_by_participant_id uuid not null references public.participants (id) on delete restrict,
  revoked_at timestamptz,
  revoke_reason text check (
    revoke_reason is null or char_length(btrim(revoke_reason)) between 1 and 2000
  ),
  revoked_by_participant_id uuid references public.participants (id) on delete restrict,
  constraint program_roles_interval check (valid_until is null or valid_until > valid_from),
  constraint program_roles_revocation_shape check (
    (revoked_at is null and revoke_reason is null and revoked_by_participant_id is null)
    or
    (revoked_at is not null and revoke_reason is not null and revoked_by_participant_id is not null)
  )
);

create unique index program_roles_live_assignment_uidx
  on public.program_roles (program_id, participant_id, role)
  where revoked_at is null;
create index program_roles_active_lookup_idx
  on public.program_roles (program_id, participant_id, role, valid_from, valid_until)
  where revoked_at is null;

comment on table public.program_roles is
  'Retained Program leader assignments. Only eligible permanent account participants may hold a live assignment.';

-- -------------------------------------------------------------------------
-- Survey version root and immutable scientific creator provenance.
-- Existing rows remain authz_version=1 and retain legacy owner semantics.
-- -------------------------------------------------------------------------
alter table public.surveys
  add column program_id uuid references public.programs (id) on delete restrict,
  add column authz_version smallint not null default 1,
  add column creator_participant_id uuid references public.participants (id) on delete restrict;

alter table public.surveys
  add constraint surveys_authz_version_known check (authz_version in (1, 2)),
  add constraint surveys_v2_has_program check (authz_version = 1 or program_id is not null);

alter table public.observations
  add column creator_participant_id uuid references public.participants (id) on delete restrict;

update public.surveys s
   set creator_participant_id = p.id
  from public.participants p
 where p.legacy_profile_id = s.owner_id;

update public.observations o
   set creator_participant_id = p.id
  from public.participants p
 where p.legacy_profile_id = o.owner_id;

do $$
begin
  if exists (select 1 from public.surveys where creator_participant_id is null) then
    raise exception 'survey_creator_participant_backfill_unmapped'
      using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.observations where creator_participant_id is null) then
    raise exception 'observation_creator_participant_backfill_unmapped'
      using errcode = 'check_violation';
  end if;
end;
$$;

alter table public.surveys alter column creator_participant_id set not null;
alter table public.observations alter column creator_participant_id set not null;

create index surveys_program_started_idx on public.surveys (program_id, started_at desc)
  where program_id is not null;
create index observations_creator_participant_idx
  on public.observations (creator_participant_id, created_at desc);

comment on column public.surveys.authz_version is
  'Authorization source of truth: 1=legacy permanent owner, 2=current participant plus Session membership. Server-controlled and one-way.';
comment on column public.surveys.creator_participant_id is
  'Immutable scientific creator. Backfilled from the PR2 canonical profile-to-participant mapping.';
comment on column public.observations.creator_participant_id is
  'Immutable scientific creator. Claim/conversion must never rewrite this value.';

-- -------------------------------------------------------------------------
-- Current membership projection and immutable domain history.
-- -------------------------------------------------------------------------
create table public.session_memberships (
  survey_id uuid not null references public.surveys (id) on delete restrict,
  participant_id uuid not null references public.participants (id) on delete restrict,
  role public.session_membership_role not null,
  status public.session_membership_status not null default 'active',
  valid_from timestamptz not null default now(),
  valid_until timestamptz,
  generation bigint not null check (generation > 0),
  granted_at timestamptz not null default now(),
  granted_by_participant_id uuid not null references public.participants (id) on delete restrict,
  grant_reason text not null check (char_length(btrim(grant_reason)) between 1 and 2000),
  revoked_at timestamptz,
  revoked_by_participant_id uuid references public.participants (id) on delete restrict,
  revoke_reason text check (
    revoke_reason is null or char_length(btrim(revoke_reason)) between 1 and 2000
  ),
  updated_at timestamptz not null default now(),
  primary key (survey_id, participant_id),
  constraint session_memberships_interval check (valid_until is null or valid_until > valid_from),
  constraint session_memberships_status_shape check (
    (status = 'active' and revoked_at is null and revoked_by_participant_id is null and revoke_reason is null)
    or
    (status = 'revoked' and revoked_at is not null and revoked_by_participant_id is not null and revoke_reason is not null)
  )
);

create index session_memberships_participant_active_idx
  on public.session_memberships (participant_id, survey_id, role, valid_from, valid_until)
  where status = 'active';

create table public.session_membership_events (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys (id) on delete restrict,
  participant_id uuid not null references public.participants (id) on delete restrict,
  action public.session_membership_event_action not null,
  role_before public.session_membership_role,
  role_after public.session_membership_role,
  status_before public.session_membership_status,
  status_after public.session_membership_status not null,
  valid_from timestamptz not null,
  valid_until timestamptz,
  generation bigint not null check (generation > 0),
  actor_participant_id uuid not null references public.participants (id) on delete restrict,
  occurred_at timestamptz not null default now(),
  reason text not null check (char_length(btrim(reason)) between 1 and 2000),
  constraint session_membership_events_version_key unique (survey_id, participant_id, generation),
  constraint session_membership_events_interval check (valid_until is null or valid_until > valid_from),
  constraint session_membership_events_action_shape check (
    (action = 'granted' and role_after is not null and status_after = 'active')
    or
    (action = 'role_changed' and role_before is not null and role_after is not null
      and role_before <> role_after and status_before = 'active' and status_after = 'active')
    or
    (action = 'revoked' and role_before is not null and role_after is null
      and status_before = 'active' and status_after = 'revoked')
  )
);

create index session_membership_events_participant_idx
  on public.session_membership_events (participant_id, survey_id, occurred_at desc);

comment on table public.session_memberships is
  'Current Session authorization projection. Expiry is evaluated against server now() and never waits for a worker.';
comment on table public.session_membership_events is
  'Immutable, typed membership history maintained transactionally with session_memberships.';

-- -------------------------------------------------------------------------
-- Authority helpers. All helpers resolve the actor from the PR2 canonical
-- current identity; caller-supplied participant IDs are target identifiers,
-- never actor authority.
-- -------------------------------------------------------------------------
create or replace function private.current_is_global_administrator()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return exists (
    select 1 from public.global_administrators ga
    where ga.participant_id = v_identity.participant_id and ga.revoked_at is null
  ) and private.participant_is_admin_eligible(v_identity.participant_id);
exception
  when others then
    return false;
end;
$$;

revoke execute on function private.current_is_global_administrator() from public, anon, authenticated;

create or replace function private.participant_is_program_leader_eligible(p_participant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.participant_is_admin_eligible(p_participant_id)
$$;

revoke execute on function private.participant_is_program_leader_eligible(uuid)
  from public, anon, authenticated;

create or replace function private.is_active_program_leader(
  p_program_id uuid,
  p_participant_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.programs p
    join public.program_roles pr on pr.program_id = p.id
    where p.id = p_program_id
      and pr.participant_id = p_participant_id
      and pr.role = 'leader'
      and pr.revoked_at is null
      and pr.valid_from <= pg_catalog.now()
      and (pr.valid_until is null or pg_catalog.now() < pr.valid_until)
      and private.participant_is_program_leader_eligible(pr.participant_id)
  )
$$;

revoke execute on function private.is_active_program_leader(uuid, uuid)
  from public, anon, authenticated;

create or replace function private.current_is_legacy_owner(p_owner_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return v_identity.auth_kind = 'permanent'
    and v_identity.current_kind = 'account'
    and auth.uid() = p_owner_id;
exception
  when others then
    return false;
end;
$$;

revoke execute on function private.current_is_legacy_owner(uuid)
  from public, anon, authenticated;

create or replace function private.has_session_membership(
  p_survey_id uuid,
  p_require_contributor boolean
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return exists (
    select 1
    from public.session_memberships sm
    where sm.survey_id = p_survey_id
      and sm.participant_id = v_identity.participant_id
      and sm.status = 'active'
      and sm.valid_from <= pg_catalog.now()
      and (sm.valid_until is null or pg_catalog.now() < sm.valid_until)
      and (
        (not p_require_contributor and sm.role in ('viewer', 'contributor'))
        or (p_require_contributor and sm.role = 'contributor')
      )
  );
exception
  when others then
    return false;
end;
$$;

revoke execute on function private.has_session_membership(uuid, boolean)
  from public, anon, authenticated;

create or replace function private.can_read_survey(p_survey_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case s.authz_version
    when 1 then private.current_is_legacy_owner(s.owner_id)
    when 2 then private.has_session_membership(s.id, false)
    else false
  end
  from public.surveys s
  where s.id = p_survey_id
$$;

create or replace function private.can_write_survey_data(p_survey_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case s.authz_version
    when 1 then private.current_is_legacy_owner(s.owner_id)
    when 2 then s.ended_at is null
      and s.archived_at is null
      and private.has_session_membership(s.id, true)
    else false
  end
  from public.surveys s
  where s.id = p_survey_id
$$;

create or replace function private.can_manage_survey(p_survey_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_survey record;
  v_identity record;
begin
  select id, owner_id, program_id, authz_version into v_survey
  from public.surveys where id = p_survey_id;
  if not found then return false; end if;
  if v_survey.authz_version = 1 then
    return private.current_is_legacy_owner(v_survey.owner_id);
  end if;
  if v_survey.authz_version <> 2 or v_survey.program_id is null then
    return false;
  end if;
  select * into strict v_identity from private.current_identity();
  return private.is_active_program_leader(v_survey.program_id, v_identity.participant_id);
exception
  when others then
    return false;
end;
$$;

revoke execute on function private.can_read_survey(uuid) from public, anon, authenticated;
revoke execute on function private.can_write_survey_data(uuid) from public, anon, authenticated;
revoke execute on function private.can_manage_survey(uuid) from public, anon, authenticated;

create or replace function private.lock_survey_scope(p_survey_id uuid)
returns public.surveys
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_survey public.surveys%rowtype;
begin
  select * into v_survey from public.surveys where id = p_survey_id for update;
  if not found then
    raise exception 'survey_not_found' using errcode = 'no_data_found';
  end if;
  return v_survey;
end;
$$;

revoke execute on function private.lock_survey_scope(uuid) from public, anon, authenticated;

-- Lock plus post-wait reauthorization closes the race where a v1 child write
-- starts before cutover but would otherwise commit after authz_version=2.
create or replace function private.guard_observation_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_survey public.surveys%rowtype;
  v_identity record;
begin
  if tg_op = 'UPDATE' then
    if new.survey_id <> old.survey_id then
      raise exception 'observations.survey_id cannot be changed' using errcode = 'check_violation';
    end if;
    if new.creator_participant_id <> old.creator_participant_id then
      raise exception 'observation_creator_participant_immutable' using errcode = 'check_violation';
    end if;
  end if;

  v_survey := private.lock_survey_scope(new.survey_id);
  select * into strict v_identity from private.current_identity();

  if tg_op = 'INSERT' then
    new.creator_participant_id := v_identity.participant_id;
  end if;

  if v_survey.authz_version = 1 then
    if v_identity.auth_kind <> 'permanent' or v_survey.owner_id <> auth.uid() then
      raise exception 'legacy_survey_owner_required' using errcode = '42501';
    end if;
  elsif v_survey.authz_version = 2 then
    if v_survey.ended_at is not null or v_survey.archived_at is not null
       or not private.has_session_membership(v_survey.id, true) then
      raise exception 'session_contributor_required' using errcode = '42501';
    end if;
  else
    raise exception 'unknown_survey_authz_version' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function private.guard_observation_mutation() from public, anon, authenticated;

create trigger observations_00_guard_authorization
  before insert or update on public.observations
  for each row execute function private.guard_observation_mutation();

-- Replace the legacy owner-consistency body. owner_id remains immutable
-- compatibility data, but for v2 it is no longer the Survey authorization
-- key; creator_participant_id plus membership is authoritative.
create or replace function public.enforce_observation_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_survey_owner uuid;
  v_survey_site uuid;
  v_survey_authz smallint;
  v_location_site uuid;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'observations.owner_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.survey_id <> old.survey_id then
    raise exception 'observations.survey_id cannot be changed' using errcode = 'check_violation';
  end if;
  select owner_id, site_id, authz_version
    into v_survey_owner, v_survey_site, v_survey_authz
  from public.surveys where id = new.survey_id;
  if v_survey_owner is null then
    raise exception 'survey % does not exist or is not accessible', new.survey_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_survey_authz = 1 and v_survey_owner <> new.owner_id then
    raise exception 'observation owner must own the legacy survey'
      using errcode = 'check_violation';
  end if;
  if v_survey_authz = 2 and tg_op = 'INSERT' and new.owner_id <> auth.uid() then
    raise exception 'v2 observation legacy owner must be the calling credential'
      using errcode = 'check_violation';
  end if;
  if v_survey_authz not in (1, 2) then
    raise exception 'unknown_survey_authz_version' using errcode = 'check_violation';
  end if;
  if new.location_id is not null then
    select site_id into v_location_site from public.locations where id = new.location_id;
    if v_location_site is null then
      raise exception 'location % does not exist or is not accessible', new.location_id
        using errcode = 'foreign_key_violation';
    end if;
    if v_location_site <> v_survey_site then
      raise exception 'observation location must belong to the survey site'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

create or replace function private.guard_survey_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  if tg_op = 'INSERT' then
    new.creator_participant_id := v_identity.participant_id;
    if new.authz_version = 1 then
      if new.program_id is not null or v_identity.auth_kind <> 'permanent' then
        raise exception 'legacy_survey_insert_invalid' using errcode = '42501';
      end if;
    elsif new.authz_version = 2 then
      if current_setting('satoyama.official_session_create', true) <> 'on' then
        raise exception 'official_session_rpc_required' using errcode = '42501';
      end if;
    else
      raise exception 'unknown_survey_authz_version' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.authz_version <> old.authz_version
     and current_setting('satoyama.authz_cutover', true) <> 'on' then
    raise exception 'survey_authz_version_server_controlled' using errcode = '42501';
  end if;
  if old.authz_version = 2 and new.authz_version <> 2 then
    raise exception 'survey_authz_downgrade_forbidden' using errcode = 'check_violation';
  end if;
  if new.program_id is distinct from old.program_id
     and current_setting('satoyama.authz_cutover', true) <> 'on' then
    raise exception 'survey_program_immutable' using errcode = 'check_violation';
  end if;
  if new.creator_participant_id <> old.creator_participant_id then
    raise exception 'survey_creator_participant_immutable' using errcode = 'check_violation';
  end if;
  if old.authz_version = 2 and old.ended_at is not null
     and new.ended_at is distinct from old.ended_at then
    raise exception 'ended_session_cannot_reopen' using errcode = 'check_violation';
  end if;
  if old.authz_version = 2 and old.archived_at is not null
     and new.archived_at is distinct from old.archived_at then
    raise exception 'archived_session_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.guard_survey_mutation() from public, anon, authenticated;

create trigger surveys_00_guard_authorization
  before insert or update on public.surveys
  for each row execute function private.guard_survey_mutation();

-- Media mutations lock/recheck the parent Survey and are v1-only until PR6.
create or replace function private.guard_media_asset_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_survey_id uuid;
  v_survey public.surveys%rowtype;
begin
  select o.survey_id into v_survey_id
  from public.observations o where o.id = new.observation_id;
  if v_survey_id is null then
    raise exception 'media_observation_not_found' using errcode = 'foreign_key_violation';
  end if;
  v_survey := private.lock_survey_scope(v_survey_id);
  if v_survey.authz_version <> 1 or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'v2_media_unavailable_until_pr6' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function private.guard_media_asset_mutation() from public, anon, authenticated;

create trigger media_assets_00_guard_authorization
  before insert or update on public.media_assets
  for each row execute function private.guard_media_asset_mutation();

create or replace function private.guard_media_child_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_survey_id uuid;
  v_survey public.surveys%rowtype;
begin
  if tg_table_name = 'media_metadata_extractions' then
    select o.survey_id into v_survey_id
    from public.media_assets ma
    join public.observations o on o.id = ma.observation_id
    where ma.id = new.media_asset_id;
  else
    select o.survey_id into v_survey_id
    from public.media_assets ma
    join public.observations o on o.id = ma.observation_id
    where ma.id = new.media_asset_id;
  end if;
  if v_survey_id is null then
    raise exception 'media_parent_not_found' using errcode = 'foreign_key_violation';
  end if;
  v_survey := private.lock_survey_scope(v_survey_id);
  if v_survey.authz_version <> 1 or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'v2_media_unavailable_until_pr6' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function private.guard_media_child_insert() from public, anon, authenticated;

create trigger media_metadata_extractions_00_guard_authorization
  before insert on public.media_metadata_extractions
  for each row execute function private.guard_media_child_insert();
create trigger media_derivatives_00_guard_authorization
  before insert on public.media_derivatives
  for each row execute function private.guard_media_child_insert();

-- History rows are append-only already; make their authorization edges
-- immutable even to future privileged update paths.
create or replace function private.reject_history_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'history_is_append_only' using errcode = '42501';
end;
$$;

revoke execute on function private.reject_history_mutation() from public, anon, authenticated;

create trigger place_change_events_append_only
  before update or delete on public.place_change_events
  for each row execute function private.reject_history_mutation();
create trigger observation_time_change_events_append_only
  before update or delete on public.observation_time_change_events
  for each row execute function private.reject_history_mutation();
create trigger session_membership_events_append_only
  before update or delete on public.session_membership_events
  for each row execute function private.reject_history_mutation();

create or replace function private.enforce_program_history()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.id <> old.id
     or new.name <> old.name
     or new.created_by_participant_id <> old.created_by_participant_id
     or new.created_at <> old.created_at then
    raise exception 'program_identity_immutable' using errcode = 'check_violation';
  end if;
  if old.state = 'archived' and row(new.state, new.archived_at, new.archived_by_participant_id, new.archive_reason)
      is distinct from row(old.state, old.archived_at, old.archived_by_participant_id, old.archive_reason) then
    raise exception 'program_archive_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create or replace function private.enforce_program_role_history()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.program_id <> old.program_id
     or new.participant_id <> old.participant_id
     or new.role <> old.role
     or new.valid_from <> old.valid_from
     or new.valid_until is distinct from old.valid_until
     or new.granted_at <> old.granted_at
     or new.grant_reason <> old.grant_reason
     or new.granted_by_participant_id <> old.granted_by_participant_id then
    raise exception 'program_role_grant_immutable' using errcode = 'check_violation';
  end if;
  if old.revoked_at is not null and row(new.revoked_at, new.revoke_reason, new.revoked_by_participant_id)
      is distinct from row(old.revoked_at, old.revoke_reason, old.revoked_by_participant_id) then
    raise exception 'program_role_revocation_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_program_history() from public, anon, authenticated;
revoke execute on function private.enforce_program_role_history() from public, anon, authenticated;

create trigger programs_enforce_history
  before update on public.programs
  for each row execute function private.enforce_program_history();
create trigger program_roles_enforce_history
  before update on public.program_roles
  for each row execute function private.enforce_program_role_history();

-- -------------------------------------------------------------------------
-- Narrow authority mutation RPCs.
-- -------------------------------------------------------------------------
create or replace function public.create_program(
  p_name text,
  p_reason text,
  p_correlation_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_program_id uuid;
begin
  if nullif(btrim(coalesce(p_name, '')), '') is null then
    raise exception 'program_name_required' using errcode = '22023';
  end if;
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'program_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;
  insert into public.programs (name, created_by_participant_id)
  values (btrim(p_name), v_actor.participant_id)
  returning id into v_program_id;
  perform private.insert_security_audit(
    'program_created', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'program', v_program_id,
    p_reason, coalesce(p_correlation_id, gen_random_uuid())
  );
  return v_program_id;
end;
$$;

create or replace function public.archive_program(
  p_program_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'program_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;
  perform 1 from public.programs where id = p_program_id for update;
  if not found then raise exception 'program_not_found' using errcode = 'no_data_found'; end if;
  update public.programs
     set state = 'archived', archived_at = now(),
         archived_by_participant_id = v_actor.participant_id,
         archive_reason = btrim(p_reason)
   where id = p_program_id and state = 'active';
  if not found then raise exception 'program_already_archived' using errcode = 'check_violation'; end if;
  perform private.insert_security_audit(
    'program_archived', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'program', p_program_id,
    p_reason, coalesce(p_correlation_id, gen_random_uuid())
  );
end;
$$;

create or replace function public.grant_program_leader(
  p_program_id uuid,
  p_participant_id uuid,
  p_valid_until timestamptz,
  p_reason text,
  p_correlation_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_role_id uuid;
  v_expired_role_id uuid;
  v_correlation_id uuid := coalesce(p_correlation_id, gen_random_uuid());
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'program_role_reason_required' using errcode = '22023';
  end if;
  if p_valid_until is not null and p_valid_until <= now() then
    raise exception 'program_role_expiry_invalid' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;
  perform 1 from public.programs where id = p_program_id and state = 'active' for update;
  if not found then raise exception 'active_program_required' using errcode = 'check_violation'; end if;
  if not private.participant_is_program_leader_eligible(p_participant_id) then
    raise exception 'program_leader_target_ineligible' using errcode = '22023';
  end if;

  -- Expiry denies authority immediately from server time. When an explicit
  -- replacement grant is requested, close the retained expired row first so
  -- the partial live-assignment uniqueness invariant can admit the new row.
  select id into v_expired_role_id
  from public.program_roles
  where program_id = p_program_id
    and participant_id = p_participant_id
    and role = 'leader'
    and revoked_at is null
    and valid_until is not null
    and valid_until <= now()
  for update;
  if v_expired_role_id is not null then
    update public.program_roles
       set revoked_at = now(),
           revoke_reason = 'expired_assignment_replaced',
           revoked_by_participant_id = v_actor.participant_id
     where id = v_expired_role_id;
    perform private.insert_security_audit(
      'program_leader_revoked', 'participant', v_actor.participant_id, auth.uid(),
      v_actor.binding_id, v_actor.binding_epoch, 'program_role', v_expired_role_id,
      'expired_assignment_replaced', v_correlation_id
    );
  end if;
  if exists (
    select 1 from public.program_roles
    where program_id = p_program_id and participant_id = p_participant_id
      and role = 'leader' and revoked_at is null
  ) then
    raise exception 'program_leader_already_active' using errcode = 'unique_violation';
  end if;
  insert into public.program_roles (
    program_id, participant_id, role, valid_until, grant_reason, granted_by_participant_id
  ) values (
    p_program_id, p_participant_id, 'leader', p_valid_until, btrim(p_reason), v_actor.participant_id
  ) returning id into v_role_id;
  perform private.insert_security_audit(
    'program_leader_granted', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'program_role', v_role_id,
    p_reason, v_correlation_id
  );
  return v_role_id;
end;
$$;

create or replace function public.revoke_program_leader(
  p_program_id uuid,
  p_participant_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_role_id uuid;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'program_role_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;
  perform 1 from public.programs where id = p_program_id for update;
  select id into v_role_id from public.program_roles
   where program_id = p_program_id and participant_id = p_participant_id
     and role = 'leader' and revoked_at is null
   for update;
  if v_role_id is null then
    raise exception 'program_leader_not_active' using errcode = 'no_data_found';
  end if;
  update public.program_roles
     set revoked_at = now(), revoke_reason = btrim(p_reason),
         revoked_by_participant_id = v_actor.participant_id
   where id = v_role_id;
  perform private.insert_security_audit(
    'program_leader_revoked', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'program_role', v_role_id,
    p_reason, coalesce(p_correlation_id, gen_random_uuid())
  );
end;
$$;

create or replace function public.create_official_survey(
  p_program_id uuid,
  p_site_id uuid,
  p_location_id uuid,
  p_started_at timestamptz,
  p_time_zone text,
  p_weather text,
  p_air_temperature_c numeric,
  p_notes text,
  p_client_sync_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_survey_id uuid;
begin
  select * into strict v_actor from private.current_identity();
  perform 1 from public.programs where id = p_program_id and state = 'active' for update;
  if not found then raise exception 'active_program_required' using errcode = 'check_violation'; end if;
  if not private.is_active_program_leader(p_program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  perform set_config('satoyama.official_session_create', 'on', true);
  insert into public.surveys (
    owner_id, observer_id, site_id, location_id, started_at, time_zone,
    weather, air_temperature_c, notes, client_sync_id,
    program_id, authz_version, creator_participant_id
  ) values (
    auth.uid(), auth.uid(), p_site_id, p_location_id, coalesce(p_started_at, now()),
    coalesce(nullif(btrim(p_time_zone), ''), 'Asia/Tokyo'),
    p_weather, p_air_temperature_c, p_notes, p_client_sync_id,
    p_program_id, 2, v_actor.participant_id
  ) returning id into v_survey_id;

  insert into public.session_memberships (
    survey_id, participant_id, role, status, generation,
    granted_by_participant_id, grant_reason
  ) values (
    v_survey_id, v_actor.participant_id, 'contributor', 'active', 1,
    v_actor.participant_id, 'official_session_creator'
  );
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_after, status_after,
    valid_from, generation, actor_participant_id, reason
  )
  select survey_id, participant_id, 'granted', role, status,
         valid_from, generation, v_actor.participant_id, 'official_session_creator'
  from public.session_memberships
  where survey_id = v_survey_id and participant_id = v_actor.participant_id;
  return v_survey_id;
end;
$$;

create or replace function public.grant_session_membership(
  p_survey_id uuid,
  p_participant_id uuid,
  p_role public.session_membership_role,
  p_valid_from timestamptz,
  p_valid_until timestamptz,
  p_reason text
)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_survey public.surveys%rowtype;
  v_old public.session_memberships%rowtype;
  v_generation bigint;
  v_from timestamptz := coalesce(p_valid_from, now());
  v_action public.session_membership_event_action;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'membership_reason_required' using errcode = '22023';
  end if;
  if p_valid_until is not null and p_valid_until <= v_from then
    raise exception 'membership_interval_invalid' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 2 or v_survey.program_id is null
     or v_survey.ended_at is not null or v_survey.archived_at is not null then
    raise exception 'active_v2_session_required' using errcode = 'check_violation';
  end if;
  if not private.is_active_program_leader(v_survey.program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.participants p where p.id = p_participant_id and p.status = 'active'
  ) then
    raise exception 'active_participant_required' using errcode = '22023';
  end if;

  select * into v_old from public.session_memberships
   where survey_id = p_survey_id and participant_id = p_participant_id
   for update;
  if found and v_old.status = 'active' and v_old.role = p_role
     and v_old.valid_from = v_from and v_old.valid_until is not distinct from p_valid_until then
    return v_old.generation;
  end if;
  v_generation := coalesce(v_old.generation, 0) + 1;
  v_action := case when v_old.survey_id is not null and v_old.status = 'active'
                              and v_old.role <> p_role
                    then 'role_changed'::public.session_membership_event_action
                   else 'granted'::public.session_membership_event_action end;

  insert into public.session_memberships (
    survey_id, participant_id, role, status, valid_from, valid_until, generation,
    granted_at, granted_by_participant_id, grant_reason,
    revoked_at, revoked_by_participant_id, revoke_reason, updated_at
  ) values (
    p_survey_id, p_participant_id, p_role, 'active', v_from, p_valid_until, v_generation,
    now(), v_actor.participant_id, btrim(p_reason), null, null, null, now()
  ) on conflict (survey_id, participant_id) do update set
    role = excluded.role, status = 'active', valid_from = excluded.valid_from,
    valid_until = excluded.valid_until, generation = excluded.generation,
    granted_at = excluded.granted_at,
    granted_by_participant_id = excluded.granted_by_participant_id,
    grant_reason = excluded.grant_reason,
    revoked_at = null, revoked_by_participant_id = null, revoke_reason = null,
    updated_at = now();

  insert into public.session_membership_events (
    survey_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason
  ) values (
    p_survey_id, p_participant_id, v_action,
    case when v_action = 'role_changed' then v_old.role else null end,
    p_role,
    case when v_action = 'role_changed' then v_old.status else null end,
    'active', v_from, p_valid_until, v_generation,
    v_actor.participant_id, btrim(p_reason)
  );
  return v_generation;
end;
$$;

create or replace function public.revoke_session_membership(
  p_survey_id uuid,
  p_participant_id uuid,
  p_reason text
)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_survey public.surveys%rowtype;
  v_old public.session_memberships%rowtype;
  v_generation bigint;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'membership_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 2 or v_survey.program_id is null then
    raise exception 'v2_session_required' using errcode = 'check_violation';
  end if;
  if not private.is_active_program_leader(v_survey.program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  select * into v_old from public.session_memberships
   where survey_id = p_survey_id and participant_id = p_participant_id
   for update;
  if not found or v_old.status <> 'active' then
    raise exception 'active_membership_required' using errcode = 'no_data_found';
  end if;
  v_generation := v_old.generation + 1;
  update public.session_memberships
     set status = 'revoked', generation = v_generation,
         revoked_at = now(), revoked_by_participant_id = v_actor.participant_id,
         revoke_reason = btrim(p_reason), updated_at = now()
   where survey_id = p_survey_id and participant_id = p_participant_id;
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason
  ) values (
    p_survey_id, p_participant_id, 'revoked', v_old.role, null,
    'active', 'revoked', v_old.valid_from, v_old.valid_until, v_generation,
    v_actor.participant_id, btrim(p_reason)
  );
  return v_generation;
end;
$$;

create or replace function public.upgrade_survey_authorization(
  p_survey_id uuid,
  p_program_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_survey public.surveys%rowtype;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'cutover_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 1 then
    raise exception 'survey_cutover_requires_v1' using errcode = 'check_violation';
  end if;
  if v_survey.owner_id <> auth.uid() or v_actor.auth_kind <> 'permanent' then
    raise exception 'legacy_survey_owner_required' using errcode = '42501';
  end if;
  perform 1 from public.programs where id = p_program_id and state = 'active' for update;
  if not found then raise exception 'active_program_required' using errcode = 'check_violation'; end if;
  if not private.is_active_program_leader(p_program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if v_survey.creator_participant_id is null
     or exists (
       select 1 from public.observations o
       where o.survey_id = p_survey_id and o.creator_participant_id is null
     ) then
    raise exception 'cutover_creator_mapping_incomplete' using errcode = 'check_violation';
  end if;
  if exists (
    select 1 from public.media_assets ma
    join public.observations o on o.id = ma.observation_id
    where o.survey_id = p_survey_id
  ) then
    raise exception 'cutover_media_requires_pr6' using errcode = 'check_violation';
  end if;
  if exists (
    select 1 from public.place_change_events e
    left join public.observations o on o.id = e.observation_id
    where (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
      and ((e.survey_id is not null and e.survey_id <> p_survey_id)
        or (e.observation_id is not null and o.id is null))
  ) or exists (
    select 1 from public.observation_time_change_events e
    left join public.observations o on o.id = e.observation_id
    where o.survey_id = p_survey_id and o.id is null
  ) then
    raise exception 'cutover_orphan_descendant' using errcode = 'check_violation';
  end if;

  insert into public.session_memberships (
    survey_id, participant_id, role, status, generation,
    granted_by_participant_id, grant_reason
  ) values (
    p_survey_id, v_survey.creator_participant_id, 'contributor', 'active', 1,
    v_actor.participant_id, 'v1_to_v2_cutover'
  );
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_after, status_after,
    valid_from, generation, actor_participant_id, reason
  )
  select survey_id, participant_id, 'granted', role, status,
         valid_from, generation, v_actor.participant_id, 'v1_to_v2_cutover'
  from public.session_memberships
  where survey_id = p_survey_id and participant_id = v_survey.creator_participant_id;

  perform set_config('satoyama.authz_cutover', 'on', true);
  update public.surveys set program_id = p_program_id, authz_version = 2
   where id = p_survey_id;
  perform private.insert_security_audit(
    'survey_authz_upgraded', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'survey', p_survey_id,
    p_reason, coalesce(p_correlation_id, gen_random_uuid())
  );
end;
$$;

revoke execute on function public.create_program(text, text, uuid) from public, anon;
revoke execute on function public.archive_program(uuid, text, uuid) from public, anon;
revoke execute on function public.grant_program_leader(uuid, uuid, timestamptz, text, uuid) from public, anon;
revoke execute on function public.revoke_program_leader(uuid, uuid, text, uuid) from public, anon;
revoke execute on function public.create_official_survey(uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid) from public, anon;
revoke execute on function public.grant_session_membership(uuid, uuid, public.session_membership_role, timestamptz, timestamptz, text) from public, anon;
revoke execute on function public.revoke_session_membership(uuid, uuid, text) from public, anon;
revoke execute on function public.upgrade_survey_authorization(uuid, uuid, text, uuid) from public, anon;

grant execute on function public.create_program(text, text, uuid) to authenticated;
grant execute on function public.archive_program(uuid, text, uuid) to authenticated;
grant execute on function public.grant_program_leader(uuid, uuid, timestamptz, text, uuid) to authenticated;
grant execute on function public.revoke_program_leader(uuid, uuid, text, uuid) to authenticated;
grant execute on function public.create_official_survey(uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid) to authenticated;
grant execute on function public.grant_session_membership(uuid, uuid, public.session_membership_role, timestamptz, timestamptz, text) to authenticated;
grant execute on function public.revoke_session_membership(uuid, uuid, text) to authenticated;
grant execute on function public.upgrade_survey_authorization(uuid, uuid, text, uuid) to authenticated;

-- Extend the existing typed audit constraint without turning audit_events
-- into a generic payload/event bus.
alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled', 'participant_provisioned') and target_type::text = 'participant')
  or (action::text in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type::text = 'auth_binding')
  or (action::text in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type::text = 'global_administrator')
  or (action::text in ('program_created', 'program_archived') and target_type::text = 'program')
  or (action::text in ('program_leader_granted', 'program_leader_revoked') and target_type::text = 'program_role')
  or (action::text = 'survey_authz_upgraded' and target_type::text = 'survey')
);

-- -------------------------------------------------------------------------
-- Version-aware RLS. One policy per command replaces each legacy owner
-- policy; v1 and v2 branches are explicit and mutually exclusive.
-- -------------------------------------------------------------------------
create or replace function private.is_current_participant(p_participant_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return v_identity.participant_id = p_participant_id;
exception when others then return false;
end;
$$;

create or replace function private.can_access_legacy_media_asset(p_media_asset_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select s.authz_version = 1 and private.current_is_legacy_owner(s.owner_id)
  from public.media_assets ma
  join public.observations o on o.id = ma.observation_id
  join public.surveys s on s.id = o.survey_id
  where ma.id = p_media_asset_id
$$;

create or replace function private.can_write_legacy_media_for_observation(p_observation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select s.authz_version = 1 and private.current_is_legacy_owner(s.owner_id)
  from public.observations o
  join public.surveys s on s.id = o.survey_id
  where o.id = p_observation_id
$$;

create or replace function private.can_read_place_change_event(p_event_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.can_read_survey(coalesce(e.survey_id, o.survey_id))
  from public.place_change_events e
  left join public.observations o on o.id = e.observation_id
  where e.id = p_event_id
$$;

create or replace function private.can_read_time_change_event(p_event_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.can_read_survey(o.survey_id)
  from public.observation_time_change_events e
  join public.observations o on o.id = e.observation_id
  where e.id = p_event_id
$$;

revoke execute on function private.is_current_participant(uuid) from public, anon;
revoke execute on function private.can_access_legacy_media_asset(uuid) from public, anon;
revoke execute on function private.can_write_legacy_media_for_observation(uuid) from public, anon;
revoke execute on function private.can_read_place_change_event(uuid) from public, anon;
revoke execute on function private.can_read_time_change_event(uuid) from public, anon;

-- These helpers are policy-only. authenticated has no USAGE on private, so
-- they are not a directly callable Data API surface.
grant execute on function private.can_read_survey(uuid) to authenticated;
grant execute on function private.can_write_survey_data(uuid) to authenticated;
grant execute on function private.can_manage_survey(uuid) to authenticated;
grant execute on function private.current_is_legacy_owner(uuid) to authenticated;
grant execute on function private.has_session_membership(uuid, boolean) to authenticated;
grant execute on function private.is_current_participant(uuid) to authenticated;
grant execute on function private.can_access_legacy_media_asset(uuid) to authenticated;
grant execute on function private.can_write_legacy_media_for_observation(uuid) to authenticated;
grant execute on function private.can_read_place_change_event(uuid) to authenticated;
grant execute on function private.can_read_time_change_event(uuid) to authenticated;

alter table public.programs enable row level security;
alter table public.program_roles enable row level security;
alter table public.session_memberships enable row level security;
alter table public.session_membership_events enable row level security;

revoke all on table public.programs from anon, authenticated;
revoke all on table public.program_roles from anon, authenticated;
revoke all on table public.session_memberships from anon, authenticated;
revoke all on table public.session_membership_events from anon, authenticated;

-- Safe self-only projection/history reads. Program administration remains RPC-only.
grant select on table public.session_memberships to authenticated;
grant select on table public.session_membership_events to authenticated;

create policy session_memberships_select_self on public.session_memberships
  for select to authenticated
  using (private.is_current_participant(participant_id));

create policy session_membership_events_select_self on public.session_membership_events
  for select to authenticated
  using (private.is_current_participant(participant_id));

drop policy if exists surveys_select_own on public.surveys;
drop policy if exists surveys_insert_own on public.surveys;
drop policy if exists surveys_update_own on public.surveys;

create policy surveys_select_versioned on public.surveys
  for select to authenticated
  using (
    (authz_version = 1 and private.current_is_legacy_owner(owner_id))
    or (authz_version = 2 and private.has_session_membership(id, false))
  );

create policy surveys_insert_v1_legacy on public.surveys
  for insert to authenticated
  with check (
    authz_version = 1
    and program_id is null
    and private.current_is_legacy_owner(owner_id)
    and private.is_current_participant(creator_participant_id)
  );

create policy surveys_update_versioned on public.surveys
  for update to authenticated
  using (
    (authz_version = 1 and private.current_is_legacy_owner(owner_id))
    or (authz_version = 2 and private.can_manage_survey(id))
  )
  with check (
    (authz_version = 1 and private.current_is_legacy_owner(owner_id))
    or (authz_version = 2 and private.can_manage_survey(id))
  );

drop policy if exists observations_select_own on public.observations;
drop policy if exists observations_insert_own on public.observations;
drop policy if exists observations_update_own on public.observations;

create policy observations_select_versioned on public.observations
  for select to authenticated
  using (private.can_read_survey(survey_id));

create policy observations_insert_versioned on public.observations
  for insert to authenticated
  with check (
    private.can_write_survey_data(survey_id)
    and private.is_current_participant(creator_participant_id)
  );

create policy observations_update_versioned on public.observations
  for update to authenticated
  using (private.can_write_survey_data(survey_id))
  with check (
    private.can_write_survey_data(survey_id)
    and private.is_current_participant(creator_participant_id)
  );

drop policy if exists media_assets_select_own on public.media_assets;
drop policy if exists media_assets_insert_own on public.media_assets;
drop policy if exists media_assets_update_own on public.media_assets;

create policy media_assets_select_v1_only on public.media_assets
  for select to authenticated
  using (
    owner_id = auth.uid()
    and private.can_write_legacy_media_for_observation(observation_id)
  );
create policy media_assets_insert_v1_only on public.media_assets
  for insert to authenticated
  with check (
    owner_id = auth.uid()
    and private.can_write_legacy_media_for_observation(observation_id)
  );
create policy media_assets_update_v1_only on public.media_assets
  for update to authenticated
  using (
    owner_id = auth.uid()
    and private.can_write_legacy_media_for_observation(observation_id)
  )
  with check (
    owner_id = auth.uid()
    and private.can_write_legacy_media_for_observation(observation_id)
  );

drop policy if exists media_metadata_extractions_select_own on public.media_metadata_extractions;
drop policy if exists media_metadata_extractions_insert_own on public.media_metadata_extractions;

create policy media_metadata_extractions_select_v1_only on public.media_metadata_extractions
  for select to authenticated
  using (private.can_access_legacy_media_asset(media_asset_id));
create policy media_metadata_extractions_insert_v1_only on public.media_metadata_extractions
  for insert to authenticated
  with check (
    owner_id = auth.uid()
    and private.can_access_legacy_media_asset(media_asset_id)
  );

drop policy if exists media_derivatives_select_own on public.media_derivatives;
drop policy if exists media_derivatives_insert_own on public.media_derivatives;

create policy media_derivatives_select_v1_only on public.media_derivatives
  for select to authenticated
  using (private.can_access_legacy_media_asset(media_asset_id));
create policy media_derivatives_insert_v1_only on public.media_derivatives
  for insert to authenticated
  with check (private.can_access_legacy_media_asset(media_asset_id));

drop policy if exists place_change_events_select_own on public.place_change_events;
create policy place_change_events_select_versioned on public.place_change_events
  for select to authenticated
  using (private.can_read_place_change_event(id));

drop policy if exists observation_time_change_events_select_own
  on public.observation_time_change_events;
create policy observation_time_change_events_select_versioned
  on public.observation_time_change_events
  for select to authenticated
  using (private.can_read_time_change_event(id));

-- Unknown/null authz versions are structurally impossible; direct client
-- updates and the only legal 1->2 transition are separately guarded above.
-- Storage folder policies stay unchanged for v1. A v2 Survey cannot contain
-- media at cutover and all v2 relational media access/create is denied until
-- PR6, so no v2 object can be reached through the legacy association path.

commit;
