-- v1 observation survey correction. No media, Storage, or queue row is copied.
begin;

create table public.observation_survey_change_events (
  id uuid primary key default gen_random_uuid(),
  observation_id uuid not null references public.observations(id) on delete restrict,
  owner_id uuid not null references public.profiles(id) on delete restrict,
  old_survey_id uuid not null references public.surveys(id) on delete restrict,
  new_survey_id uuid not null references public.surveys(id) on delete restrict,
  changed_by uuid not null references public.profiles(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  reason text not null check (char_length(btrim(reason)) between 1 and 2000),
  request_id uuid not null,
  constraint observation_survey_change_distinct check (old_survey_id <> new_survey_id),
  constraint observation_survey_change_request unique (observation_id, request_id)
);
create index observation_survey_change_observation_idx
  on public.observation_survey_change_events(observation_id, changed_at desc);
comment on table public.observation_survey_change_events is
  'Append-only v1 survey membership corrections. The trigger alone inserts rows.';
alter table public.observation_survey_change_events enable row level security;
revoke all on public.observation_survey_change_events from public, anon, authenticated;
grant select on public.observation_survey_change_events to authenticated;
-- Do not inherit v2 Session read membership here: this history contains
-- unreviewed Survey IDs, actor IDs, and free-text reasons from v1.
create policy observation_survey_change_read on public.observation_survey_change_events
  for select to authenticated using (
    exists (
      select 1 from public.observations o
      join public.surveys s on s.id = o.survey_id
      where o.id = observation_id
        and s.authz_version = 1
        and private.current_is_legacy_owner(s.owner_id)
    )
  );

create function private.reject_observation_survey_change_event_mutation()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'observation_survey_history_append_only' using errcode = '42501';
end;
$$;
revoke execute on function private.reject_observation_survey_change_event_mutation()
  from public, anon, authenticated;
create trigger observation_survey_change_events_append_only
  before update or delete on public.observation_survey_change_events
  for each row execute function private.reject_observation_survey_change_event_mutation();

-- A private transaction gate is inserted by the authenticated RPC, checked
-- by both existing BEFORE triggers, then consumed by the AFTER history trigger.
-- An arbitrary client SET of a custom GUC cannot manufacture this authority.
create table private.observation_survey_change_gate (
  observation_id uuid primary key,
  old_survey_id uuid not null,
  new_survey_id uuid not null,
  actor_id uuid not null,
  reason text not null,
  request_id uuid not null
);
revoke all on private.observation_survey_change_gate from public, anon, authenticated;

create function private.observation_survey_gate_matches(
  p_observation_id uuid, p_old_survey_id uuid, p_new_survey_id uuid
) returns boolean language sql volatile security definer set search_path = '' as $$
  select exists (
    select 1 from private.observation_survey_change_gate g
    where g.observation_id = p_observation_id
      and g.old_survey_id = p_old_survey_id
      and g.new_survey_id = p_new_survey_id
      and g.actor_id = auth.uid()
  )
$$;
revoke execute on function private.observation_survey_gate_matches(uuid, uuid, uuid)
  from public, anon, authenticated;

-- Preserve the versioned insert/update authorization from 0012. Survey
-- changes are accepted only while the private gate matches this exact row.
create or replace function private.guard_observation_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_survey public.surveys%rowtype;
  v_identity record;
  v_correction boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_correction := new.survey_id is distinct from old.survey_id;
    if v_correction and not private.observation_survey_gate_matches(
      new.id, old.survey_id, new.survey_id
    ) then
      raise exception 'observations.survey_id cannot be changed' using errcode = '23514';
    end if;
    if new.creator_participant_id <> old.creator_participant_id then
      raise exception 'observation_creator_participant_immutable' using errcode = '23514';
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
    if v_correction then
      raise exception 'v2_survey_correction_unavailable' using errcode = '42501';
    end if;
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

-- Preserve 0017's Site/Location check while allowing only gated movement.
create or replace function public.enforce_observation_consistency()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_survey public.surveys%rowtype;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'observations.owner_id cannot be changed' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and new.survey_id is distinct from old.survey_id
     and not private.observation_survey_gate_matches(new.id, old.survey_id, new.survey_id) then
    raise exception 'observations.survey_id cannot be changed' using errcode = '23514';
  end if;
  select * into strict v_survey from public.surveys where id = new.survey_id;
  if v_survey.authz_version = 1 and v_survey.owner_id <> new.owner_id then
    raise exception 'observation owner must own the legacy survey' using errcode = '23514';
  end if;
  if v_survey.authz_version = 2 and tg_op = 'INSERT' and new.owner_id <> auth.uid() then
    raise exception 'v2 observation legacy owner must be the calling credential'
      using errcode = '23514';
  end if;
  perform private.assert_location_in_site(new.location_id, v_survey.site_id);
  return new;
end;
$$;

create function private.log_observation_survey_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_gate private.observation_survey_change_gate%rowtype;
begin
  if new.survey_id is not distinct from old.survey_id then return new; end if;
  delete from private.observation_survey_change_gate
    where observation_id = new.id and old_survey_id = old.survey_id
      and new_survey_id = new.survey_id and actor_id = auth.uid()
    returning * into v_gate;
  if not found then
    raise exception 'observation_survey_change_gate_missing' using errcode = '42501';
  end if;
  insert into public.observation_survey_change_events
    (observation_id, owner_id, old_survey_id, new_survey_id, changed_by, reason, request_id)
  values (new.id, new.owner_id, old.survey_id, new.survey_id,
          v_gate.actor_id, v_gate.reason, v_gate.request_id);
  return new;
end;
$$;
revoke execute on function private.log_observation_survey_change()
  from public, anon, authenticated;
create trigger observations_log_survey_change
  after update of survey_id on public.observations
  for each row execute function private.log_observation_survey_change();

create function public.correct_observation_survey_v1(
  p_observation_id uuid,
  p_old_survey_id uuid,
  p_new_survey_id uuid,
  p_reason text,
  p_request_id uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_identity record;
  v_observation public.observations%rowtype;
  v_old public.surveys%rowtype;
  v_new public.surveys%rowtype;
  v_event public.observation_survey_change_events%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_location public.locations%rowtype;
begin
  if p_observation_id is null or p_old_survey_id is null or p_new_survey_id is null
     or p_request_id is null or p_old_survey_id = p_new_survey_id then
    raise exception 'survey_correction_invalid_request' using errcode = '22023';
  end if;
  if char_length(v_reason) not between 1 and 2000 then
    raise exception 'survey_correction_reason_required' using errcode = '22023';
  end if;
  select * into strict v_identity from private.current_identity();
  if v_identity.auth_kind <> 'permanent' or v_identity.current_kind <> 'account' then
    raise exception 'permanent_account_required' using errcode = '42501';
  end if;
  -- Return only a matching earlier attempt. Its id is the stable receipt.
  select * into v_event from public.observation_survey_change_events
    where observation_id = p_observation_id and request_id = p_request_id;
  if found then
    if v_event.changed_by <> auth.uid() then
      raise exception 'observation_not_found' using errcode = 'P0002';
    end if;
    if v_event.old_survey_id = p_old_survey_id
       and v_event.new_survey_id = p_new_survey_id and v_event.reason = v_reason then
      return v_event.id;
    end if;
    raise exception 'survey_correction_request_conflict' using errcode = '23505';
  end if;

  -- All Survey locks use UUID order. Cutover/archive and other corrections
  -- cannot change their version or archive state before this transaction ends.
  perform 1 from public.surveys
    where id in (p_old_survey_id, p_new_survey_id)
    order by id for update;
  select * into v_observation from public.observations
    where id = p_observation_id for update;
  if not found or v_observation.owner_id <> auth.uid() then
    raise exception 'observation_not_found' using errcode = 'P0002';
  end if;
  -- A concurrent identical request may have completed while locks were held.
  select * into v_event from public.observation_survey_change_events
    where observation_id = p_observation_id and request_id = p_request_id;
  if found then
    if v_event.changed_by = auth.uid()
       and v_event.old_survey_id = p_old_survey_id
       and v_event.new_survey_id = p_new_survey_id and v_event.reason = v_reason then
      return v_event.id;
    end if;
    raise exception 'survey_correction_request_conflict' using errcode = '23505';
  end if;
  if v_observation.survey_id <> p_old_survey_id then
    raise exception 'survey_correction_source_changed' using errcode = '23514';
  end if;
  select * into v_old from public.surveys where id = p_old_survey_id;
  select * into v_new from public.surveys where id = p_new_survey_id;
  if v_old.id is null or v_new.id is null
     or v_old.owner_id <> auth.uid() or v_new.owner_id <> auth.uid()
     or v_old.owner_id <> v_observation.owner_id
     or v_old.authz_version <> 1 or v_new.authz_version <> 1
     or v_old.archived_at is not null or v_new.archived_at is not null
     or v_observation.archived_at is not null
     or not private.current_is_legacy_owner(v_old.owner_id)
     or not private.current_is_legacy_owner(v_new.owner_id) then
    raise exception 'survey_correction_unavailable' using errcode = '42501';
  end if;
  -- Site archive and Location edits take the Site lock. Lock both Sites
  -- before checking their current archive and place state.
  perform 1 from public.sites where id in (v_old.site_id, v_new.site_id)
    order by id for update;
  if exists (
    select 1 from public.sites s
    where s.id in (v_old.site_id, v_new.site_id) and s.archived_at is not null
  ) then
    raise exception 'survey_correction_archived_site' using errcode = '23514';
  end if;
  if v_observation.location_id is not null then
    select * into v_location from public.locations
      where id = v_observation.location_id for update;
    if v_location.id is null or v_location.site_id <> v_new.site_id
       or v_location.archived_at is not null then
      raise exception 'survey_correction_location_site_mismatch'
        using errcode = '23514',
              hint = 'Correct the observation location separately before moving surveys.';
    end if;
  end if;
  insert into private.observation_survey_change_gate
    (observation_id, old_survey_id, new_survey_id, actor_id, reason, request_id)
  values (p_observation_id, p_old_survey_id, p_new_survey_id,
          auth.uid(), v_reason, p_request_id);
  update public.observations set survey_id = p_new_survey_id
    where id = p_observation_id;
  if not found or exists (
    select 1 from private.observation_survey_change_gate
    where observation_id = p_observation_id
  ) then
    raise exception 'survey_correction_history_missing' using errcode = '23514';
  end if;
  select * into strict v_event from public.observation_survey_change_events
    where observation_id = p_observation_id and request_id = p_request_id;
  return v_event.id;
end;
$$;
revoke execute on function public.correct_observation_survey_v1(uuid, uuid, uuid, text, uuid)
  from public, anon;
grant execute on function public.correct_observation_survey_v1(uuid, uuid, uuid, text, uuid)
  to authenticated;

-- Only the owner of this synced v1 observation can list active v1 targets.
-- v2 Site names have already passed the Site cutover review.
create function public.list_v1_observation_survey_targets(p_observation_id uuid)
returns table (
  survey_id uuid, site_id uuid, site_name text,
  started_at timestamptz, time_zone text
) language plpgsql stable security definer set search_path = '' as $$
declare v_identity record; v_observation public.observations%rowtype;
begin
  select * into strict v_identity from private.current_identity();
  if v_identity.auth_kind <> 'permanent' or v_identity.current_kind <> 'account' then
    raise exception 'permanent_account_required' using errcode = '42501';
  end if;
  select * into v_observation from public.observations where id = p_observation_id;
  if not found or v_observation.owner_id <> auth.uid()
     or v_observation.archived_at is not null
     or not exists (
       select 1 from public.surveys source
       join public.sites source_site on source_site.id = source.site_id
       where source.id = v_observation.survey_id
         and source.authz_version = 1 and source.archived_at is null
         and source_site.archived_at is null
         and private.current_is_legacy_owner(source.owner_id)
     ) then
    raise exception 'observation_not_found' using errcode = 'P0002';
  end if;
  return query
    select s.id, s.site_id, site.name, s.started_at, s.time_zone
    from public.surveys s
    join public.sites site on site.id = s.site_id
    left join public.locations l on l.id = v_observation.location_id
    where s.id <> v_observation.survey_id
      and s.authz_version = 1 and s.archived_at is null
      and s.owner_id = auth.uid() and private.current_is_legacy_owner(s.owner_id)
      and site.archived_at is null
      and (v_observation.location_id is null
        or (l.site_id = s.site_id and l.archived_at is null))
    order by s.started_at desc, s.id;
end;
$$;
revoke execute on function public.list_v1_observation_survey_targets(uuid)
  from public, anon;
grant execute on function public.list_v1_observation_survey_targets(uuid)
  to authenticated;

commit;
