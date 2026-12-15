-- Expose the complete v1 Survey time window to the membership-correction UI.
-- Ended Surveys remain valid targets; this is display/confirmation metadata only.
begin;

drop function public.list_v1_observation_survey_targets(uuid);

create function public.list_v1_observation_survey_targets(p_observation_id uuid)
returns table (
  survey_id uuid, site_id uuid, site_name text,
  started_at timestamptz, ended_at timestamptz, time_zone text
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
    select s.id, s.site_id, site.name, s.started_at, s.ended_at, s.time_zone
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
