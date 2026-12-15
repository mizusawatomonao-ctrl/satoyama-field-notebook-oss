-- S2.5b-H1: membership mutation hardening only. No H2 UI, no H3 post-end
-- grant/reactivation, no receipts/idempotency, and no scientific/media changes.
--
-- Mutation-family lock matrix (Accepted contract section 7):
-- create: Program -> Site -> canonical identity -> new Survey (0027)
-- existing Session end/correction: Survey -> Program -> identity (0028)
-- grant/revoke: Survey -> Program -> identity -> target/membership (this file)
-- Program leader grant/revoke/archive: Program -> role; never Survey (0012)
-- Observation write: Survey -> canonical identity (0012/0027)
-- SHARE identity locks remain compatible between actors/targets; the Survey
-- serializes both existing and absent membership rows before generation reads.

begin;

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
  v_initial record;
  v_actor record;
  v_at timestamptz;
  v_survey public.surveys%rowtype;
  v_old public.session_memberships%rowtype;
  v_generation bigint;
  v_from timestamptz;
  v_action public.session_membership_event_action;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'membership_reason_required' using errcode = '22023';
  end if;
  -- Existing-Session order: Survey -> Program -> canonical actor identity
  -- -> target participant/membership. The initial identity read takes no locks.
  select * into strict v_initial from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 2 or v_survey.program_id is null then
    raise exception 'active_v2_session_required' using errcode = 'check_violation';
  end if;
  perform 1 from public.programs where id = v_survey.program_id for update;
  if not found then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
   where p.id = v_initial.participant_id and b.id = v_initial.binding_id
     and b.revoked_at is null
   for share of p, b, u;
  if not found then
    raise exception 'current_participant_unavailable' using errcode = '42501';
  end if;
  -- Target eligibility uses the same permanent-Account predicate as F's
  -- exact-code confirmation. Hold its identity evidence through the mutation.
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
   where p.id = p_participant_id and b.revoked_at is null
   for share of p, b, u;

  select * into v_old from public.session_memberships
   where survey_id = p_survey_id and participant_id = p_participant_id
   for update;
  -- This is the final authority decision, after EVERY potentially blocking
  -- row lock, including the target identity and membership locks. now() would
  -- retain authority for a leader whose valid_until elapsed during a wait.
  select * into strict v_actor from private.current_identity();
  v_at := clock_timestamp();
  if v_actor.participant_id is distinct from v_initial.participant_id
     or v_actor.binding_id is distinct from v_initial.binding_id
     or v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
     or not private.is_effective_program_leader_at(
       v_survey.program_id, v_actor.participant_id, v_at
     ) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if v_survey.ended_at is not null or v_survey.archived_at is not null then
    raise exception 'active_v2_session_required' using errcode = 'check_violation';
  end if;
  if not private.participant_is_program_leader_eligible(p_participant_id) then
    raise exception 'active_participant_required' using errcode = '22023';
  end if;
  -- Null is server-time mode, resolved only after the final lock wait and
  -- fresh authorization. Explicit starts retain the existing interval contract.
  v_from := coalesce(p_valid_from, v_at);
  if p_valid_until is not null and p_valid_until <= v_from then
    raise exception 'membership_interval_invalid' using errcode = '22023';
  end if;
  if v_old.survey_id is not null and v_old.status = 'active' and v_old.role = p_role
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
    v_at, v_actor.participant_id, btrim(p_reason), null, null, null, v_at
  ) on conflict (survey_id, participant_id) do update set
    role = excluded.role, status = 'active', valid_from = excluded.valid_from,
    valid_until = excluded.valid_until, generation = excluded.generation,
    granted_at = excluded.granted_at,
    granted_by_participant_id = excluded.granted_by_participant_id,
    grant_reason = excluded.grant_reason,
    revoked_at = null, revoked_by_participant_id = null, revoke_reason = null,
    updated_at = v_at;

  insert into public.session_membership_events (
    survey_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason, occurred_at
  ) values (
    p_survey_id, p_participant_id, v_action,
    case when v_action = 'role_changed' then v_old.role else null end,
    p_role,
    case when v_action = 'role_changed' then v_old.status else null end,
    'active', v_from, p_valid_until, v_generation,
    v_actor.participant_id, btrim(p_reason), v_at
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
  v_initial record;
  v_actor record;
  v_at timestamptz;
  v_survey public.surveys%rowtype;
  v_old public.session_memberships%rowtype;
  v_generation bigint;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'membership_reason_required' using errcode = '22023';
  end if;
  -- Existing-Session order: Survey -> Program -> canonical actor identity
  -- -> target participant/membership. The initial identity read takes no locks.
  select * into strict v_initial from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 2 or v_survey.program_id is null then
    raise exception 'v2_session_required' using errcode = 'check_violation';
  end if;
  perform 1 from public.programs where id = v_survey.program_id for update;
  if not found then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
   where p.id = v_initial.participant_id and b.id = v_initial.binding_id
     and b.revoked_at is null
   for share of p, b, u;
  if not found then
    raise exception 'current_participant_unavailable' using errcode = '42501';
  end if;
  -- Revoke must remain possible even if the target Account is now ineligible.
  perform 1 from public.participants p where p.id = p_participant_id for share;

  select * into v_old from public.session_memberships
   where survey_id = p_survey_id and participant_id = p_participant_id
   for update;
  -- This is the final authority decision, after EVERY potentially blocking
  -- row lock, including the target identity and membership locks. now() would
  -- retain authority for a leader whose valid_until elapsed during a wait.
  select * into strict v_actor from private.current_identity();
  v_at := clock_timestamp();
  if v_actor.participant_id is distinct from v_initial.participant_id
     or v_actor.binding_id is distinct from v_initial.binding_id
     or v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
     or not private.is_effective_program_leader_at(
       v_survey.program_id, v_actor.participant_id, v_at
     ) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if v_old.survey_id is null or v_old.status <> 'active' then
    raise exception 'active_membership_required' using errcode = 'no_data_found';
  end if;
  v_generation := v_old.generation + 1;
  update public.session_memberships
     set status = 'revoked', generation = v_generation,
         revoked_at = v_at, revoked_by_participant_id = v_actor.participant_id,
         revoke_reason = btrim(p_reason), updated_at = v_at
   where survey_id = p_survey_id and participant_id = p_participant_id;
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason, occurred_at
  ) values (
    p_survey_id, p_participant_id, 'revoked', v_old.role, null,
    'active', 'revoked', v_old.valid_from, v_old.valid_until, v_generation,
    v_actor.participant_id, btrim(p_reason), v_at
  );
  return v_generation;
end;
$$;

alter function public.grant_session_membership(uuid, uuid, public.session_membership_role, timestamptz, timestamptz, text) owner to postgres;
alter function public.revoke_session_membership(uuid, uuid, text) owner to postgres;
revoke execute on function public.grant_session_membership(uuid, uuid, public.session_membership_role, timestamptz, timestamptz, text) from public, anon;
revoke execute on function public.revoke_session_membership(uuid, uuid, text) from public, anon;
grant execute on function public.grant_session_membership(uuid, uuid, public.session_membership_role, timestamptz, timestamptz, text) to authenticated;
grant execute on function public.revoke_session_membership(uuid, uuid, text) to authenticated;

commit;
