-- S2.5b-F: additive management reads. No table grants, RLS or writes change.
begin;

-- Resolve the canonical caller, not a caller-supplied authority identifier.
create function private.session_management_actor()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v_actor record;
begin
  begin
    select * into strict v_actor from private.current_identity();
  exception when insufficient_privilege or no_data_found then
    raise exception 'official_session_management_unavailable' using errcode = '42501';
  end;
  if v_actor.auth_kind <> 'permanent' or v_actor.current_kind <> 'account'
     or not private.participant_is_program_leader_eligible(v_actor.participant_id) then
    raise exception 'official_session_management_unavailable' using errcode = '42501';
  end if;
  return v_actor.participant_id;
end;
$$;

create function private.require_session_management_program(p_program_id uuid, p_at timestamptz)
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare v_actor uuid := private.session_management_actor();
begin
  -- Archived Programs retain management authority; creation is separate.
  if not exists (select 1 from public.programs p where p.id = p_program_id)
     or not private.is_effective_program_leader_at(p_program_id, v_actor, p_at) then
    raise exception 'official_session_management_unavailable' using errcode = '42501';
  end if;
  return v_actor;
end;
$$;

create function private.require_session_management_survey(p_survey_id uuid, p_at timestamptz)
returns public.surveys language plpgsql stable security definer set search_path = '' as $$
declare v_survey public.surveys;
begin
  select * into v_survey from public.surveys s where s.id = p_survey_id and s.authz_version = 2;
  if not found then
    raise exception 'official_session_management_unavailable' using errcode = '42501';
  end if;
  perform private.require_session_management_program(v_survey.program_id, p_at);
  return v_survey;
end;
$$;

-- Explicit final projection of reviewed place labels, bounded to this Survey's
-- exact Site/Location. Never return the catalog serializers' broader objects.
create function private.session_management_place_json(p_site_id uuid, p_location_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'field_name', coalesce((select private.session_place_field_json(s)->>'name'
      from public.sites s where s.id = p_site_id), '位置非公開'),
    'location', (select pg_catalog.jsonb_build_object(
      'name', j->'name', 'code', j->'code',
      'location_type', j->'location_type', 'archived', j->'archived')
      from (select private.session_place_location_json(l, s.authz_version, false) j
        from public.locations l join public.sites s on s.id = l.site_id
        where l.id = p_location_id and l.site_id = p_site_id) labels))
$$;

create function private.session_management_summary_json(p_survey public.surveys)
returns jsonb language sql stable security definer set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'survey_id', p_survey.id, 'session_code', p_survey.id::text,
    'program_id', p_survey.program_id,
    'program_name', (select p.name from public.programs p where p.id = p_survey.program_id),
    'place', private.session_management_place_json(p_survey.site_id, p_survey.location_id),
    'started_at', p_survey.started_at, 'ended_at', p_survey.ended_at,
    'field_end', case when p_survey.ended_at is null and p_survey.archived_at is null then null
      when p_survey.field_ended_at is null then pg_catalog.jsonb_build_object('mode', 'unknown', 'at', null)
      else pg_catalog.jsonb_build_object('mode', 'known', 'at', p_survey.field_ended_at) end,
    'time_zone', p_survey.time_zone,
    'state', case when p_survey.archived_at is not null then 'archived'
      when p_survey.ended_at is not null then 'ended' else 'open' end)
$$;

-- Pure projection: no table access or authority of its own.
create function private.session_management_roster_entry_json(
  p_membership public.session_memberships, p_at timestamptz
)
returns jsonb language sql stable set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'participant_code', p_membership.participant_id::text,
    'role', p_membership.role, 'stored_status', p_membership.status,
    'effective_status', case when p_membership.status = 'revoked' then 'revoked'
      when p_at < p_membership.valid_from then 'scheduled'
      when p_membership.valid_until is not null and p_at >= p_membership.valid_until then 'expired'
      else 'active' end,
    'valid_from', p_membership.valid_from, 'valid_until', p_membership.valid_until,
    'generation', p_membership.generation)
$$;

-- Parsing is deliberately after exact Session authorization in both callers.
create function private.session_management_participant_code(p_code text)
returns uuid language plpgsql immutable set search_path = '' as $$
begin
  return p_code::uuid;
exception when invalid_text_representation then return null;
end;
$$;

create function public.list_active_leader_programs_safe()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp();
  v_actor uuid := private.session_management_actor();
begin
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'program_id', p.id, 'name', p.name) order by p.name, p.id)
    from public.programs p where p.state = 'active'
      and private.is_effective_program_leader_at(p.id, v_actor, v_at)), '[]'::jsonb);
end;
$$;

create function public.list_leader_programs_for_session_management_safe()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp();
  v_actor uuid := private.session_management_actor();
begin
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'program_id', p.id, 'name', p.name, 'state', p.state) order by p.name, p.id)
    from public.programs p where private.is_effective_program_leader_at(p.id, v_actor, v_at)
      and exists (select 1 from public.surveys s where s.program_id = p.id and s.authz_version = 2)),
    '[]'::jsonb);
end;
$$;

create function public.list_official_sessions_for_management_safe(p_program_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp();
begin
  perform private.require_session_management_program(p_program_id, v_at);
  return coalesce((select pg_catalog.jsonb_agg(private.session_management_summary_json(s)
    order by s.started_at desc, s.id) from public.surveys s
    where s.program_id = p_program_id and s.authz_version = 2), '[]'::jsonb);
end;
$$;

create function public.get_official_session_management_context(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp(); v_survey public.surveys;
begin
  v_survey := private.require_session_management_survey(p_survey_id, v_at);
  return private.session_management_summary_json(v_survey)
    || pg_catalog.jsonb_build_object('field_end_version', v_survey.field_end_version);
end;
$$;

create function public.get_official_session_roster_safe(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp(); v_survey public.surveys;
begin
  v_survey := private.require_session_management_survey(p_survey_id, v_at);
  return pg_catalog.jsonb_build_object('evaluated_at', v_at, 'time_zone', v_survey.time_zone,
    'entries', coalesce((select pg_catalog.jsonb_agg(
      private.session_management_roster_entry_json(m, v_at) order by m.participant_id)
      from public.session_memberships m where m.survey_id = v_survey.id), '[]'::jsonb));
end;
$$;

create function public.verify_participant_code_for_session(p_survey_id uuid, p_participant_code text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp(); v_code uuid;
begin
  perform private.require_session_management_survey(p_survey_id, v_at);
  v_code := private.session_management_participant_code(p_participant_code);
  -- Existing eligibility helper requires exactly one live, confirmed permanent
  -- Account binding, an active participant and a non-anonymous, undeleted user.
  return private.participant_is_program_leader_eligible(v_code);
end;
$$;

create function public.get_official_session_membership_reconciliation_receipt_safe(
  p_survey_id uuid, p_participant_code text, p_expected_reason text
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_at timestamptz := pg_catalog.statement_timestamp(); v_survey public.surveys;
  v_actor uuid; v_code uuid;
begin
  v_survey := private.require_session_management_survey(p_survey_id, v_at);
  v_actor := private.session_management_actor();
  v_code := private.session_management_participant_code(p_participant_code);
  -- Read-only evidence, never proof that an HTTP request committed. No target
  -- participant lookup: absent membership and event is always null/null.
  return pg_catalog.jsonb_build_object('evaluated_at', v_at,
    'projection', (select private.session_management_roster_entry_json(m, v_at)
      from public.session_memberships m where m.survey_id = v_survey.id and m.participant_id = v_code),
    'latest_event', (select pg_catalog.jsonb_build_object(
      'action', e.action, 'generation', e.generation, 'role_after', e.role_after,
      'status_after', e.status_after, 'valid_from', e.valid_from, 'valid_until', e.valid_until,
      'occurred_at', e.occurred_at, 'actor_is_current', e.actor_participant_id = v_actor,
      'reason_matches', coalesce(e.reason = pg_catalog.btrim(p_expected_reason), false))
      from public.session_membership_events e
      where e.survey_id = v_survey.id and e.participant_id = v_code
      order by e.generation desc limit 1));
end;
$$;

revoke execute on function private.session_management_actor(),
  private.require_session_management_program(uuid, timestamptz),
  private.require_session_management_survey(uuid, timestamptz),
  private.session_management_place_json(uuid, uuid),
  private.session_management_summary_json(public.surveys),
  private.session_management_roster_entry_json(public.session_memberships, timestamptz),
  private.session_management_participant_code(text)
  from public, anon, authenticated;

revoke execute on function public.list_active_leader_programs_safe(),
  public.list_leader_programs_for_session_management_safe(),
  public.list_official_sessions_for_management_safe(uuid),
  public.get_official_session_management_context(uuid),
  public.get_official_session_roster_safe(uuid),
  public.verify_participant_code_for_session(uuid, text),
  public.get_official_session_membership_reconciliation_receipt_safe(uuid, text, text)
  from public, anon;
grant execute on function public.list_active_leader_programs_safe(),
  public.list_leader_programs_for_session_management_safe(),
  public.list_official_sessions_for_management_safe(uuid),
  public.get_official_session_management_context(uuid),
  public.get_official_session_roster_safe(uuid),
  public.verify_participant_code_for_session(uuid, text),
  public.get_official_session_membership_reconciliation_receipt_safe(uuid, text, text)
  to authenticated;

commit;
