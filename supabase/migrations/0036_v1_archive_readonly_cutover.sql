-- UX-A3: structural v1 archive/read-only boundary. No role or GUC bypass.
begin;

-- Ephemeral authority only; v1_archive_state_events remains receipt/provenance.
-- The xid binding makes a residual row unusable outside its creating transaction.
create table private.v1_archive_transition_gate (
  transaction_id xid8 not null default pg_catalog.pg_current_xact_id(),
  entity_kind text not null check (entity_kind in ('survey', 'observation')),
  target_id uuid not null,
  actor_id uuid not null,
  old_archived_at timestamptz,
  new_archived_at timestamptz,
  request_id uuid not null,
  archive boolean not null,
  primary key (transaction_id, entity_kind, target_id),
  unique (transaction_id, request_id),
  check (
    (archive and old_archived_at is null and new_archived_at is not null)
    or (not archive and old_archived_at is not null and new_archived_at is null)
  )
);
alter table private.v1_archive_transition_gate owner to postgres;
alter table private.v1_archive_transition_gate enable row level security;
revoke all on private.v1_archive_transition_gate from public, anon, authenticated, service_role;
comment on table private.v1_archive_transition_gate is
  'Private single-use exact-row/actor/transition/transaction authority, created only after the 0035 RPC checks. Not history or a client API.';

create function private.guard_v1_survey_archive_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_expected public.surveys%rowtype;
  v_consumed boolean := false;
begin
  if tg_op = 'INSERT' then
    if new.authz_version = 1 and new.archived_at is not null then
      raise exception 'archive_recovery_rpc_required' using errcode = '42501';
    end if;
    return new;
  end if;
  -- Inspect OLD too: version changes must not smuggle an archive mutation
  -- or an archived-row edit through the active v1 -> v2 cutover path.
  if old.authz_version <> 1 then return new; end if;
  if new.archived_at is distinct from old.archived_at then
    v_expected := old;
    v_expected.archived_at := new.archived_at;
    -- Match public.set_updated_at() exactly; a later BEFORE mutator must
    -- not replace the automatic timestamp while using archive authority.
    v_expected.updated_at := pg_catalog.transaction_timestamp();
    if new is distinct from v_expected then
      raise exception 'archive_recovery_transition_fields_immutable' using errcode = '42501';
    end if;
    delete from private.v1_archive_transition_gate g
      where g.transaction_id = pg_catalog.pg_current_xact_id()
        and g.entity_kind = 'survey' and g.target_id = old.id
        and g.actor_id = auth.uid()
        and g.old_archived_at is not distinct from old.archived_at
        and g.new_archived_at is not distinct from new.archived_at
        and g.archive = (new.archived_at is not null)
      returning true into v_consumed;
    if not coalesce(v_consumed, false) then
      raise exception 'archive_recovery_rpc_required' using errcode = '42501';
    end if;
  elsif old.archived_at is not null then
    raise exception 'archived_v1_survey_read_only' using errcode = '42501';
  end if;
  return new;
end;
$$;
alter function private.guard_v1_survey_archive_mutation() owner to postgres;
revoke all on function private.guard_v1_survey_archive_mutation()
  from public, anon, authenticated, service_role;

create function private.guard_v1_observation_archive_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_survey public.surveys%rowtype;
  v_expected public.observations%rowtype;
  v_consumed boolean := false;
begin
  -- Reuse 0023's parent serialization boundary and read the post-wait state.
  -- No child/descendant lock is added. Reassignment already holds both Surveys
  -- through its existing exact-operation correction gate/RPC.
  v_survey := private.lock_survey_scope(new.survey_id);
  if v_survey.authz_version <> 1 then return new; end if;
  if v_survey.archived_at is not null then
    raise exception 'archived_v1_parent_survey_read_only' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' then
    if new.archived_at is not null then
      raise exception 'archive_recovery_rpc_required' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.archived_at is distinct from old.archived_at then
    v_expected := old;
    v_expected.archived_at := new.archived_at;
    -- Match public.set_updated_at() exactly; a later BEFORE mutator must
    -- not replace the automatic timestamp while using archive authority.
    v_expected.updated_at := pg_catalog.transaction_timestamp();
    if new is distinct from v_expected then
      raise exception 'archive_recovery_transition_fields_immutable' using errcode = '42501';
    end if;
    delete from private.v1_archive_transition_gate g
      where g.transaction_id = pg_catalog.pg_current_xact_id()
        and g.entity_kind = 'observation' and g.target_id = old.id
        and g.actor_id = auth.uid()
        and g.old_archived_at is not distinct from old.archived_at
        and g.new_archived_at is not distinct from new.archived_at
        and g.archive = (new.archived_at is not null)
      returning true into v_consumed;
    if not coalesce(v_consumed, false) then
      raise exception 'archive_recovery_rpc_required' using errcode = '42501';
    end if;
  elsif old.archived_at is not null then
    raise exception 'archived_v1_observation_read_only' using errcode = '42501';
  end if;
  return new;
end;
$$;
alter function private.guard_v1_observation_archive_mutation() owner to postgres;
revoke all on function private.guard_v1_observation_archive_mutation()
  from public, anon, authenticated, service_role;

-- 0035 catalog order: *_00 authorization, Survey lifecycle/structure,
-- *_enforce_consistency, then *_set_updated_at. These run LAST among BEFORE
-- row triggers and compare the final row after automatic updated_at.
-- Future BEFORE mutators must remain before these guards.
create trigger surveys_zz_guard_v1_archive
  before insert or update on public.surveys
  for each row execute function private.guard_v1_survey_archive_mutation();
create trigger observations_zz_guard_v1_archive
  before insert or update on public.observations
  for each row execute function private.guard_v1_observation_archive_mutation();

-- Preserve 0035 authorization, scope/identity/request locks, NOWAIT, replay
-- and receipts verbatim; add exact authority immediately before its UPDATE.
-- Exact replay returns before creating any gate.
create or replace function private.change_v1_archive_state(
  p_entity_kind text, p_target_id uuid, p_archive boolean, p_reason text, p_request_id uuid
) returns uuid language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_actor record;
  v_survey public.surveys%rowtype;
  v_observation public.observations%rowtype;
  v_site public.sites%rowtype;
  v_survey_id uuid;
  v_event public.v1_archive_state_events%rowtype;
  v_old timestamptz;
  v_new timestamptz;
  v_at timestamptz;
  v_reason text := regexp_replace(coalesce(p_reason, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
begin
  if p_target_id is null or p_request_id is null or p_archive is null
    or p_entity_kind is null or p_entity_kind not in ('survey', 'observation') then
    raise exception 'archive_recovery_invalid_request' using errcode = '22023';
  end if;
  if char_length(v_reason) not between 1 and 2000 then
    raise exception 'archive_recovery_reason_required' using errcode = '22023';
  end if;
  begin
    select * into strict v_actor from private.current_identity();
  exception when others then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end;
  if v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account' then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end if;

  if p_entity_kind = 'observation' then
    select o.survey_id into v_survey_id from public.observations o
      where o.id = p_target_id and o.owner_id = auth.uid();
    if not found then
      raise exception 'archive_recovery_unavailable' using errcode = '42501';
    end if;
  else
    v_survey_id := p_target_id;
  end if;
  -- Existing correction/cutover/writer serialization family: Survey first.
  begin
    v_survey := private.lock_survey_scope(v_survey_id);
  exception when no_data_found then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end;
  if v_survey.owner_id <> auth.uid()
    or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end if;
  -- Distinguish version only after independent legacy-owner authorization.
  if v_survey.authz_version <> 1 then
    raise exception 'archive_recovery_v1_required' using errcode = '42501';
  end if;
  if p_entity_kind = 'observation' then
    -- Legacy raw UPDATE can hold the child before waiting for the Survey.
    -- Never wait on that child while holding its parent: fail for re-review.
    select * into v_observation from public.observations
      where id = p_target_id for update nowait;
    if not found or v_observation.owner_id <> auth.uid() then
      raise exception 'archive_recovery_unavailable' using errcode = '42501';
    end if;
    if v_observation.survey_id <> v_survey.id then
      raise exception 'archive_recovery_lifecycle_conflict' using errcode = '23514';
    end if;
    v_old := v_observation.archived_at;
  else
    v_old := v_survey.archived_at;
  end if;
  v_site := private.lock_site_authority_scope(v_survey.site_id);
  -- Retain canonical identity rows and re-authorize after all relevant waits.
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
    where p.id = v_actor.participant_id and b.id = v_actor.binding_id
      and b.revoked_at is null for share of p, b, u;
  if not found or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end if;

  -- The global request namespace detects reuse across entity/action/reason.
  -- Use the existing lifecycle operation advisory-lock pattern after scope locks.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text, 0));
  if not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'archive_recovery_unavailable' using errcode = '42501';
  end if;
  select * into v_event from public.v1_archive_state_events where request_id = p_request_id;
  if found then
    if v_event.changed_by <> auth.uid() then
      raise exception 'archive_recovery_unavailable' using errcode = '42501';
    end if;
    if v_event.entity_kind = p_entity_kind and v_event.reason = v_reason
      and (v_event.new_archived_at is not null) = p_archive
      and ((p_entity_kind = 'survey' and v_event.survey_id = p_target_id)
        or (p_entity_kind = 'observation' and v_event.observation_id = p_target_id)) then
      return v_event.id;
    end if;
    raise exception 'archive_recovery_request_conflict' using errcode = '23505';
  end if;
  if p_archive and v_old is not null then
    raise exception 'archive_recovery_already_archived' using errcode = '23514';
  elsif not p_archive and v_old is null then
    raise exception 'archive_recovery_not_archived' using errcode = '23514';
  end if;
  if p_entity_kind = 'survey' and p_archive and exists (
    select 1 from public.observations where survey_id = v_survey.id and archived_at is null
  ) then
    raise exception 'archive_recovery_active_observations' using errcode = '23514';
  end if;
  if p_entity_kind = 'observation' and not p_archive
    and (v_survey.archived_at is not null or v_site.archived_at is not null) then
    raise exception 'archive_recovery_lifecycle_conflict' using errcode = '23514';
  end if;

  v_at := clock_timestamp();
  v_new := case when p_archive then v_at else null end;
  insert into private.v1_archive_transition_gate
    (entity_kind, target_id, actor_id, old_archived_at, new_archived_at, request_id, archive)
  values (p_entity_kind, p_target_id, auth.uid(), v_old, v_new, p_request_id, p_archive);
  begin
    if p_entity_kind = 'observation' then
      update public.observations set archived_at = v_new where id = p_target_id;
    else
      -- 0018's Site lifecycle guard still rejects unsafe open-Survey restore.
      update public.surveys set archived_at = v_new where id = p_target_id;
    end if;
  exception when check_violation or foreign_key_violation then
    raise exception 'archive_recovery_lifecycle_conflict' using errcode = '23514';
  end;
  insert into public.v1_archive_state_events
    (entity_kind, survey_id, observation_id, old_archived_at, new_archived_at,
     changed_by, changed_at, reason, request_id)
  values (p_entity_kind, v_survey.id,
    case when p_entity_kind = 'observation' then p_target_id else null end,
    v_old, v_new, auth.uid(), v_at, v_reason, p_request_id)
  returning id into v_event.id;
  return v_event.id;
exception when lock_not_available or deadlock_detected then
  raise exception 'archive_recovery_lifecycle_conflict' using errcode = '23514';
end;
$$;
alter function private.change_v1_archive_state(text, uuid, boolean, text, uuid) owner to postgres;
revoke all on function private.change_v1_archive_state(text, uuid, boolean, text, uuid)
  from public, anon, authenticated, service_role;

commit;
