-- S2.5b-C: restrict direct disclosure after the A/B safe-RPC application cutover.
-- Forward-only and atomic. Keep viewer-aware internal helpers and safe RPCs intact.
begin;

create function private.can_read_survey_direct(p_survey_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce((select case s.authz_version
    when 1 then private.current_is_legacy_owner(s.owner_id)
    when 2 then private.has_session_membership(s.id, true)
    else false
  end from public.surveys s where s.id = p_survey_id), false)
$$;

create function private.can_read_place_change_event_direct(p_event_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce((select private.can_read_survey_direct(coalesce(e.survey_id, o.survey_id))
    from public.place_change_events e
    left join public.observations o on o.id = e.observation_id
    where e.id = p_event_id), false)
$$;

create function private.can_read_time_change_event_direct(p_event_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce((select private.can_read_survey_direct(o.survey_id)
    from public.observation_time_change_events e
    join public.observations o on o.id = e.observation_id
    where e.id = p_event_id), false)
$$;

-- Policy-use EXECUTE only; authenticated still has no USAGE on private.
revoke execute on function private.can_read_survey_direct(uuid),
  private.can_read_place_change_event_direct(uuid), private.can_read_time_change_event_direct(uuid)
  from public, anon;
grant execute on function private.can_read_survey_direct(uuid),
  private.can_read_place_change_event_direct(uuid), private.can_read_time_change_event_direct(uuid)
  to authenticated;

-- Retain table SELECT grants and contributor reads even after end/archive.
drop policy surveys_select_versioned on public.surveys;
create policy surveys_select_versioned on public.surveys
  for select to authenticated using (
    -- Keep the v1 row-local branch: INSERT ... RETURNING must authorize the
    -- new tuple before a STABLE helper's table lookup can see it.
    (authz_version = 1 and private.current_is_legacy_owner(owner_id))
    -- Also authorize the candidate tuple's v2 branch. During UPDATE a STABLE
    -- table lookup may still see the old v1 row; it must not authorize a direct
    -- v1->v2 change through that old row's owner branch.
    or (authz_version = 2 and private.has_session_membership(id, true)
      and private.can_read_survey_direct(id))
  );
drop policy observations_select_versioned on public.observations;
create policy observations_select_versioned on public.observations
  for select to authenticated using (private.can_read_survey_direct(survey_id));
drop policy place_change_events_select_versioned on public.place_change_events;
create policy place_change_events_select_versioned on public.place_change_events
  for select to authenticated using (private.can_read_place_change_event_direct(id));
drop policy observation_time_change_events_select_versioned on public.observation_time_change_events;
create policy observation_time_change_events_select_versioned on public.observation_time_change_events
  for select to authenticated using (private.can_read_time_change_event_direct(id));

-- Gate only the old ID-bearing summary entry point. The shared payload and
-- contributor/write entry catalog stay unchanged, including v1 behavior.
create or replace function public.get_session_place_summary(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
begin
  if not private.can_read_survey_direct(p_survey_id) then
    raise exception 'session_place_unavailable' using errcode = '42501';
  end if;
  return private.session_place_payload(p_survey_id, false);
end;
$$;

create or replace function public.resolve_safe_place_history_labels(p_site_ids uuid[], p_location_ids uuid[])
returns jsonb language sql stable security definer set search_path = ''
as $$
  with readable as (
    select e.* from public.place_change_events e
    where private.can_read_place_change_event_direct(e.id)
  )
  select pg_catalog.jsonb_build_object(
    'sites', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', s.id, 'name', s.name))
      from public.sites s where s.id = any(p_site_ids) and s.authz_version = 2
        and exists (select 1 from readable e where s.id in (e.old_site_id, e.new_site_id))), '[]'::jsonb),
    'locations', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code))
      from public.locations l join public.sites s on s.id = l.site_id
      where l.id = any(p_location_ids) and s.authz_version = 2
        and exists (select 1 from readable e where l.id in (e.old_location_id, e.new_location_id))), '[]'::jsonb)
  )
$$;

-- CREATE OR REPLACE preserves owner/ACL; explicitly retain the public boundary.
revoke execute on function public.get_session_place_summary(uuid),
  public.resolve_safe_place_history_labels(uuid[], uuid[]) from public, anon;
grant execute on function public.get_session_place_summary(uuid),
  public.resolve_safe_place_history_labels(uuid[], uuid[]) to authenticated;

commit;
