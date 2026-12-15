-- S2.4: expose only the existing Survey correction management decision.
begin;

create function public.can_manage_survey_place_correction(p_survey_id uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce(private.can_manage_survey(p_survey_id), false)
$$;

revoke execute on function public.can_manage_survey_place_correction(uuid)
  from public, anon;
grant execute on function public.can_manage_survey_place_correction(uuid)
  to authenticated;

commit;
