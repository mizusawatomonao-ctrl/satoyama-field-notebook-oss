-- UX-A1: additive v1 archive/restore receipts. Legacy direct writes stay available.
begin;

create table public.v1_archive_state_events (
  id uuid primary key default gen_random_uuid(),
  entity_kind text not null check (entity_kind in ('survey', 'observation')),
  -- For Observation events this is the parent at the instant of the operation,
  -- not a current-parent authority grant.
  survey_id uuid not null references public.surveys(id) on delete restrict,
  observation_id uuid references public.observations(id) on delete restrict,
  old_archived_at timestamptz,
  new_archived_at timestamptz,
  changed_by uuid not null references public.profiles(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  reason text not null check (
    char_length(reason) between 1 and 2000
    and reason = regexp_replace(reason, '^[[:space:]]+|[[:space:]]+$', '', 'g')
  ),
  request_id uuid not null unique,
  constraint v1_archive_state_entity_shape check (
    (entity_kind = 'survey' and observation_id is null)
    or (entity_kind = 'observation' and observation_id is not null)
  ),
  constraint v1_archive_state_transition check (
    (old_archived_at is null and new_archived_at is not null)
    or (old_archived_at is not null and new_archived_at is null)
  )
);
create index v1_archive_state_survey_idx
  on public.v1_archive_state_events(survey_id, changed_at desc);
create index v1_archive_state_observation_idx
  on public.v1_archive_state_events(observation_id, changed_at desc)
  where observation_id is not null;
comment on table public.v1_archive_state_events is
  'Append-only scientific/lifecycle provenance and stable receipts for explicit v1 archive/restore RPCs. No fabricated legacy history.';
alter table public.v1_archive_state_events owner to postgres;
alter table public.v1_archive_state_events enable row level security;
revoke all on public.v1_archive_state_events from public, anon, authenticated, service_role;
grant select on public.v1_archive_state_events to authenticated;
create policy v1_archive_state_read on public.v1_archive_state_events
  for select to authenticated using (
    (entity_kind = 'survey' and exists (
      select 1 from public.surveys s
      where s.id = v1_archive_state_events.survey_id and s.authz_version = 1
        and private.current_is_legacy_owner(s.owner_id)
    ))
    or (entity_kind = 'observation' and exists (
      select 1 from public.observations o join public.surveys s on s.id = o.survey_id
      where o.id = v1_archive_state_events.observation_id and s.authz_version = 1
        and private.current_is_legacy_owner(s.owner_id)
    ))
  );

create function private.reject_v1_archive_state_event_mutation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'archive_recovery_history_append_only' using errcode = '42501';
end;
$$;
alter function private.reject_v1_archive_state_event_mutation() owner to postgres;
revoke all on function private.reject_v1_archive_state_event_mutation()
  from public, anon, authenticated, service_role;
create trigger v1_archive_state_events_append_only
  before update or delete on public.v1_archive_state_events
  for each row execute function private.reject_v1_archive_state_event_mutation();

-- Closed implementation shared by four constant-action authenticated wrappers.
-- Only postgres-owned definers call it; no caller-controlled timestamp or gate.
create function private.change_v1_archive_state(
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

create function public.archive_observation_v1(p_observation_id uuid, p_reason text, p_request_id uuid)
returns uuid language sql volatile security definer set search_path = '' as $$
  select private.change_v1_archive_state('observation', p_observation_id, true, p_reason, p_request_id)
$$;
create function public.restore_observation_v1(p_observation_id uuid, p_reason text, p_request_id uuid)
returns uuid language sql volatile security definer set search_path = '' as $$
  select private.change_v1_archive_state('observation', p_observation_id, false, p_reason, p_request_id)
$$;
create function public.archive_survey_v1(p_survey_id uuid, p_reason text, p_request_id uuid)
returns uuid language sql volatile security definer set search_path = '' as $$
  select private.change_v1_archive_state('survey', p_survey_id, true, p_reason, p_request_id)
$$;
create function public.restore_survey_v1(p_survey_id uuid, p_reason text, p_request_id uuid)
returns uuid language sql volatile security definer set search_path = '' as $$
  select private.change_v1_archive_state('survey', p_survey_id, false, p_reason, p_request_id)
$$;
alter function public.archive_observation_v1(uuid, text, uuid) owner to postgres;
alter function public.restore_observation_v1(uuid, text, uuid) owner to postgres;
alter function public.archive_survey_v1(uuid, text, uuid) owner to postgres;
alter function public.restore_survey_v1(uuid, text, uuid) owner to postgres;
revoke all on function public.archive_observation_v1(uuid, text, uuid),
  public.restore_observation_v1(uuid, text, uuid), public.archive_survey_v1(uuid, text, uuid),
  public.restore_survey_v1(uuid, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.archive_observation_v1(uuid, text, uuid),
  public.restore_observation_v1(uuid, text, uuid), public.archive_survey_v1(uuid, text, uuid),
  public.restore_survey_v1(uuid, text, uuid) to authenticated;

commit;
