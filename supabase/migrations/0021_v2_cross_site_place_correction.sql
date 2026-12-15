-- S2.3: a v2 Survey may change Fields only through the reasoned correction RPC.
begin;

-- This trigger is deliberately INVOKER. A client may forge a transaction-local
-- setting, but cannot acquire the correction RPC owner's execution identity.
-- Keeping the existing trigger name also preserves its position after the
-- general authorization trigger and before the Site lifecycle/structure checks.
create or replace function private.guard_v2_survey_site_change()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.authz_version = 2
     and new.site_id is distinct from old.site_id
     and (current_setting('satoyama.survey_place_correction', true) is distinct from 'on'
       or current_user is distinct from (
         select pg_catalog.pg_get_userbyid(p.proowner)
           from pg_catalog.pg_proc p
          where p.oid = 'public.correct_survey_place(uuid,uuid,uuid,text)'::pg_catalog.regprocedure
       )) then
    raise exception 'v2_survey_site_change_unavailable' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_v2_survey_site_change()
  from public, anon, authenticated;

-- Survey management and Session scientific read are separate authorities.
-- v1 retains the eligible legacy owner path. The Survey lock also serializes
-- Observation writes, so the descendant count cannot become stale.
create or replace function public.correct_survey_place(
  p_survey_id uuid, p_site_id uuid, p_location_id uuid, p_reason text
)
returns void language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_survey public.surveys%rowtype;
  v_site public.sites%rowtype;
  v_actor record;
  v_orphans integer;
  v_prior_marker text;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'place_change_requires_reason' using errcode = '23514';
  end if;

  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version = 1 then
    if not coalesce(private.can_read_survey(p_survey_id), false)
       or not coalesce(private.can_manage_survey(p_survey_id), false) then
      raise exception 'survey_not_found' using errcode = 'P0002';
    end if;
  elsif v_survey.authz_version = 2 then
    -- Lock order: Survey, Program, destination Site, canonical identity.
    -- Program role revocation locks Program; Site role revocation and archive
    -- lock Site. Recheck after all waits and retain those locks until commit.
    perform 1 from public.programs where id = v_survey.program_id for update;
    if not found or not coalesce(private.can_manage_survey(p_survey_id), false) then
      raise exception 'survey_not_found' using errcode = 'P0002';
    end if;
    -- Lock same-Site corrections too: Location archive takes the Site lock,
    -- so the active-Location check below remains true through commit.
    begin v_site := private.lock_site_authority_scope(p_site_id);
    exception when no_data_found then
      raise exception 'active_site_role_required' using errcode = '42501';
    end;
    select * into strict v_actor from private.current_identity();
    perform 1 from public.participants p
      join public.participant_auth_bindings b on b.participant_id = p.id
      join auth.users u on u.id = b.auth_user_id
      where p.id = v_actor.participant_id and b.id = v_actor.binding_id
        and b.revoked_at is null for share of p, b, u;
    if not found then
      raise exception 'survey_not_found' using errcode = 'P0002';
    end if;
    select * into strict v_actor from private.current_identity();
    if not coalesce(private.can_manage_survey(p_survey_id), false) then
      raise exception 'survey_not_found' using errcode = 'P0002';
    end if;
    if v_survey.site_id is distinct from p_site_id then
      if not private.has_active_site_role(p_site_id, v_actor.participant_id) then
        raise exception 'active_site_role_required' using errcode = '42501';
      end if;
      if v_site.authz_version <> 2 or v_site.archived_at is not null then
        raise exception 'active_v2_site_required' using errcode = '23514';
      end if;
    end if;
    if p_location_id is not null and not exists (
      select 1 from public.locations l
       where l.id = p_location_id and l.site_id = p_site_id
         and l.archived_at is null
    ) then
      raise exception 'location_unavailable' using errcode = '23503';
    end if;
  else
    raise exception 'survey_not_found' using errcode = 'P0002';
  end if;

  if v_survey.site_id is not distinct from p_site_id
     and v_survey.location_id is not distinct from p_location_id then
    raise exception 'place_unchanged' using errcode = '23514';
  end if;
  if v_survey.site_id is distinct from p_site_id then
    select count(*) into v_orphans from public.observations o
      left join public.locations l on l.id = o.location_id
      where o.survey_id = p_survey_id and o.location_id is not null
        and (l.id is null or l.site_id is distinct from p_site_id);
    if v_orphans > 0 then
      raise exception 'observations_outside_new_site:%', v_orphans using errcode = '23514';
    end if;
  end if;

  v_prior_marker := current_setting('satoyama.survey_place_correction', true);
  perform set_config('satoyama.change_reason', btrim(p_reason), true);
  perform set_config('satoyama.survey_place_correction', 'on', true);
  update public.surveys set site_id = p_site_id, location_id = p_location_id
    where id = p_survey_id;
  perform set_config('satoyama.survey_place_correction', coalesce(v_prior_marker, ''), true);
end;
$$;
revoke execute on function public.correct_survey_place(uuid, uuid, uuid, text)
  from public, anon;
grant execute on function public.correct_survey_place(uuid, uuid, uuid, text)
  to authenticated;

commit;
