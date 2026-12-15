-- S2.1: compose Program and Site authority for official Sessions.
begin;

-- The authorization trigger runs first. Do not let a v2 manager move a
-- Session to another Site through a direct UPDATE or the legacy correction
-- RPC until the destination authority and history contract is implemented.
create function private.guard_v2_survey_site_change()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.authz_version = 2
     and new.site_id is distinct from old.site_id then
    raise exception 'v2_survey_site_change_unavailable' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_v2_survey_site_change()
  from public, anon, authenticated;
create trigger surveys_00z_guard_v2_site_change
  before update of site_id on public.surveys
  for each row execute function private.guard_v2_survey_site_change();

-- Structural checks run with internal visibility. v1 keeps its owner rule,
-- including the supported Site v2 + Survey v1 transition state. v2 does not
-- inherit the legacy Site owner as scientific authority.
create or replace function public.enforce_survey_consistency()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_site public.sites%rowtype;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'surveys.owner_id cannot be changed' using errcode = '23514';
  end if;
  select * into v_site from public.sites where id = new.site_id;
  if new.authz_version = 1 then
    if v_site.id is null or v_site.owner_id <> new.owner_id
       or v_site.owner_id <> auth.uid() then
      raise exception 'site_unavailable' using errcode = '23503';
    end if;
  elsif new.authz_version = 2 then
    if v_site.id is null or v_site.authz_version <> 2 then
      raise exception 'site_unavailable' using errcode = '23503';
    end if;
  else
    raise exception 'unknown_survey_authz_version' using errcode = '23514';
  end if;
  perform private.assert_location_in_site(new.location_id, new.site_id);
  return new;
end;
$$;
revoke execute on function public.enforce_survey_consistency()
  from public, anon, authenticated;
-- Include the one-way version flip so the structural rule is checked during
-- cutover as well as when Site or Location changes.
drop trigger surveys_enforce_consistency on public.surveys;
create trigger surveys_enforce_consistency
  before insert or update of owner_id, site_id, location_id, authz_version on public.surveys
  for each row execute function public.enforce_survey_consistency();

-- The 0017 Observation check already uses assert_location_in_site after its
-- parent Survey authorization trigger. Retain that version-exclusive path.

create or replace function public.create_official_survey(
  p_program_id uuid, p_site_id uuid, p_location_id uuid,
  p_started_at timestamptz, p_time_zone text, p_weather text,
  p_air_temperature_c numeric, p_notes text, p_client_sync_id uuid default null
)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_actor record;
  v_site public.sites%rowtype;
  v_survey_id uuid;
begin
  select * into strict v_actor from private.current_identity();
  -- Program role revocation and archive serialize on the Program row.
  perform 1 from public.programs where id = p_program_id for update;
  if not found then raise exception 'active_program_required' using errcode = '23514'; end if;
  -- Site role revocation and archive serialize on the Site row. Use the same
  -- denial for an inaccessible and a nonexistent Site.
  begin v_site := private.lock_site_authority_scope(p_site_id);
  exception when no_data_found then
    raise exception 'active_site_role_required' using errcode = '42501';
  end;
  -- Hold canonical identity through commit and refresh it after both waits.
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id
   where p.id = v_actor.participant_id and b.id = v_actor.binding_id
     and b.revoked_at is null
   for share of p, b, u;
  if not found then
    raise exception 'active_site_role_required' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.is_active_program_leader(p_program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if not private.has_active_site_role(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_role_required' using errcode = '42501';
  end if;
  if not exists (select 1 from public.programs
                 where id = p_program_id and state = 'active') then
    raise exception 'active_program_required' using errcode = '23514';
  end if;
  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = '23514';
  end if;
  if p_location_id is not null and not exists (
    select 1 from public.locations
     where id = p_location_id and site_id = p_site_id and archived_at is null
  ) then
    raise exception 'location_unavailable' using errcode = '23503';
  end if;

  perform set_config('satoyama.official_session_create', 'on', true);
  insert into public.surveys (
    owner_id, observer_id, site_id, location_id, started_at, time_zone,
    weather, air_temperature_c, notes, client_sync_id,
    program_id, authz_version, creator_participant_id
  ) values (
    auth.uid(), auth.uid(), p_site_id, p_location_id, coalesce(p_started_at, now()),
    coalesce(nullif(btrim(p_time_zone), ''), 'Asia/Tokyo'),
    p_weather, p_air_temperature_c, p_notes, p_client_sync_id,
    p_program_id, 2, v_actor.participant_id
  ) returning id into v_survey_id;
  insert into public.session_memberships (
    survey_id, participant_id, role, status, generation,
    granted_by_participant_id, grant_reason
  ) values (
    v_survey_id, v_actor.participant_id, 'contributor', 'active', 1,
    v_actor.participant_id, 'official_session_creator'
  );
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_after, status_after,
    valid_from, generation, actor_participant_id, reason
  )
  select survey_id, participant_id, 'granted', role, status,
         valid_from, generation, v_actor.participant_id, 'official_session_creator'
    from public.session_memberships
   where survey_id = v_survey_id and participant_id = v_actor.participant_id;
  return v_survey_id;
end;
$$;
revoke execute on function public.create_official_survey(
  uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid
) from public, anon;
grant execute on function public.create_official_survey(
  uuid, uuid, uuid, timestamptz, text, text, numeric, text, uuid
) to authenticated;

create or replace function public.upgrade_survey_authorization(
  p_survey_id uuid, p_program_id uuid, p_reason text, p_correlation_id uuid default null
)
returns void language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_actor record;
  v_survey public.surveys%rowtype;
  v_site public.sites%rowtype;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'cutover_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  v_survey := private.lock_survey_scope(p_survey_id);
  if v_survey.authz_version <> 1 then
    raise exception 'survey_cutover_requires_v1' using errcode = '23514';
  end if;
  if v_survey.owner_id <> auth.uid() or v_actor.auth_kind <> 'permanent' then
    raise exception 'legacy_survey_owner_required' using errcode = '42501';
  end if;
  perform 1 from public.programs where id = p_program_id for update;
  if not found then raise exception 'active_program_required' using errcode = '23514'; end if;
  begin v_site := private.lock_site_authority_scope(v_survey.site_id);
  exception when no_data_found then
    raise exception 'active_site_role_required' using errcode = '42501';
  end;
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id
   where p.id = v_actor.participant_id and b.id = v_actor.binding_id
     and b.revoked_at is null
   for share of p, b, u;
  if not found then
    raise exception 'legacy_survey_owner_required' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  if v_actor.auth_kind <> 'permanent' or v_survey.owner_id <> auth.uid() then
    raise exception 'legacy_survey_owner_required' using errcode = '42501';
  end if;
  if not private.is_active_program_leader(p_program_id, v_actor.participant_id) then
    raise exception 'active_program_leader_required' using errcode = '42501';
  end if;
  if not exists (select 1 from public.programs
                 where id = p_program_id and state = 'active') then
    raise exception 'active_program_required' using errcode = '23514';
  end if;
  if v_survey.creator_participant_id is null
     or exists (select 1 from public.observations o
                 where o.survey_id = p_survey_id and o.creator_participant_id is null) then
    raise exception 'cutover_creator_mapping_incomplete' using errcode = '23514';
  end if;
  if exists (
    select 1 from public.media_assets ma
      join public.observations o on o.id = ma.observation_id
     where o.survey_id = p_survey_id
  ) then
    raise exception 'cutover_media_requires_pr6' using errcode = '23514';
  end if;
  if v_site.authz_version <> 2
     or not private.has_active_site_role(v_survey.site_id, v_actor.participant_id) then
    raise exception 'active_site_role_required' using errcode = '42501';
  end if;
  if exists (
    select 1 from public.place_change_events e
    left join public.observations o on o.id = e.observation_id
    where (e.survey_id = p_survey_id or o.survey_id = p_survey_id)
      and ((e.survey_id is not null and e.survey_id <> p_survey_id)
        or (e.observation_id is not null and o.id is null))
  ) or exists (
    select 1 from public.observation_time_change_events e
    left join public.observations o on o.id = e.observation_id
    where o.survey_id = p_survey_id and o.id is null
  ) then
    raise exception 'cutover_orphan_descendant' using errcode = '23514';
  end if;
  insert into public.session_memberships (
    survey_id, participant_id, role, status, generation,
    granted_by_participant_id, grant_reason
  ) values (
    p_survey_id, v_survey.creator_participant_id, 'contributor', 'active', 1,
    v_actor.participant_id, 'v1_to_v2_cutover'
  );
  insert into public.session_membership_events (
    survey_id, participant_id, action, role_after, status_after,
    valid_from, generation, actor_participant_id, reason
  )
  select survey_id, participant_id, 'granted', role, status,
         valid_from, generation, v_actor.participant_id, 'v1_to_v2_cutover'
    from public.session_memberships
   where survey_id = p_survey_id and participant_id = v_survey.creator_participant_id;
  perform set_config('satoyama.authz_cutover', 'on', true);
  update public.surveys set program_id = p_program_id, authz_version = 2
   where id = p_survey_id;
  perform private.insert_security_audit(
    'survey_authz_upgraded', 'participant', v_actor.participant_id, auth.uid(),
    v_actor.binding_id, v_actor.binding_epoch, 'survey', p_survey_id,
    p_reason, coalesce(p_correlation_id, gen_random_uuid())
  );
end;
$$;
revoke execute on function public.upgrade_survey_authorization(uuid, uuid, text, uuid)
  from public, anon;
grant execute on function public.upgrade_survey_authorization(uuid, uuid, text, uuid)
  to authenticated;

commit;
