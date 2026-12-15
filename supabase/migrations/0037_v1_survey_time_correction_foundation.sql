-- UX-B1a: additive ended-v1 interval review/correction. No UX-B1b write cutover.
begin;

create table public.survey_time_change_events (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys(id) on delete restrict,
  old_started_at timestamptz not null,
  new_started_at timestamptz not null,
  old_ended_at timestamptz not null,
  new_ended_at timestamptz not null,
  changed_by uuid not null references public.profiles(id) on delete restrict,
  actor_participant_id uuid not null references public.participants(id) on delete restrict,
  actor_binding_id uuid not null references public.participant_auth_bindings(id) on delete restrict,
  changed_at timestamptz not null default clock_timestamp(),
  reason text not null check (
    char_length(reason) between 1 and 2000
    and reason = regexp_replace(reason, '^[[:space:]]+|[[:space:]]+$', '', 'g')
  ),
  request_id uuid not null unique,
  outside_observation_count bigint not null check (outside_observation_count >= 0),
  conflict_confirmation_required boolean not null,
  -- Retained successful request context for exact replay, not provenance itself.
  review_receipt text not null check (review_receipt ~ '^[0-9a-f]{64}$'),
  check (isfinite(new_started_at) and isfinite(new_ended_at)
    and new_ended_at >= new_started_at),
  check (new_started_at <> old_started_at or new_ended_at <> old_ended_at),
  check (conflict_confirmation_required = (outside_observation_count > 0))
);
create index survey_time_change_survey_idx
  on public.survey_time_change_events(survey_id, changed_at desc);
comment on table public.survey_time_change_events is
  'Append-only v1 Survey interval correction provenance and exact successful request receipts. UX-B1a does not restrict legacy bare interval writes.';
alter table public.survey_time_change_events owner to postgres;
alter table public.survey_time_change_events enable row level security;
revoke all on public.survey_time_change_events from public, anon, authenticated, service_role;
grant select on public.survey_time_change_events to authenticated;
create policy survey_time_change_read on public.survey_time_change_events
  for select to authenticated using (exists (
    select 1 from public.surveys s where s.id = survey_time_change_events.survey_id
      and s.authz_version = 1 and private.current_is_legacy_owner(s.owner_id)
  ));

create function private.reject_survey_time_change_event_mutation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'survey_time_history_append_only' using errcode = '42501';
end;
$$;
alter function private.reject_survey_time_change_event_mutation() owner to postgres;
revoke all on function private.reject_survey_time_change_event_mutation()
  from public, anon, authenticated, service_role;
create trigger survey_time_change_events_append_only
  before update or delete on public.survey_time_change_events
  for each row execute function private.reject_survey_time_change_event_mutation();

-- A closed server secret makes review values opaque and unforgeable by clients.
-- No review rows accumulate and review performs no domain/table mutation.
create table private.survey_time_review_key (
  singleton boolean primary key default true check (singleton),
  secret bytea not null check (octet_length(secret) = 32)
);
alter table private.survey_time_review_key owner to postgres;
alter table private.survey_time_review_key enable row level security;
revoke all on private.survey_time_review_key from public, anon, authenticated, service_role;
insert into private.survey_time_review_key(secret) values (extensions.gen_random_bytes(32));

-- Shared authorization/serialization, in the existing Survey -> Site ->
-- canonical identity order. Site archive is deliberately NOT an eligibility test.
create function private.lock_v1_survey_time_scope(p_survey_id uuid)
returns public.surveys language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_survey public.surveys%rowtype;
  v_actor record;
begin
  -- A fixed repeatable-read snapshot cannot see a child committed while waiting
  -- on an unchanged parent row. PostgREST's READ COMMITTED is required here.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'survey_time_read_committed_required' using errcode = '25001';
  end if;
  begin
    v_survey := private.lock_survey_scope(p_survey_id);
  exception when no_data_found then
    raise exception 'survey_time_unavailable' using errcode = '42501';
  end;
  if not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'survey_time_unavailable' using errcode = '42501';
  end if;
  if v_survey.authz_version <> 1 then
    raise exception 'survey_time_v1_required' using errcode = '42501';
  end if;
  perform private.lock_site_authority_scope(v_survey.site_id);
  select * into strict v_actor from private.current_identity();
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
    where p.id = v_actor.participant_id and b.id = v_actor.binding_id
      and b.revoked_at is null for share of p, b, u;
  if not found or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'survey_time_unavailable' using errcode = '42501';
  end if;
  return v_survey;
end;
$$;
alter function private.lock_v1_survey_time_scope(uuid) owner to postgres;
revoke all on function private.lock_v1_survey_time_scope(uuid)
  from public, anon, authenticated, service_role;

create function private.validate_v1_survey_time_proposal(
  p_survey public.surveys, p_started_at timestamptz, p_ended_at timestamptz
) returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_survey.archived_at is not null or p_survey.ended_at is null then
    raise exception 'survey_time_ended_active_required' using errcode = '23514';
  end if;
  if p_started_at is null or p_ended_at is null
    or not isfinite(p_started_at) or not isfinite(p_ended_at)
    or p_ended_at < p_started_at
    or (p_started_at = p_survey.started_at and p_ended_at = p_survey.ended_at) then
    raise exception 'survey_time_invalid_interval' using errcode = '22023';
  end if;
end;
$$;
alter function private.validate_v1_survey_time_proposal(public.surveys, timestamptz, timestamptz) owner to postgres;
revoke all on function private.validate_v1_survey_time_proposal(public.surveys, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;

-- Called only after the Survey scope lock; no descendant row locks. VOLATILE
-- statements obtain post-wait snapshots at READ COMMITTED. xmin + ctid detects
-- change-and-back, including same-transaction ABA; unrelated edits may
-- conservatively require re-review. UTC makes receipts independent of display TZ.
create function private.v1_survey_time_review_state(
  p_survey public.surveys, p_started_at timestamptz, p_ended_at timestamptz, p_request_id uuid
) returns table(review_receipt text, outside_observation_count bigint)
language plpgsql volatile security invoker set search_path = '' set timezone = 'UTC' as $$
declare
  v_actor record;
  v_children jsonb;
  v_state jsonb;
  v_version jsonb;
begin
  select * into strict v_actor from private.current_identity();
  select jsonb_build_array(s.xmin::text, s.ctid::text) into strict v_version
    from public.surveys s where s.id = p_survey.id;
  select coalesce(jsonb_agg(jsonb_build_array(
      o.id, o.survey_id, o.observed_at, o.archived_at, o.xmin::text, o.ctid::text)
      order by o.id), '[]'::jsonb),
    count(*) filter (where o.observed_at < p_started_at or o.observed_at > p_ended_at)
  into v_children, outside_observation_count
  from public.observations o where o.survey_id = p_survey.id;
  v_state := jsonb_build_array('survey-time-review-v1',
    to_jsonb(p_survey), v_version, auth.uid(), to_jsonb(v_actor),
    p_started_at, p_ended_at, p_request_id, v_children);
  select encode(extensions.hmac(convert_to(v_state::text, 'UTF8'), k.secret, 'sha256'), 'hex')
    into strict review_receipt from private.survey_time_review_key k where k.singleton;
  return next;
end;
$$;
alter function private.v1_survey_time_review_state(public.surveys, timestamptz, timestamptz, uuid) owner to postgres;
revoke all on function private.v1_survey_time_review_state(public.surveys, timestamptz, timestamptz, uuid)
  from public, anon, authenticated, service_role;

create function public.review_survey_time_v1(
  p_survey_id uuid, p_started_at timestamptz, p_ended_at timestamptz, p_request_id uuid
) returns table(review_receipt text, outside_observation_count bigint, confirmation_required boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare v_survey public.surveys%rowtype;
begin
  if p_survey_id is null or p_request_id is null then
    raise exception 'survey_time_invalid_request' using errcode = '22023';
  end if;
  v_survey := private.lock_v1_survey_time_scope(p_survey_id);
  perform private.validate_v1_survey_time_proposal(v_survey, p_started_at, p_ended_at);
  return query select r.review_receipt, r.outside_observation_count,
    r.outside_observation_count > 0
    from private.v1_survey_time_review_state(v_survey, p_started_at, p_ended_at, p_request_id) r;
exception when lock_not_available or deadlock_detected then
  raise exception 'survey_time_re_review_required' using errcode = '23514';
end;
$$;
alter function public.review_survey_time_v1(uuid, timestamptz, timestamptz, uuid) owner to postgres;
revoke all on function public.review_survey_time_v1(uuid, timestamptz, timestamptz, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.review_survey_time_v1(uuid, timestamptz, timestamptz, uuid) to authenticated;

create function public.correct_survey_time_v1(
  p_survey_id uuid, p_started_at timestamptz, p_ended_at timestamptz,
  p_reason text, p_request_id uuid, p_review_receipt text, p_confirm_outside_window boolean
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  v_survey public.surveys%rowtype;
  v_result public.surveys%rowtype;
  v_expected public.surveys%rowtype;
  v_actor record;
  v_review record;
  v_event public.survey_time_change_events%rowtype;
  v_reason text := regexp_replace(coalesce(p_reason, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g');
begin
  if p_survey_id is null or p_request_id is null or p_confirm_outside_window is null then
    raise exception 'survey_time_invalid_request' using errcode = '22023';
  end if;
  if char_length(v_reason) not between 1 and 2000 then
    raise exception 'survey_time_reason_required' using errcode = '22023';
  end if;
  v_survey := private.lock_v1_survey_time_scope(p_survey_id);
  -- Same scope -> identity -> logical request order as 0035; no child locks.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request_id::text, 0));
  if not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'survey_time_unavailable' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  select * into v_event from public.survey_time_change_events where request_id = p_request_id;
  if found then
    if v_event.changed_by <> auth.uid() then
      raise exception 'survey_time_unavailable' using errcode = '42501';
    end if;
    -- Replay uses the successful old context retained in the original receipt,
    -- not a fresh review of an already-corrected row. Current v1 authority above
    -- remains mandatory even after later correction/archive/cutover attempts.
    if v_event.survey_id = p_survey_id and v_event.new_started_at = p_started_at
      and v_event.new_ended_at = p_ended_at and v_event.reason = v_reason
      and v_event.review_receipt = p_review_receipt then
      return v_event.id;
    end if;
    raise exception 'survey_time_request_conflict' using errcode = '23505';
  end if;
  if v_survey.archived_at is not null or v_survey.ended_at is null then
    raise exception 'survey_time_ended_active_required' using errcode = '23514';
  end if;
  select * into strict v_review from private.v1_survey_time_review_state(
    v_survey, p_started_at, p_ended_at, p_request_id);
  if p_review_receipt is distinct from v_review.review_receipt then
    raise exception 'survey_time_re_review_required' using errcode = '23514';
  end if;
  -- Compare first: a competing correction to the same proposal is stale review,
  -- rather than an unchanged-proposal validation error.
  perform private.validate_v1_survey_time_proposal(v_survey, p_started_at, p_ended_at);
  if v_review.outside_observation_count > 0 and not p_confirm_outside_window then
    raise exception 'survey_time_confirmation_required' using errcode = '23514';
  end if;
  update public.surveys set started_at = p_started_at, ended_at = p_ended_at
    where id = p_survey_id returning * into strict v_result;
  v_expected := v_survey;
  v_expected.started_at := p_started_at;
  v_expected.ended_at := p_ended_at;
  v_expected.updated_at := transaction_timestamp();
  if v_result is distinct from v_expected then
    raise exception 'survey_time_fields_immutable' using errcode = '42501';
  end if;
  insert into public.survey_time_change_events
    (survey_id, old_started_at, new_started_at, old_ended_at, new_ended_at,
     changed_by, actor_participant_id, actor_binding_id, reason, request_id,
     outside_observation_count, conflict_confirmation_required, review_receipt)
  values (p_survey_id, v_survey.started_at, p_started_at, v_survey.ended_at, p_ended_at,
    auth.uid(), v_actor.participant_id, v_actor.binding_id, v_reason, p_request_id,
    v_review.outside_observation_count, v_review.outside_observation_count > 0, p_review_receipt)
  returning id into v_event.id;
  return v_event.id;
exception when lock_not_available or deadlock_detected then
  raise exception 'survey_time_re_review_required' using errcode = '23514';
end;
$$;
alter function public.correct_survey_time_v1(uuid, timestamptz, timestamptz, text, uuid, text, boolean) owner to postgres;
revoke all on function public.correct_survey_time_v1(uuid, timestamptz, timestamptz, text, uuid, text, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.correct_survey_time_v1(uuid, timestamptz, timestamptz, text, uuid, text, boolean) to authenticated;

commit;
