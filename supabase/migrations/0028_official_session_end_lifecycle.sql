-- S2.5b-E: official write-close and evidence-backed actual field finish.
alter type public.security_audit_action add value if not exists 'official_session_ended';
alter type public.security_audit_action add value if not exists 'official_session_field_end_corrected';

begin;

alter table public.surveys
  add column field_ended_at timestamptz,
  add column field_end_version bigint not null default 0,
  add constraint surveys_field_end_version_nonnegative check (field_end_version >= 0);

alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled', 'participant_provisioned') and target_type::text = 'participant')
  or (action::text in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type::text = 'auth_binding')
  or (action::text in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type::text = 'global_administrator')
  or (action::text in ('program_created', 'program_archived') and target_type::text = 'program')
  or (action::text in ('program_leader_granted', 'program_leader_revoked') and target_type::text = 'program_role')
  or (action::text in ('survey_authz_upgraded', 'official_survey_created', 'official_session_ended', 'official_session_field_end_corrected') and target_type::text = 'survey')
  or (action::text in ('site_authz_upgraded', 'site_archived') and target_type::text = 'site')
);

create table public.session_lifecycle_events (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys(id) on delete restrict,
  action text not null check (action in ('ended', 'field_end_corrected')),
  operation_id uuid not null unique,
  actor_participant_id uuid not null references public.participants(id) on delete restrict,
  requested_field_end_mode text,
  requested_field_ended_at timestamptz,
  field_ended_at timestamptz,
  field_end_unknown_reason text,
  ended_at timestamptz,
  expected_field_end_version bigint,
  field_end_version bigint not null check (field_end_version > 0),
  old_field_end_mode text check (old_field_end_mode in ('known', 'unknown')),
  old_field_ended_at timestamptz,
  correction_source text,
  reason text not null check (btrim(reason) <> ''),
  occurred_at timestamptz not null,
  correlation_id uuid not null,
  result jsonb not null,
  constraint session_lifecycle_event_shape check (
    (action = 'ended' and requested_field_end_mode is not null
      and requested_field_end_mode in ('known','unknown')
      and ended_at is not null and expected_field_end_version is null
      and field_end_version = 1 and correction_source is null
      and old_field_end_mode is null
      and ((requested_field_end_mode = 'known' and requested_field_ended_at is not null
         and field_ended_at = requested_field_ended_at and field_end_unknown_reason is null)
        or (requested_field_end_mode = 'unknown' and requested_field_ended_at is null
         and field_ended_at is null and nullif(btrim(field_end_unknown_reason), '') is not null)))
    or (action = 'field_end_corrected' and requested_field_end_mode is null
      and requested_field_ended_at is not null and field_ended_at = requested_field_ended_at
      and field_end_unknown_reason is null and ended_at is not null
      and expected_field_end_version is not null
      and field_end_version = expected_field_end_version + 1
      and old_field_end_mode is not null
      and ((old_field_end_mode = 'known' and old_field_ended_at is not null)
        or (old_field_end_mode = 'unknown' and old_field_ended_at is null))
      and nullif(btrim(correction_source), '') is not null)
  ),
  constraint session_lifecycle_correlation_matches_operation check (correlation_id = operation_id)
);
create index session_lifecycle_events_survey_order on public.session_lifecycle_events(survey_id, field_end_version);
alter table public.session_lifecycle_events enable row level security;
revoke all on public.session_lifecycle_events from public, anon, authenticated;

create function private.reject_session_lifecycle_mutation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'session_lifecycle_event_is_immutable' using errcode = '42501';
end;
$$;
revoke execute on function private.reject_session_lifecycle_mutation() from public, anon, authenticated;
create trigger session_lifecycle_events_immutable before update or delete
  on public.session_lifecycle_events for each row
  execute function private.reject_session_lifecycle_mutation();

create function private.is_effective_program_leader_at(
  p_program_id uuid, p_participant_id uuid, p_at timestamptz
) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.program_roles pr
    where pr.program_id = p_program_id and pr.participant_id = p_participant_id
      and pr.role = 'leader' and pr.revoked_at is null
      and pr.valid_from <= p_at and (pr.valid_until is null or p_at < pr.valid_until)
      and private.participant_is_program_leader_eligible(pr.participant_id)
  )
$$;
revoke execute on function private.is_effective_program_leader_at(uuid,uuid,timestamptz)
  from public, anon, authenticated;

-- A normal one-way close neither enters nor reopens a Site. Keep the Site
-- lock for insertion, movement and attempted reopen only.
create or replace function private.guard_survey_site_lifecycle()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_site public.sites%rowtype;
begin
  if tg_op = 'UPDATE' and new.site_id is not distinct from old.site_id
    and not (new.ended_at is null and new.archived_at is null
      and (old.ended_at is not null or old.archived_at is not null)) then
    return new;
  end if;
  begin v_site := private.lock_site_authority_scope(new.site_id);
  exception when no_data_found then
    raise exception 'site_unavailable' using errcode = '23503';
  end;
  if v_site.owner_id is distinct from new.owner_id
    or v_site.owner_id is distinct from auth.uid() then return new; end if;
  if v_site.archived_at is null then return new; end if;
  if tg_op = 'INSERT' or new.site_id is distinct from old.site_id
    or (new.ended_at is null and new.archived_at is null
      and (old.ended_at is not null or old.archived_at is not null)) then
    raise exception 'archived_site_unavailable' using errcode = '23514';
  end if;
  return new;
end;
$$;

-- The invoker trigger sees the SECURITY DEFINER RPC's execution identity.
-- Custom GUCs are caller-forgeable, so the marker alone never authorizes.
create function private.guard_official_survey_end_projection()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare v_end_owner name; v_correction_owner name;
begin
  if old.authz_version = 1 then
    -- Legacy owners retain their v1 ended_at path, but E provenance must
    -- never be client-controlled or carried into an authorization cutover.
    if new.field_ended_at is distinct from old.field_ended_at
      or new.field_end_version is distinct from old.field_end_version
      or (new.authz_version = 2 and
        (new.ended_at is distinct from old.ended_at
          or new.field_ended_at is not null or new.field_end_version <> 0)) then
      raise exception 'official_session_end_rpc_required' using errcode = '42501';
    end if;
    return new;
  end if;
  if old.authz_version <> 2 or
    (new.ended_at is not distinct from old.ended_at
      and new.field_ended_at is not distinct from old.field_ended_at
      and new.field_end_version = old.field_end_version) then
    return new;
  end if;
  select pg_catalog.pg_get_userbyid(p.proowner) into v_end_owner from pg_catalog.pg_proc p
    where p.oid = 'public.end_official_survey(uuid,text,timestamptz,text,text,uuid)'::regprocedure;
  select pg_catalog.pg_get_userbyid(p.proowner) into v_correction_owner from pg_catalog.pg_proc p
    where p.oid = 'public.correct_official_survey_field_end(uuid,bigint,timestamptz,text,text,uuid)'::regprocedure;
  if new.ended_at is distinct from old.ended_at then
    if current_setting('satoyama.official_session_end', true) <> 'on'
      or current_user <> v_end_owner or old.ended_at is not null
      or new.ended_at is null or new.field_end_version <> 1
      or old.field_end_version <> 0 then
      raise exception 'official_session_end_rpc_required' using errcode = '42501';
    end if;
  elsif current_setting('satoyama.official_session_field_end_correction', true) <> 'on'
    or current_user <> v_correction_owner or old.ended_at is null
    or new.field_end_version <> old.field_end_version + 1
    or new.field_ended_at is null then
    raise exception 'official_session_field_end_correction_rpc_required' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_official_survey_end_projection() from public, anon, authenticated;
create trigger surveys_00a_guard_end_projection before update of authz_version, ended_at, field_ended_at, field_end_version
  on public.surveys for each row execute function private.guard_official_survey_end_projection();

-- Shared existing-Session lock order. The first identity lookup only fails
-- closed; the decision uses a second lookup and a wall clock after all waits.
create function private.lock_official_end_scope(p_survey_id uuid)
returns table (survey public.surveys, participant_id uuid, binding_id uuid, binding_epoch bigint)
language plpgsql volatile security definer set search_path = '' as $$
declare v_initial record; v_actor record; v_survey public.surveys%rowtype;
  v_program public.programs%rowtype; v_at timestamptz;
begin
  begin
    select * into strict v_initial from private.current_identity();
    v_survey := private.lock_survey_scope(p_survey_id);
    if v_survey.authz_version <> 2 or v_survey.program_id is null then
      raise exception 'unavailable';
    end if;
    select * into v_program from public.programs where id = v_survey.program_id for update;
    if not found then raise exception 'unavailable'; end if;
    perform 1 from public.participants p
      join public.participant_auth_bindings b on b.participant_id = p.id
      join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
      where p.id = v_initial.participant_id and b.id = v_initial.binding_id
        and b.revoked_at is null for share of p,b,u;
    if not found then raise exception 'unavailable'; end if;
    select * into strict v_actor from private.current_identity();
    v_at := clock_timestamp();
    if v_actor.participant_id <> v_initial.participant_id
      or v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
      or not private.is_effective_program_leader_at(
        v_survey.program_id, v_actor.participant_id, v_at) then
      raise exception 'unavailable';
    end if;
  exception when others then
    raise exception 'official_session_end_unavailable' using errcode = '42501';
  end;
  return query select v_survey, v_actor.participant_id, v_actor.binding_id, v_actor.binding_epoch;
end;
$$;
revoke execute on function private.lock_official_end_scope(uuid) from public, anon, authenticated;

create function public.end_official_survey(
  p_survey_id uuid, p_field_end_mode text, p_field_ended_at timestamptz,
  p_field_end_unknown_reason text, p_reason text, p_operation_id uuid
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_scope record; v_survey public.surveys%rowtype; v_actor record;
  v_event public.session_lifecycle_events%rowtype;
  v_authorized_at timestamptz; v_close timestamptz;
  v_reason text := btrim(p_reason); v_unknown text := btrim(p_field_end_unknown_reason);
  v_result jsonb; v_event_id uuid;
begin
  if p_operation_id is null then
    raise exception 'official_session_operation_id_required' using errcode = '22023';
  end if;
  begin
    select * into strict v_scope from private.lock_official_end_scope(p_survey_id);
  exception when others then
    raise exception 'official_session_end_unavailable' using errcode = '42501';
  end;
  v_survey := v_scope.survey;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_operation_id::text, 0));
  begin
    select * into strict v_actor from private.current_identity();
  exception when others then
    raise exception 'official_session_end_unavailable' using errcode = '42501';
  end;
  v_authorized_at := clock_timestamp();
  if v_actor.participant_id <> v_scope.participant_id
    or v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
    or not private.is_effective_program_leader_at(
      v_survey.program_id, v_actor.participant_id, v_authorized_at) then
    raise exception 'official_session_end_unavailable' using errcode = '42501';
  end if;
  select * into v_event from public.session_lifecycle_events where operation_id = p_operation_id;
  if found then
    if v_event.action <> 'ended' or v_event.survey_id <> p_survey_id
      or v_event.actor_participant_id <> v_actor.participant_id
      or v_event.requested_field_end_mode is distinct from p_field_end_mode
      or v_event.requested_field_ended_at is distinct from p_field_ended_at
      or v_event.field_ended_at is distinct from p_field_ended_at
      or (p_field_end_mode = 'known' and p_field_end_unknown_reason is not null)
      or v_event.field_end_unknown_reason is distinct from
        (case when p_field_end_mode = 'unknown' then v_unknown else null end)
      or v_event.reason is distinct from v_reason then
      raise exception 'operation_id_reuse_conflict' using errcode = '22023';
    end if;
    return v_event.result;
  end if;
  if v_survey.ended_at is not null then
    raise exception 'session_already_ended' using errcode = '23514';
  end if;
  if v_survey.archived_at is not null then
    raise exception 'session_not_endable' using errcode = '23514';
  end if;
  if v_reason is null or v_reason = '' then
    raise exception 'official_session_end_reason_required' using errcode = '22023';
  end if;
  if p_field_end_mode = 'known' then
    if p_field_ended_at is null or p_field_end_unknown_reason is not null then
      raise exception 'field_end_known_shape_invalid' using errcode = '22023';
    end if;
    if p_field_ended_at < v_survey.started_at then
      raise exception 'field_end_before_start' using errcode = '22023';
    end if;
  elsif p_field_end_mode = 'unknown' then
    if p_field_ended_at is not null or v_unknown is null or v_unknown = '' then
      raise exception 'field_end_unknown_shape_invalid' using errcode = '22023';
    end if;
  else
    raise exception 'field_end_mode_invalid' using errcode = '22023';
  end if;
  -- One authoritative close sample, after waits, reauthorization and replay
  -- inspection. Recheck time-limited leadership at the close instant itself.
  v_close := clock_timestamp();
  if not private.is_effective_program_leader_at(
    v_survey.program_id, v_actor.participant_id, v_close) then
    raise exception 'official_session_end_unavailable' using errcode = '42501';
  end if;
  if p_field_end_mode = 'known' and p_field_ended_at > v_close then
    raise exception 'field_end_after_close' using errcode = '22023';
  end if;
  perform pg_catalog.set_config('satoyama.official_session_end','on',true);
  update public.surveys set ended_at = v_close,
    field_ended_at = p_field_ended_at, field_end_version = 1
    where id = p_survey_id;
  perform pg_catalog.set_config('satoyama.official_session_end','',true);
  v_event_id := gen_random_uuid();
  v_result := jsonb_build_object('survey_id',p_survey_id,'field_end_mode',p_field_end_mode,
    'field_ended_at',p_field_ended_at,'ended_at',v_close,
    'lifecycle_event_id',v_event_id,'operation_id',p_operation_id);
  insert into public.session_lifecycle_events (
    id,survey_id,action,operation_id,actor_participant_id,requested_field_end_mode,
    requested_field_ended_at,field_ended_at,field_end_unknown_reason,ended_at,
    field_end_version,reason,occurred_at,correlation_id,result
  ) values (
    v_event_id,p_survey_id,'ended',p_operation_id,v_actor.participant_id,p_field_end_mode,
    p_field_ended_at,p_field_ended_at,
    case when p_field_end_mode = 'unknown' then v_unknown else null end,
    v_close,1,v_reason,v_close,p_operation_id,v_result
  );
  perform private.insert_security_audit('official_session_ended','participant',
    v_actor.participant_id,auth.uid(),v_actor.binding_id,v_actor.binding_epoch,
    'survey',p_survey_id,v_reason,p_operation_id);
  return v_result;
end;
$$;
revoke execute on function public.end_official_survey(uuid,text,timestamptz,text,text,uuid)
  from public, anon;
grant execute on function public.end_official_survey(uuid,text,timestamptz,text,text,uuid)
  to authenticated;

create function public.correct_official_survey_field_end(
  p_survey_id uuid, p_expected_field_end_version bigint, p_field_ended_at timestamptz,
  p_source text, p_reason text, p_operation_id uuid
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_scope record; v_survey public.surveys%rowtype; v_actor record;
  v_event public.session_lifecycle_events%rowtype; v_at timestamptz;
  v_source text := btrim(p_source); v_reason text := btrim(p_reason);
  v_result jsonb; v_event_id uuid;
begin
  if p_operation_id is null then
    raise exception 'official_session_operation_id_required' using errcode = '22023';
  end if;
  begin
    select * into strict v_scope from private.lock_official_end_scope(p_survey_id);
  exception when others then
    raise exception 'official_session_field_end_correction_unavailable' using errcode = '42501';
  end;
  v_survey := v_scope.survey;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_operation_id::text, 0));
  begin
    select * into strict v_actor from private.current_identity();
  exception when others then
    raise exception 'official_session_field_end_correction_unavailable' using errcode = '42501';
  end;
  v_at := clock_timestamp();
  if v_actor.participant_id <> v_scope.participant_id
    or v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
    or not private.is_effective_program_leader_at(
      v_survey.program_id, v_actor.participant_id, v_at) then
    raise exception 'official_session_field_end_correction_unavailable' using errcode = '42501';
  end if;
  select * into v_event from public.session_lifecycle_events where operation_id = p_operation_id;
  if found then
    if v_event.action <> 'field_end_corrected' or v_event.survey_id <> p_survey_id
      or v_event.actor_participant_id <> v_actor.participant_id
      or v_event.expected_field_end_version is distinct from p_expected_field_end_version
      or v_event.requested_field_ended_at is distinct from p_field_ended_at
      or v_event.correction_source is distinct from v_source
      or v_event.reason is distinct from v_reason then
      raise exception 'operation_id_reuse_conflict' using errcode = '22023';
    end if;
    return v_event.result;
  end if;
  if v_survey.ended_at is null then
    raise exception 'official_session_field_end_correction_unavailable' using errcode = '42501';
  end if;
  if p_expected_field_end_version is distinct from v_survey.field_end_version then
    raise exception 'field_end_version_conflict' using errcode = '23514';
  end if;
  if v_source is null or v_source = '' or v_reason is null or v_reason = ''
    or p_field_ended_at is null then
    raise exception 'field_end_correction_shape_invalid' using errcode = '22023';
  end if;
  if p_field_ended_at < v_survey.started_at then
    raise exception 'field_end_before_start' using errcode = '22023';
  end if;
  if p_field_ended_at > v_survey.ended_at then
    raise exception 'field_end_after_close' using errcode = '22023';
  end if;
  if p_field_ended_at is not distinct from v_survey.field_ended_at then
    raise exception 'field_end_unchanged' using errcode = '23514';
  end if;
  perform pg_catalog.set_config('satoyama.official_session_field_end_correction','on',true);
  update public.surveys set field_ended_at = p_field_ended_at,
    field_end_version = field_end_version + 1 where id = p_survey_id;
  perform pg_catalog.set_config('satoyama.official_session_field_end_correction','',true);
  v_event_id := gen_random_uuid();
  v_result := jsonb_build_object('survey_id',p_survey_id,'field_ended_at',p_field_ended_at,
    'field_end_version',v_survey.field_end_version + 1,
    'lifecycle_event_id',v_event_id,'operation_id',p_operation_id);
  insert into public.session_lifecycle_events (
    id,survey_id,action,operation_id,actor_participant_id,requested_field_ended_at,
    field_ended_at,ended_at,expected_field_end_version,field_end_version,
    old_field_end_mode,old_field_ended_at,correction_source,reason,occurred_at,correlation_id,result
  ) values (
    v_event_id,p_survey_id,'field_end_corrected',p_operation_id,v_actor.participant_id,
    p_field_ended_at,p_field_ended_at,v_survey.ended_at,v_survey.field_end_version,
    v_survey.field_end_version + 1,
    case when v_survey.field_ended_at is null then 'unknown' else 'known' end,
    v_survey.field_ended_at,v_source,v_reason,v_at,
    p_operation_id,v_result
  );
  perform private.insert_security_audit('official_session_field_end_corrected','participant',
    v_actor.participant_id,auth.uid(),v_actor.binding_id,v_actor.binding_epoch,
    'survey',p_survey_id,v_reason,p_operation_id);
  return v_result;
end;
$$;
revoke execute on function public.correct_official_survey_field_end(uuid,bigint,timestamptz,text,text,uuid)
  from public, anon;
grant execute on function public.correct_official_survey_field_end(uuid,bigint,timestamptz,text,text,uuid)
  to authenticated;

create or replace function private.viewer_session_json(p_survey public.surveys)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('survey_id',p_survey.id,'started_at',p_survey.started_at,'ended_at',p_survey.ended_at,
    'field_end',case when p_survey.ended_at is null and p_survey.archived_at is null then null
      when p_survey.field_ended_at is null then jsonb_build_object('mode','unknown','at',null)
      else jsonb_build_object('mode','known','at',p_survey.field_ended_at) end,
    'time_zone',p_survey.time_zone,'weather',p_survey.weather,'air_temperature_c',p_survey.air_temperature_c,
    'state',case when p_survey.archived_at is not null then 'archived' when p_survey.ended_at is not null then 'ended' else 'open' end,
    'place',private.viewer_place_json(p_survey.site_id,p_survey.location_id))
$$;

commit;
