-- S2.5b-D: make official Session creation a replay-safe, audited server boundary.
-- PostgreSQL requires a newly added enum value to commit before it is used.
alter type public.security_audit_action
  add value if not exists 'official_survey_created';

begin;

alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled', 'participant_provisioned') and target_type::text = 'participant')
  or (action::text in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type::text = 'auth_binding')
  or (action::text in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type::text = 'global_administrator')
  or (action::text in ('program_created', 'program_archived') and target_type::text = 'program')
  or (action::text in ('program_leader_granted', 'program_leader_revoked') and target_type::text = 'program_role')
  or (action::text in ('survey_authz_upgraded', 'official_survey_created') and target_type::text = 'survey')
  or (action::text in ('site_authz_upgraded', 'site_archived') and target_type::text = 'site')
);

create type private.official_survey_start_mode as enum ('server_time', 'explicit');

create table private.official_survey_create_operations (
  creator_participant_id uuid not null
    references public.participants (id) on delete restrict,
  operation_id uuid not null,
  operation_kind text not null default 'official_survey_create'
    check (operation_kind = 'official_survey_create'),
  survey_id uuid not null unique
    references public.surveys (id) on delete restrict,
  program_id uuid not null references public.programs (id) on delete restrict,
  site_id uuid not null references public.sites (id) on delete restrict,
  location_id uuid references public.locations (id) on delete restrict,
  requested_start_mode private.official_survey_start_mode not null,
  requested_started_at timestamptz,
  effective_started_at timestamptz not null,
  effective_time_zone text not null,
  effective_weather text,
  effective_air_temperature_c numeric(5, 2),
  effective_notes text,
  created_at timestamptz not null default clock_timestamp(),
  primary key (creator_participant_id, operation_id),
  constraint official_survey_create_operations_start_shape check (
    (requested_start_mode = 'server_time' and requested_started_at is null)
    or (requested_start_mode = 'explicit' and requested_started_at is not null)
  )
);

comment on table private.official_survey_create_operations is
  'Server-only, actor-bound canonical receipt for replaying one official Session creation operation.';

create table private.official_survey_create_gate (
  survey_id uuid primary key,
  creator_participant_id uuid not null
    references public.participants (id) on delete restrict,
  auth_subject uuid not null,
  operation_id uuid not null,
  program_id uuid not null references public.programs (id) on delete restrict,
  site_id uuid not null references public.sites (id) on delete restrict,
  location_id uuid references public.locations (id) on delete restrict,
  started_at timestamptz not null,
  time_zone text not null,
  weather text,
  air_temperature_c numeric(5, 2),
  notes text
);

comment on table private.official_survey_create_gate is
  'Ephemeral one-shot authorization consumed by the matching v2 Survey INSERT trigger.';

revoke all on table private.official_survey_create_operations
  from public, anon, authenticated;
revoke all on table private.official_survey_create_gate
  from public, anon, authenticated;

create function private.reject_official_survey_create_operation_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'official_survey_create_operation_is_immutable'
    using errcode = '42501';
end;
$$;

revoke execute on function private.reject_official_survey_create_operation_mutation()
  from public, anon, authenticated;

create trigger official_survey_create_operations_immutable
  before update or delete on private.official_survey_create_operations
  for each row execute function private.reject_official_survey_create_operation_mutation();

-- D-specific helpers accept the post-wait wall clock explicitly. Existing
-- RLS/helper transaction-time semantics remain unchanged.
create function private.is_active_program_leader_at(
  p_program_id uuid,
  p_participant_id uuid,
  p_at timestamptz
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
       and p.state = 'active'
       and pr.participant_id = p_participant_id
       and pr.role = 'leader'
       and pr.revoked_at is null
       and pr.valid_from <= p_at
       and (pr.valid_until is null or p_at < pr.valid_until)
       and private.participant_is_program_leader_eligible(pr.participant_id)
  )
$$;

create function private.has_active_site_role_at(
  p_site_id uuid,
  p_participant_id uuid,
  p_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.sites s
      join public.site_roles sr on sr.site_id = s.id
     where s.id = p_site_id
       and s.authz_version = 2
       and s.archived_at is null
       and sr.participant_id = p_participant_id
       and sr.status = 'active'
       and sr.valid_from <= p_at
       and (sr.valid_until is null or p_at < sr.valid_until)
       and private.participant_is_site_role_eligible(sr.participant_id)
  )
$$;

revoke execute on function private.is_active_program_leader_at(uuid, uuid, timestamptz)
  from public, anon, authenticated;
revoke execute on function private.has_active_site_role_at(uuid, uuid, timestamptz)
  from public, anon, authenticated;

-- A custom GUC is caller-forgeable. A v2 INSERT now needs a private gate that
-- is bound to every persisted creation field and consumed exactly once.
create or replace function private.guard_survey_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity record;
  v_gate_consumed boolean := false;
begin
  select * into strict v_identity from private.current_identity();
  if tg_op = 'INSERT' then
    new.creator_participant_id := v_identity.participant_id;
    if new.authz_version = 1 then
      if new.program_id is not null or v_identity.auth_kind <> 'permanent' then
        raise exception 'legacy_survey_insert_invalid' using errcode = '42501';
      end if;
    elsif new.authz_version = 2 then
      delete from private.official_survey_create_gate g
       where g.survey_id = new.id
         and g.creator_participant_id = v_identity.participant_id
         and g.auth_subject = auth.uid()
         and g.auth_subject = new.owner_id
         and g.auth_subject = new.observer_id
         and g.operation_id = new.client_sync_id
         and g.program_id = new.program_id
         and g.site_id = new.site_id
         and g.location_id is not distinct from new.location_id
         and g.started_at = new.started_at
         and g.time_zone = new.time_zone
         and g.weather is not distinct from new.weather
         and g.air_temperature_c is not distinct from new.air_temperature_c
         and g.notes is not distinct from new.notes
      returning true into v_gate_consumed;
      if not coalesce(v_gate_consumed, false) then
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

revoke execute on function private.guard_survey_mutation()
  from public, anon, authenticated;

-- PostgreSQL does not allow CREATE OR REPLACE to remove an existing argument
-- default. Drop only this exact signature, then recreate it without defaults.
drop function public.create_official_survey(
  uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid
);

create function public.create_official_survey(
  p_program_id uuid,
  p_site_id uuid,
  p_location_id uuid,
  p_started_at timestamptz,
  p_time_zone text,
  p_weather text,
  p_air_temperature_c numeric,
  p_notes text,
  p_client_sync_id uuid
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_program public.programs%rowtype;
  v_site public.sites%rowtype;
  v_operation private.official_survey_create_operations%rowtype;
  v_survey_id uuid;
  v_wall_clock timestamptz;
  v_start_mode private.official_survey_start_mode;
  v_effective_started_at timestamptz;
  v_time_zone text;
  v_air_temperature_c numeric(5, 2);
  v_constraint_name text;
begin
  if p_client_sync_id is null then
    raise exception 'official_session_operation_id_required' using errcode = '22023';
  end if;

  -- Accepted creation lock order: Program, Site, canonical identity, then the
  -- operation receipt / creation work. All pre-authority failures are generic.
  select * into v_program
    from public.programs
   where id = p_program_id
   for update;
  if not found then
    raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end if;

  begin
    v_site := private.lock_site_authority_scope(p_site_id);
  exception
    when no_data_found then
      raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end;

  begin
    select * into strict v_actor from private.current_identity();
  exception
    when insufficient_privilege or no_data_found then
      raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end;

  perform 1
    from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
   where p.id = v_actor.participant_id
     and b.id = v_actor.binding_id
     and b.revoked_at is null
   for share of p, b, u;
  if not found then
    raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end if;

  begin
    select * into strict v_actor from private.current_identity();
  exception
    when insufficient_privilege or no_data_found then
      raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end;

  -- Sample only after all potentially blocking authority locks.
  v_wall_clock := clock_timestamp();
  if v_actor.auth_kind <> 'permanent'
     or v_actor.current_kind <> 'account'
     or v_program.state <> 'active'
     or v_site.authz_version <> 2
     or v_site.archived_at is not null
     or not private.is_active_program_leader_at(
       p_program_id, v_actor.participant_id, v_wall_clock
     )
     or not private.has_active_site_role_at(
       p_site_id, v_actor.participant_id, v_wall_clock
     ) then
    raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end if;

  v_start_mode := case
    when p_started_at is null then 'server_time'::private.official_survey_start_mode
    else 'explicit'::private.official_survey_start_mode
  end;
  if p_started_at is not null and p_started_at > v_wall_clock then
    raise exception 'official_session_start_in_future' using errcode = '22023';
  end if;

  v_time_zone := coalesce(nullif(btrim(p_time_zone), ''), 'Asia/Tokyo');
  if not exists (
    select 1 from pg_catalog.pg_timezone_names tz where tz.name = v_time_zone
  ) then
    raise exception 'official_session_time_zone_invalid' using errcode = '22023';
  end if;
  v_air_temperature_c := p_air_temperature_c::numeric(5, 2);

  select * into v_operation
    from private.official_survey_create_operations o
   where o.creator_participant_id = v_actor.participant_id
     and o.operation_id = p_client_sync_id;

  if not found then
    -- A committed exact retry must remain resolvable if its original Location
    -- was subsequently archived. New creations still require an active one.
    if p_location_id is not null and not exists (
      select 1
        from public.locations l
       where l.id = p_location_id
         and l.site_id = p_site_id
         and l.archived_at is null
    ) then
      raise exception 'official_session_location_unavailable' using errcode = '22023';
    end if;

    v_survey_id := gen_random_uuid();
    v_effective_started_at := coalesce(p_started_at, v_wall_clock);
    begin
      insert into private.official_survey_create_gate (
        survey_id, creator_participant_id, auth_subject, operation_id,
        program_id, site_id, location_id, started_at, time_zone,
        weather, air_temperature_c, notes
      ) values (
        v_survey_id, v_actor.participant_id, auth.uid(), p_client_sync_id,
        p_program_id, p_site_id, p_location_id, v_effective_started_at, v_time_zone,
        p_weather, v_air_temperature_c, p_notes
      );

      insert into public.surveys (
        id, owner_id, observer_id, site_id, location_id, started_at, time_zone,
        weather, air_temperature_c, notes, client_sync_id,
        program_id, authz_version, creator_participant_id
      ) values (
        v_survey_id, auth.uid(), auth.uid(), p_site_id, p_location_id,
        v_effective_started_at, v_time_zone,
        p_weather, v_air_temperature_c, p_notes, p_client_sync_id,
        p_program_id, 2, v_actor.participant_id
      );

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
       where survey_id = v_survey_id
         and participant_id = v_actor.participant_id;

      insert into private.official_survey_create_operations (
        creator_participant_id, operation_id, survey_id, program_id, site_id,
        location_id, requested_start_mode, requested_started_at,
        effective_started_at, effective_time_zone, effective_weather,
        effective_air_temperature_c, effective_notes
      ) values (
        v_actor.participant_id, p_client_sync_id, v_survey_id, p_program_id, p_site_id,
        p_location_id, v_start_mode, p_started_at,
        v_effective_started_at, v_time_zone, p_weather,
        v_air_temperature_c, p_notes
      );

      perform private.insert_security_audit(
        'official_survey_created',
        'participant',
        v_actor.participant_id,
        auth.uid(),
        v_actor.binding_id,
        v_actor.binding_epoch,
        'survey',
        v_survey_id,
        'official_session_create',
        p_client_sync_id
      );

      return v_survey_id;
    exception
      when unique_violation then
        get stacked diagnostics v_constraint_name = constraint_name;
        if v_constraint_name not in (
          'surveys_owner_client_sync_id_key',
          'official_survey_create_operations_pkey'
        ) then
          raise;
        end if;
    end;

    -- A concurrent winner committed while this call waited. Unknown/legacy
    -- uniqueness collisions without a canonical receipt fail closed.
    select * into v_operation
      from private.official_survey_create_operations o
     where o.creator_participant_id = v_actor.participant_id
       and o.operation_id = p_client_sync_id;
    if not found then
      raise exception 'official_session_idempotency_conflict' using errcode = '22023';
    end if;
  end if;

  -- A uniqueness loser may have waited after the first authorization sample.
  -- Re-resolve identity and resample the wall clock before any committed result
  -- can be disclosed, so expiry during that wait fails closed as well.
  begin
    select * into strict v_actor from private.current_identity();
  exception
    when insufficient_privilege or no_data_found then
      raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end;
  v_wall_clock := clock_timestamp();
  if v_actor.auth_kind <> 'permanent'
     or v_actor.current_kind <> 'account'
     or not private.is_active_program_leader_at(
       p_program_id, v_actor.participant_id, v_wall_clock
     )
     or not private.has_active_site_role_at(
       p_site_id, v_actor.participant_id, v_wall_clock
     ) then
    raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end if;

  -- The Session may have been moved by the separately authorized place
  -- correction RPC. Its present Site must also be accessible before replay
  -- discloses the retained Survey ID.
  if exists (
    select 1
      from public.surveys s
     where s.id = v_operation.survey_id
       and s.site_id is distinct from v_operation.site_id
       and not private.has_active_site_role_at(
         s.site_id, v_actor.participant_id, v_wall_clock
       )
  ) then
    raise exception 'official_session_creation_unavailable' using errcode = '42501';
  end if;

  if v_operation.operation_kind <> 'official_survey_create'
     or v_operation.program_id <> p_program_id
     or v_operation.site_id <> p_site_id
     or v_operation.location_id is distinct from p_location_id
     or v_operation.requested_start_mode <> v_start_mode
     or v_operation.requested_started_at is distinct from p_started_at
     or v_operation.effective_time_zone <> v_time_zone
     or v_operation.effective_weather is distinct from p_weather
     or v_operation.effective_air_temperature_c is distinct from v_air_temperature_c
     or v_operation.effective_notes is distinct from p_notes
     or not exists (
       select 1
         from public.surveys s
        where s.id = v_operation.survey_id
          and s.creator_participant_id = v_actor.participant_id
          and s.authz_version = 2
          and s.program_id = v_operation.program_id
          and s.client_sync_id = v_operation.operation_id
     ) then
    raise exception 'official_session_idempotency_conflict' using errcode = '22023';
  end if;

  -- Current authority was re-established above under Program/Site/identity
  -- locks before the historical result becomes visible.
  return v_operation.survey_id;
end;
$$;

revoke execute on function public.create_official_survey(
  uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid
) from public, anon;
grant execute on function public.create_official_survey(
  uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid
) to authenticated;

commit;
