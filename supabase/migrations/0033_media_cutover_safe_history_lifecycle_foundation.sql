-- M2: additive safe reads only. No cutover, media authority, or existing RPC changes.
begin;

-- Invoker serializers run only inside the authorized postgres-owned RPCs.
-- Their inputs/outputs never confer independent source-Survey authority.
create function private.survey_correction_history_safe_json(p_survey_id uuid, p_observation_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'observation_id', o.id, 'kind', 'survey_reassigned', 'changed_at', e.changed_at)
    order by e.changed_at desc, e.id), '[]'::jsonb)
  from public.observations o join public.observation_survey_change_events e on e.observation_id = o.id
  where o.survey_id = p_survey_id and o.archived_at is null
    and (p_observation_id is null or o.id = p_observation_id)
$$;

create function private.session_lifecycle_provenance_safe_json(p_survey public.surveys)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_completion private.legacy_survey_cutover_completions%rowtype;
  v_imported boolean;
  v_recorded_end timestamptz;
  v_finish timestamptz;
  v_closed timestamptz;
  v_actual jsonb;
begin
  select * into v_completion from private.legacy_survey_cutover_completions
    where survey_id = p_survey.id;
  v_imported := found;
  if p_survey.authz_version is distinct from 2
    or not pg_catalog.isfinite(p_survey.started_at)
    or (p_survey.ended_at is not null and
      (not pg_catalog.isfinite(p_survey.ended_at) or p_survey.ended_at < p_survey.started_at))
    or (p_survey.archived_at is not null and not pg_catalog.isfinite(p_survey.archived_at)) then
    raise exception 'session_lifecycle_unavailable' using errcode = '42501';
  end if;
  if v_imported then
    -- D2 preserves literal legacy values in the Survey projection. Closure is
    -- the separately recorded cutover instant, never the legacy recorded end.
    if p_survey.program_id is distinct from v_completion.program_id
      or p_survey.started_at is distinct from v_completion.legacy_started_at
      or p_survey.ended_at is distinct from v_completion.legacy_ended_at
      or p_survey.field_ended_at is distinct from v_completion.legacy_field_ended_at
      or p_survey.field_end_version is distinct from v_completion.legacy_field_end_version
      or v_completion.actual_field_finish_known is distinct from (v_completion.legacy_field_ended_at is not null)
      or not pg_catalog.isfinite(v_completion.cutover_at)
      or v_completion.cutover_at < p_survey.started_at
      or (p_survey.ended_at is not null and v_completion.cutover_at < p_survey.ended_at)
      or (p_survey.archived_at is not null and p_survey.archived_at < v_completion.cutover_at)
      or (v_completion.legacy_field_ended_at is not null and
        (v_completion.legacy_field_end_version <= 0
          or not pg_catalog.isfinite(v_completion.legacy_field_ended_at)
          or v_completion.legacy_field_ended_at < v_completion.legacy_started_at
          or v_completion.legacy_field_ended_at > v_completion.cutover_at)) then
      raise exception 'session_lifecycle_unavailable' using errcode = '42501';
    end if;
    v_recorded_end := v_completion.legacy_ended_at;
    v_finish := v_completion.legacy_field_ended_at;
    v_closed := v_completion.cutover_at;
    v_actual := pg_catalog.jsonb_build_object('mode', case when v_completion.actual_field_finish_known
      then 'known' else 'unknown' end, 'at', v_finish);
  else
    if (p_survey.ended_at is null and
        (p_survey.field_ended_at is not null or p_survey.field_end_version <> 0))
      or (p_survey.field_ended_at is not null and
        (p_survey.field_end_version <= 0 or not pg_catalog.isfinite(p_survey.field_ended_at)
          or p_survey.field_ended_at < p_survey.started_at
          or p_survey.field_ended_at > p_survey.ended_at)) then
      raise exception 'session_lifecycle_unavailable' using errcode = '42501';
    end if;
    v_recorded_end := p_survey.ended_at;
    v_closed := p_survey.ended_at;
    v_actual := case when p_survey.ended_at is null and p_survey.archived_at is null then null
      else pg_catalog.jsonb_build_object('mode', case when p_survey.field_ended_at is not null
        then 'known' else 'unknown' end, 'at', p_survey.field_ended_at) end;
  end if;
  return pg_catalog.jsonb_build_object('survey_id', p_survey.id,
    'lifecycle_origin', case when v_imported then 'imported_legacy' else 'native_v2' end,
    'recorded_end_at', v_recorded_end, 'actual_field_finish', v_actual,
    'authorization_closed_at', v_closed);
end;
$$;

-- Definer access is necessary to project protected raw rows for viewers.
-- Each entry point checks the exact existing viewer-safe membership predicate
-- before serialization, in the same stable request snapshot as the current parent.
create function public.get_session_survey_correction_history_safe(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.can_read_session_viewer_safe(p_survey_id) then
    raise exception 'session_unavailable' using errcode = '42501';
  end if;
  return private.survey_correction_history_safe_json(p_survey_id, null);
end;
$$;

create function public.get_observation_survey_correction_history_safe(p_observation_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_survey_id uuid;
begin
  select o.survey_id into v_survey_id from public.observations o
    where o.id = p_observation_id and o.archived_at is null;
  if not found or not private.can_read_session_viewer_safe(v_survey_id) then
    raise exception 'observation_unavailable' using errcode = '42501';
  end if;
  return private.survey_correction_history_safe_json(v_survey_id, p_observation_id);
end;
$$;

create function public.get_session_lifecycle_provenance_safe(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_survey public.surveys%rowtype;
begin
  if not private.can_read_session_viewer_safe(p_survey_id) then
    raise exception 'session_unavailable' using errcode = '42501';
  end if;
  select * into strict v_survey from public.surveys where id = p_survey_id;
  return private.session_lifecycle_provenance_safe_json(v_survey);
end;
$$;

alter function private.survey_correction_history_safe_json(uuid, uuid) owner to postgres;
alter function private.session_lifecycle_provenance_safe_json(public.surveys) owner to postgres;
revoke all on function private.survey_correction_history_safe_json(uuid, uuid),
  private.session_lifecycle_provenance_safe_json(public.surveys) from public, anon, authenticated;

alter function public.get_session_survey_correction_history_safe(uuid) owner to postgres;
alter function public.get_observation_survey_correction_history_safe(uuid) owner to postgres;
alter function public.get_session_lifecycle_provenance_safe(uuid) owner to postgres;
revoke all on function public.get_session_survey_correction_history_safe(uuid),
  public.get_observation_survey_correction_history_safe(uuid),
  public.get_session_lifecycle_provenance_safe(uuid) from public, anon, authenticated;
grant execute on function public.get_session_survey_correction_history_safe(uuid),
  public.get_observation_survey_correction_history_safe(uuid),
  public.get_session_lifecycle_provenance_safe(uuid) to authenticated;

commit;
