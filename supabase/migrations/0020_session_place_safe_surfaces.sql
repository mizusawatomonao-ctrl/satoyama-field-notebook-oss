-- S2.2: Session-scoped safe place display and entry surfaces.
begin;

-- The two public RPCs and a future OfflineFieldPackage use this same narrow
-- Field/Location shape. Existing reviewed serializers remain the source of
-- safe v2 values; legacy v1 values have never been reviewed for sharing.
create function private.session_place_field_json(p_site public.sites)
returns jsonb language sql immutable set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'id', p_site.id,
    'name', case when p_site.authz_version = 2
      then private.safe_site_json(p_site)->>'name' else '位置非公開' end
  )
$$;

create function private.session_place_location_json(
  p_location public.locations, p_site_version smallint, p_selectable boolean
)
returns jsonb language sql immutable set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'id', p_location.id,
    'site_id', p_location.site_id,
    'parent_location_id', p_location.parent_location_id,
    'location_type', case when p_site_version = 2
      then private.safe_location_json(p_location)->'location_type' else null end,
    'code', case when p_site_version = 2
      then private.safe_location_json(p_location)->'code' else null end,
    'name', case when p_site_version = 2
      then private.safe_location_json(p_location)->>'name' else '非公開地点' end,
    'archived', p_location.archived_at is not null,
    'selectable', p_selectable
  )
$$;

revoke execute on function private.session_place_field_json(public.sites)
  from public, anon, authenticated;
revoke execute on function private.session_place_location_json(public.locations, smallint, boolean)
  from public, anon, authenticated;

-- One authorization and serialization path for both public RPCs. No caller
-- supplied Site/Location IDs: every returned ID is derived from the readable
-- Survey, its Observations/history, or the current Field's entry catalog.
create function private.session_place_payload(p_survey_id uuid, p_entry boolean)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_survey public.surveys%rowtype;
  v_location_ids uuid[];
  v_locations jsonb;
  v_fields jsonb;
  v_entry_location_id uuid;
begin
  select * into v_survey from public.surveys where id = p_survey_id;
  if not found or not coalesce(
    case when p_entry then private.can_write_survey_data(p_survey_id)
         else private.can_read_survey(p_survey_id) end, false
  ) then
    raise exception 'session_place_unavailable' using errcode = '42501';
  end if;

  -- For v2 the existing write helper means an open, non-archived Session and
  -- a live contributor. Its v1 branch deliberately retains PR3 owner behavior.
  with recursive seed(id) as (
    select l.id from public.locations l
      where p_entry and l.site_id = v_survey.site_id and l.archived_at is null
    union
    select v_survey.location_id where not p_entry
    union
    select o.location_id from public.observations o
      where not p_entry and o.survey_id = p_survey_id
    union
    select e.old_location_id from public.place_change_events e
      left join public.observations o on o.id = e.observation_id
      where not p_entry and (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
    union
    select e.new_location_id from public.place_change_events e
      left join public.observations o on o.id = e.observation_id
      where not p_entry and (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
  ), ancestry(id, seen) as (
    select id, array[id] from seed where id is not null
    union all
    select l.parent_location_id, a.seen || l.parent_location_id
      from ancestry a join public.locations l on l.id = a.id
      where l.parent_location_id is not null
        and not l.parent_location_id = any(a.seen)
  )
  select pg_catalog.array_agg(distinct id) into v_location_ids from ancestry;

  select coalesce(pg_catalog.jsonb_agg(
    private.session_place_location_json(
      l, s.authz_version,
      p_entry and l.site_id = v_survey.site_id and l.archived_at is null
    ) order by l.id
  ), '[]'::jsonb) into v_locations
    from public.locations l join public.sites s on s.id = l.site_id
   where l.id = any(v_location_ids);

  -- History may refer to an earlier Field in a v1 Survey. Only actual event
  -- Site IDs and the sites of selected Location ancestry are included.
  with referenced(id) as (
    select v_survey.site_id
    union
    select l.site_id from public.locations l where l.id = any(v_location_ids)
    union
    select e.old_site_id from public.place_change_events e
      left join public.observations o on o.id = e.observation_id
      where not p_entry and (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
    union
    select e.new_site_id from public.place_change_events e
      left join public.observations o on o.id = e.observation_id
      where not p_entry and (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
  )
  select coalesce(pg_catalog.jsonb_agg(private.session_place_field_json(s) order by s.id), '[]'::jsonb)
    into v_fields from public.sites s where s.id in (select id from referenced);

  if p_entry then
    select l.id into v_entry_location_id from public.locations l
      where l.id = v_survey.location_id and l.site_id = v_survey.site_id
        and l.archived_at is null;
  else
    v_entry_location_id := v_survey.location_id;
  end if;

  return pg_catalog.jsonb_build_object(
    'field_id', v_survey.site_id,
    'survey_location_id', v_entry_location_id,
    'fields', v_fields,
    'locations', v_locations
  );
end;
$$;
revoke execute on function private.session_place_payload(uuid, boolean)
  from public, anon, authenticated;

create function public.get_session_place_summary(p_survey_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select private.session_place_payload(p_survey_id, false)
$$;
create function public.get_session_entry_place_catalog(p_survey_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select private.session_place_payload(p_survey_id, true)
$$;

revoke execute on function public.get_session_place_summary(uuid) from public, anon;
revoke execute on function public.get_session_entry_place_catalog(uuid) from public, anon;
grant execute on function public.get_session_place_summary(uuid) to authenticated;
grant execute on function public.get_session_entry_place_catalog(uuid) to authenticated;

commit;
