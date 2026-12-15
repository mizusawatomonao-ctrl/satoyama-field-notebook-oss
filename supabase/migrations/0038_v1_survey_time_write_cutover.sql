-- UX-B1b: ended-v1 Survey intervals require the reviewed correction RPC.
begin;

-- Ephemeral authority, separate from append-only request receipts/provenance.
create table private.v1_survey_time_transition_gate (
  transaction_id xid8 not null default pg_catalog.pg_current_xact_id(),
  survey_id uuid not null,
  actor_id uuid not null,
  old_started_at timestamptz not null,
  old_ended_at timestamptz not null,
  new_started_at timestamptz not null,
  new_ended_at timestamptz not null,
  request_id uuid not null,
  primary key (transaction_id, survey_id),
  unique (transaction_id, request_id),
  check (isfinite(new_started_at) and isfinite(new_ended_at)
    and new_ended_at >= new_started_at),
  check (old_started_at <> new_started_at or old_ended_at <> new_ended_at)
);
alter table private.v1_survey_time_transition_gate owner to postgres;
alter table private.v1_survey_time_transition_gate enable row level security;
revoke all on private.v1_survey_time_transition_gate from public, anon, authenticated, service_role;
comment on table private.v1_survey_time_transition_gate is
  'Private single-use exact Survey/actor/interval/transaction authority linked to the reviewed logical request. Not history or a client API.';

create function private.guard_v1_survey_time_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_expected public.surveys%rowtype;
  v_consumed boolean := false;
begin
  -- Inspect OLD so an authorization cutover cannot smuggle a v1 time edit.
  -- Existing v2 lifecycle/projection guards remain the only v2 authorities.
  if old.authz_version <> 1 then return new; end if;
  if old.ended_at is null and new.ended_at is null then return new; end if;
  if new.started_at is not distinct from old.started_at
    and new.ended_at is not distinct from old.ended_at then return new; end if;
  if old.ended_at is not null and new.ended_at is null then
    raise exception 'survey_time_reopen_forbidden' using errcode = '42501';
  end if;

  -- Full typed-row comparison automatically covers future columns. Only the
  -- normal initial close or exact interval correction plus set_updated_at is valid.
  v_expected := old;
  v_expected.ended_at := new.ended_at;
  v_expected.updated_at := pg_catalog.transaction_timestamp();
  if old.ended_at is not null then
    v_expected.started_at := new.started_at;
  end if;
  if new is distinct from v_expected then
    raise exception 'survey_time_fields_immutable' using errcode = '42501';
  end if;
  -- NULL -> timestamp is the ordinary v1 close, with no gate or correction event.
  if old.ended_at is null then return new; end if;

  delete from private.v1_survey_time_transition_gate g
    where g.transaction_id = pg_catalog.pg_current_xact_id()
      and g.survey_id = old.id and g.actor_id = auth.uid()
      and g.old_started_at = old.started_at and g.old_ended_at = old.ended_at
      and g.new_started_at = new.started_at and g.new_ended_at = new.ended_at
    returning true into v_consumed;
  if not coalesce(v_consumed, false) then
    raise exception 'survey_time_correction_rpc_required' using errcode = '42501';
  end if;
  return new;
end;
$$;
alter function private.guard_v1_survey_time_mutation() owner to postgres;
revoke all on function private.guard_v1_survey_time_mutation()
  from public, anon, authenticated, service_role;

-- Catalog order is regression-tested: authorization, projection, Site and
-- consistency guards, set_updated_at, 0036 archive guard, then this final guard.
-- Future BEFORE row mutators must sort before both final structural guards.
create trigger surveys_zzz_guard_v1_time
  before update on public.surveys
  for each row execute function private.guard_v1_survey_time_mutation();

comment on table public.survey_time_change_events is
  'Append-only v1 Survey interval correction provenance and exact successful request receipts. Migration 0038 requires the reviewed RPC for ended-v1 interval changes.';

-- Preserve 0037 authorization, Survey -> Site -> identity -> request locking,
-- HMAC review, replay, validation and post-UPDATE shape checks. Only add the
-- exact-operation gate immediately before UPDATE; replay returns before it.
create or replace function public.correct_survey_time_v1(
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
  insert into private.v1_survey_time_transition_gate
    (survey_id, actor_id, old_started_at, old_ended_at, new_started_at, new_ended_at, request_id)
  values (p_survey_id, auth.uid(), v_survey.started_at, v_survey.ended_at,
    p_started_at, p_ended_at, p_request_id);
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
