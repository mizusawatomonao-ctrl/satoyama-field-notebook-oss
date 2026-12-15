-- S2.5b-A: additive Viewer-safe RPC foundation only.
-- Existing policies, RPCs, memberships and application routes stay intact.
-- Existing ended_at is retained as-is, not evidence of actual field finish.
-- Until a later slice records that fact, ended field_end is explicitly unknown.
begin;

-- ID-free serializers reuse the reviewed S2.2 values, never its catalog JSON.
create function private.viewer_place_json(p_site_id uuid,p_location_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('field_name',coalesce((select private.session_place_field_json(s)->>'name'
      from public.sites s where s.id=p_site_id),'位置非公開'),
    'location',(select jsonb_build_object('name',j->'name','code',j->'code',
      'location_type',j->'location_type','archived',j->'archived') from (
        select private.session_place_location_json(l,s.authz_version,false) j
        from public.locations l join public.sites s on s.id=l.site_id where l.id=p_location_id
      ) labels))
$$;
create function private.viewer_session_json(p_survey public.surveys)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('survey_id',p_survey.id,'started_at',p_survey.started_at,'ended_at',p_survey.ended_at,
    'field_end',case when p_survey.ended_at is null and p_survey.archived_at is null then null else jsonb_build_object(
      'mode','unknown','at',null) end,
    'time_zone',p_survey.time_zone,'weather',p_survey.weather,'air_temperature_c',p_survey.air_temperature_c,
    'state',case when p_survey.archived_at is not null then 'archived' when p_survey.ended_at is not null then 'ended' else 'open' end,
    'place',private.viewer_place_json(p_survey.site_id,p_survey.location_id))
$$;
create function private.viewer_observation_json(p_observation public.observations,p_site_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('observation_id',p_observation.id,'survey_id',p_observation.survey_id,
    'observed_at',p_observation.observed_at,'observed_at_source',p_observation.observed_at_source,
    'current_scientific_name',p_observation.current_scientific_name,'current_vernacular_name',p_observation.current_vernacular_name,
    'taxonomic_group',p_observation.taxonomic_group,'presence',p_observation.presence,'count_value',p_observation.count_value,
    'count_basis',p_observation.count_basis,'abundance_text',p_observation.abundance_text,
    'participant_entered_identification_status',p_observation.identification_status,
    'place',private.viewer_place_json(p_site_id,p_observation.location_id))
$$;

create function private.can_read_session_viewer_safe(p_survey_id uuid)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare v_actor record; v_at timestamptz:=statement_timestamp();
begin
  -- One request snapshot and server statement instant, including exact validity
  -- boundaries. Do not change the existing now()-based RLS/helper behavior.
  select * into strict v_actor from private.current_identity();
  return exists(select 1 from public.surveys s join public.session_memberships m on m.survey_id=s.id
    where s.id=p_survey_id and s.authz_version=2 and m.participant_id=v_actor.participant_id
      and m.status='active' and m.valid_from<=v_at and (m.valid_until is null or v_at<m.valid_until)
      and m.role in ('viewer','contributor')
      and (m.role='contributor' or s.archived_at is null or
        (m.valid_from < s.archived_at and m.granted_at < s.archived_at
         and (m.valid_until is null or s.archived_at<=m.valid_until))));
exception when others then return false;
end;
$$;
create function private.viewer_history_json(p_survey_id uuid,p_observation_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('place_history',coalesce((select jsonb_agg(jsonb_build_object(
    'target_kind',e.entity_type,'observation_id',e.observation_id,'changed_at',e.changed_at,
    'old_place',private.viewer_place_json(e.old_site_id,e.old_location_id),
    'new_place',private.viewer_place_json(e.new_site_id,e.new_location_id)) order by e.changed_at desc,e.id)
    from public.place_change_events e left join public.observations o on o.id=e.observation_id
    where ((p_observation_id is null and e.survey_id=p_survey_id)
       or (o.survey_id=p_survey_id and o.archived_at is null
           and (p_observation_id is null or o.id=p_observation_id)))), '[]'::jsonb),
    'time_history',coalesce((select jsonb_agg(jsonb_build_object('observation_id',e.observation_id,
      'old_observed_at',e.old_observed_at,'new_observed_at',e.new_observed_at,
      'old_source',e.old_source,'new_source',e.new_source,'changed_at',e.changed_at) order by e.changed_at desc,e.id)
      from public.observation_time_change_events e join public.observations o on o.id=e.observation_id
      where o.survey_id=p_survey_id and o.archived_at is null
        and (p_observation_id is null or o.id=p_observation_id)), '[]'::jsonb))
$$;
create function public.get_session_viewer_safe(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_survey public.surveys;
begin
  if not private.can_read_session_viewer_safe(p_survey_id) then raise exception 'session_unavailable' using errcode='42501'; end if;
  select * into strict v_survey from public.surveys where id=p_survey_id;
  return jsonb_build_object('session',private.viewer_session_json(v_survey),'observations',coalesce((
    select jsonb_agg(private.viewer_observation_json(o,v_survey.site_id) order by o.observed_at desc,o.id)
    from public.observations o where o.survey_id=p_survey_id and o.archived_at is null),'[]'::jsonb))
    || private.viewer_history_json(p_survey_id,null);
end;
$$;
create function public.get_observation_viewer_safe(p_observation_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_observation public.observations; v_survey public.surveys;
begin
  select * into v_observation from public.observations where id=p_observation_id and archived_at is null;
  if not found or not private.can_read_session_viewer_safe(v_observation.survey_id) then
    raise exception 'observation_unavailable' using errcode='42501';
  end if;
  select * into strict v_survey from public.surveys where id=v_observation.survey_id;
  return jsonb_build_object('session',private.viewer_session_json(v_survey),
    'observation',private.viewer_observation_json(v_observation,v_survey.site_id))
    || private.viewer_history_json(v_survey.id,p_observation_id);
end;
$$;

revoke execute on function private.viewer_place_json(uuid,uuid),
  private.viewer_session_json(public.surveys),private.viewer_observation_json(public.observations,uuid),
  private.can_read_session_viewer_safe(uuid),private.viewer_history_json(uuid,uuid)
  from public,anon,authenticated;
revoke execute on function public.get_session_viewer_safe(uuid),public.get_observation_viewer_safe(uuid)
  from public,anon;
grant execute on function public.get_session_viewer_safe(uuid),public.get_observation_viewer_safe(uuid)
  to authenticated;

commit;
