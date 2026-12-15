-- S1.4. Enum values must commit before the transaction using them (as in 0012).
alter type public.security_audit_action add value if not exists 'site_authz_upgraded';
alter type public.security_audit_target_type add value if not exists 'site';

begin;

-- Retain original legacy values under their own meanings, never as safe fallbacks.
alter table private.site_sensitive_details
  add column legacy_name text,
  add column legacy_description text,
  add column legacy_habitat_types text[];
alter table private.location_sensitive_details
  add column legacy_name text,
  add column legacy_code text,
  add column legacy_location_type public.location_type,
  add column legacy_parent_location_id uuid;

alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled', 'participant_provisioned') and target_type::text = 'participant')
  or (action::text in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type::text = 'auth_binding')
  or (action::text in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type::text = 'global_administrator')
  or (action::text in ('program_created', 'program_archived') and target_type::text = 'program')
  or (action::text in ('program_leader_granted', 'program_leader_revoked') and target_type::text = 'program_role')
  or (action::text = 'survey_authz_upgraded' and target_type::text = 'survey')
  or (action::text = 'site_authz_upgraded' and target_type::text = 'site')
);

-- Lock every legacy child mutation too. INSERTs cannot change the reviewed set
-- while cutover holds the Site lock. A competing UPDATE can deadlock with the
-- deterministic child locks; PostgreSQL aborts one transaction, never half a cutover.
create function private.lock_location_site_mutation()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  perform private.lock_site_authority_scope(new.site_id);
  return new;
end;
$$;
revoke execute on function private.lock_location_site_mutation() from public, anon, authenticated;
create trigger locations_00_lock_site
  before insert or update on public.locations
  for each row execute function private.lock_location_site_mutation();

-- INVOKER runs after the lock. Its fresh query must still see a v1 owner row.
-- The RPC owner may mutate v2. No caller-controlled setting grants that role.
create function private.guard_direct_location_mutation()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if current_user is distinct from (
    select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
    where oid = 'public.create_location_v2(uuid,uuid,public.location_type,text,text)'::regprocedure
  ) and not exists (
    select 1 from public.sites where id = new.site_id
      and authz_version = 1 and owner_id = auth.uid()
  ) then
    raise exception 'legacy_site_write_unavailable' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_direct_location_mutation() from public, anon, authenticated;
create trigger locations_01_guard_direct
  before insert or update on public.locations
  for each row execute function private.guard_direct_location_mutation();

-- Structural lookup only. Same-Site locations are usable in the independently
-- authorized Survey. Preserve legacy error categories without revealing foreign IDs.
create function private.assert_location_in_site(p_location_id uuid, p_site_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
declare v_site uuid;
begin
  if p_location_id is null then return; end if;
  select site_id into v_site from public.locations where id = p_location_id;
  if v_site = p_site_id then return; end if;
  if exists (select 1 from public.sites where id = v_site
    and authz_version = 1 and owner_id = auth.uid()) then
    raise exception 'location_must_belong_to_survey_site' using errcode = '23514';
  end if;
  raise exception 'location_unavailable' using errcode = '23503';
end;
$$;
revoke execute on function private.assert_location_in_site(uuid, uuid) from public, anon, authenticated;

create or replace function public.enforce_survey_consistency()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_owner uuid;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'surveys.owner_id cannot be changed' using errcode = '23514';
  end if;
  select owner_id into v_owner from public.sites where id = new.site_id;
  -- Preserve the existing Site ownership requirement; official Session/Site
  -- composition is a separate S2 change. Site roles never authorize v1 science.
  if v_owner is null or v_owner <> new.owner_id or v_owner <> auth.uid() then
    raise exception 'site_unavailable' using errcode = '23503';
  end if;
  perform private.assert_location_in_site(new.location_id, new.site_id);
  return new;
end;
$$;

create or replace function public.enforce_observation_consistency()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_survey public.surveys%rowtype;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'observations.owner_id cannot be changed' using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' and new.survey_id <> old.survey_id then
    raise exception 'observations.survey_id cannot be changed' using errcode = '23514';
  end if;
  -- observations_00_guard_authorization locks and authorizes this Survey first.
  select * into strict v_survey from public.surveys where id = new.survey_id;
  if v_survey.authz_version = 1 and v_survey.owner_id <> new.owner_id then
    raise exception 'observation owner must own the legacy survey' using errcode = '23514';
  end if;
  if v_survey.authz_version = 2 and tg_op = 'INSERT' and new.owner_id <> auth.uid() then
    raise exception 'v2 observation legacy owner must be the calling credential' using errcode = '23514';
  end if;
  perform private.assert_location_in_site(new.location_id, v_survey.site_id);
  return new;
end;
$$;

create or replace function public.correct_survey_place(
  p_survey_id uuid, p_site_id uuid, p_location_id uuid, p_reason text
)
returns void language plpgsql security definer set search_path = ''
as $$
declare v_survey public.surveys%rowtype; v_orphans integer;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'place_change_requires_reason' using errcode = '23514';
  end if;
  if not coalesce(private.can_read_survey(p_survey_id), false) then
    raise exception 'survey_not_found' using errcode = 'P0002';
  end if;
  v_survey := private.lock_survey_scope(p_survey_id);
  if not coalesce(private.can_read_survey(p_survey_id), false)
     or not coalesce(private.can_manage_survey(p_survey_id), false) then
    raise exception 'survey_not_found' using errcode = 'P0002';
  end if;
  if v_survey.site_id = p_site_id and v_survey.location_id is not distinct from p_location_id then
    raise exception 'place_unchanged' using errcode = '23514';
  end if;
  if v_survey.site_id <> p_site_id then
    select count(*) into v_orphans from public.observations o
      left join public.locations l on l.id = o.location_id
      where o.survey_id = p_survey_id and o.location_id is not null
        and (l.id is null or l.site_id <> p_site_id);
    if v_orphans > 0 then
      raise exception 'observations_outside_new_site:%', v_orphans using errcode = '23514';
    end if;
  end if;
  perform set_config('satoyama.change_reason', btrim(p_reason), true);
  update public.surveys set site_id = p_site_id, location_id = p_location_id where id = p_survey_id;
end;
$$;

create or replace function public.correct_observation_place(
  p_observation_id uuid, p_location_id uuid, p_reason text
)
returns void language plpgsql security definer set search_path = ''
as $$
declare v_observation public.observations%rowtype; v_survey_id uuid;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'place_change_requires_reason' using errcode = '23514';
  end if;
  select survey_id into v_survey_id from public.observations where id = p_observation_id;
  if not coalesce(private.can_read_survey(v_survey_id), false) then
    raise exception 'observation_not_found' using errcode = 'P0002';
  end if;
  perform private.lock_survey_scope(v_survey_id);
  select * into strict v_observation from public.observations where id = p_observation_id for update;
  -- Mirror both USING and WITH CHECK of the existing Observation policy.
  if not coalesce(private.can_write_survey_data(v_survey_id), false)
     or not private.is_current_participant(v_observation.creator_participant_id) then
    raise exception 'observation_write_unavailable' using errcode = '42501';
  end if;
  if v_observation.location_id is not distinct from p_location_id then
    raise exception 'place_unchanged' using errcode = '23514';
  end if;
  perform set_config('satoyama.change_reason', btrim(p_reason), true);
  update public.observations set location_id = p_location_id where id = p_observation_id;
end;
$$;

-- Narrow transition catalog. Only an eligible legacy Survey owner can request
-- the entire entry catalog; it survives removal of the owner's Site role.
create function public.get_legacy_survey_place_catalog(p_survey_id uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare v_site public.sites%rowtype; v_site_id uuid; v_locations jsonb;
begin
  select site_id into v_site_id from public.surveys
    where id = p_survey_id and authz_version = 1 and private.current_is_legacy_owner(owner_id);
  if not found then raise exception 'legacy_survey_owner_required' using errcode = '42501'; end if;
  select * into strict v_site from public.sites where id = v_site_id;
  if v_site.authz_version <> 2 then
    raise exception 'v2_site_required' using errcode = '23514';
  end if;
  select coalesce(jsonb_agg(private.safe_location_json(l) order by l.id), '[]'::jsonb)
    into v_locations from public.locations l where site_id = v_site_id;
  return jsonb_build_object('site', private.safe_site_json(v_site), 'locations', v_locations);
end;
$$;

-- Resolve only IDs referenced by readable history. A v1 label has never been
-- reviewed and is deliberately omitted (the application displays a placeholder).
create function public.resolve_safe_place_history_labels(p_site_ids uuid[], p_location_ids uuid[])
returns jsonb language sql stable security definer set search_path = ''
as $$
  with readable as (
    select e.* from public.place_change_events e
    where private.can_read_place_change_event(e.id)
  )
  select jsonb_build_object(
    'sites', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name))
      from public.sites s where s.id = any(p_site_ids) and s.authz_version = 2
        and exists (select 1 from readable e where s.id in (e.old_site_id, e.new_site_id))), '[]'::jsonb),
    'locations', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code))
      from public.locations l join public.sites s on s.id = l.site_id
      where l.id = any(p_location_ids) and s.authz_version = 2
        and exists (select 1 from readable e where l.id in (e.old_location_id, e.new_location_id))), '[]'::jsonb)
  )
$$;

create function public.upgrade_site_authorization(
  p_site_id uuid, p_site_review jsonb, p_location_reviews jsonb,
  p_reason text, p_correlation_id uuid default null
)
returns void language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_site public.sites%rowtype; v_actor record; v_ids uuid[];
  v_review jsonb; v_location public.locations%rowtype; v_count integer;
  v_now timestamptz := now(); v_correlation uuid := coalesce(p_correlation_id, gen_random_uuid());
  v_previous_marker text := current_setting('satoyama.site_cutover', true);
begin
  -- First acquire the shared authority scope, then resolve and lock identity.
  begin v_site := private.lock_site_authority_scope(p_site_id);
  exception when no_data_found then
    raise exception 'legacy_site_owner_required' using errcode = '42501';
  end;
  select * into strict v_actor from private.current_identity();
  if v_site.owner_id <> auth.uid() or v_actor.auth_kind <> 'permanent'
    or not private.participant_is_site_role_eligible(v_actor.participant_id) then
    raise exception 'legacy_site_owner_required' using errcode = '42501';
  end if;
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id
    where p.id = v_actor.participant_id and b.id = v_actor.binding_id
      and b.revoked_at is null for share of p, b, u;
  if not found then
    raise exception 'legacy_site_owner_required' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  select array_agg(id order by id) into v_ids from public.participants where legacy_profile_id = v_site.owner_id;
  if cardinality(v_ids) is distinct from 1 or v_ids[1] <> v_actor.participant_id
    or not private.participant_is_site_role_eligible(v_actor.participant_id) then
    raise exception 'site_owner_mapping_invalid' using errcode = '23514';
  end if;
  if v_site.authz_version <> 1 then
    raise exception 'site_cutover_requires_v1' using errcode = '23514';
  end if;
  -- Archived Sites can be migrated without reopening them. Existing archive
  -- state is preserved; 0016 continues to reject mutations on archived Sites.
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'cutover_reason_required' using errcode = '22023';
  end if;
  perform 1 from public.locations where site_id = p_site_id order by id for update;
  if jsonb_typeof(p_site_review) is distinct from 'object'
    or not (p_site_review ?& array['reviewed','name','description','habitat_types','updated_at'])
    or p_site_review->'reviewed' is distinct from 'true'::jsonb
    or jsonb_typeof(p_site_review->'name') is distinct from 'string'
    or jsonb_typeof(p_site_review->'description') not in ('string','null')
    or jsonb_typeof(p_site_review->'habitat_types') is distinct from 'array'
    or (p_site_review->>'updated_at')::timestamptz is distinct from v_site.updated_at then
    raise exception 'site_safe_review_required' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(p_site_review->'habitat_types') x where jsonb_typeof(x) <> 'string') then
    raise exception 'site_safe_review_required' using errcode = '22023';
  end if;
  if jsonb_typeof(p_location_reviews) is distinct from 'array' then
    raise exception 'complete_location_review_required' using errcode = '22023';
  end if;
  select count(*) into v_count from public.locations where site_id = p_site_id;
  if jsonb_array_length(p_location_reviews) <> v_count
    or (select count(distinct (x->>'id')::uuid) from jsonb_array_elements(p_location_reviews) x) <> v_count then
    raise exception 'complete_location_review_required' using errcode = '22023';
  end if;
  for v_review in select value from jsonb_array_elements(p_location_reviews) loop
    select * into v_location from public.locations where id = (v_review->>'id')::uuid and site_id = p_site_id;
    if not found or not (v_review ?& array['id','reviewed','name','code','location_type','parent_location_id','updated_at'])
      or v_review->'reviewed' is distinct from 'true'::jsonb
      or jsonb_typeof(v_review->'name') is distinct from 'string'
      or jsonb_typeof(v_review->'code') not in ('string','null')
      or jsonb_typeof(v_review->'location_type') is distinct from 'string'
      or (v_review->>'updated_at')::timestamptz is distinct from v_location.updated_at
      or (v_review->>'parent_location_id')::uuid is distinct from v_location.parent_location_id then
      raise exception 'complete_location_review_required' using errcode = '22023';
    end if;
    perform private.assert_location_in_site(v_location.parent_location_id, p_site_id);
  end loop;
  if exists (
    with recursive paths as (
      select id, parent_location_id, array[id] as seen, false as cycle
        from public.locations where site_id = p_site_id
      union all
      select l.id, l.parent_location_id, p.seen || l.id, l.id = any(p.seen)
        from paths p join public.locations l on l.id = p.parent_location_id where not p.cycle
    ) select 1 from paths where cycle
  ) then raise exception 'location_hierarchy_cycle' using errcode = '23514'; end if;
  if exists (select 1 from public.site_roles where site_id = p_site_id)
    or exists (select 1 from public.site_role_events where site_id = p_site_id) then
    raise exception 'site_authority_projection_not_empty' using errcode = '23514';
  end if;
  -- Existing private rows require explicit forward reconciliation. Never overwrite
  -- an earlier protected inventory or repurpose its unrelated columns.
  insert into private.site_sensitive_details
    (site_id, reference_latitude, reference_longitude, legacy_name, legacy_description, legacy_habitat_types)
    values (p_site_id, v_site.reference_latitude, v_site.reference_longitude,
      v_site.name, v_site.description, v_site.habitat_types);
  insert into private.location_sensitive_details
    (location_id, reference_latitude, reference_longitude, geometry_note,
     legacy_name, legacy_code, legacy_location_type, legacy_parent_location_id)
    select id, reference_latitude, reference_longitude, geometry_note, name, code, location_type, parent_location_id
    from public.locations where site_id = p_site_id;
  if not exists (select 1 from private.site_sensitive_details d where d.site_id = p_site_id
    and row(d.reference_latitude,d.reference_longitude,d.legacy_name,d.legacy_description,d.legacy_habitat_types)
      is not distinct from row(v_site.reference_latitude,v_site.reference_longitude,v_site.name,v_site.description,v_site.habitat_types))
    or exists (select 1 from public.locations l left join private.location_sensitive_details d on d.location_id = l.id
      where l.site_id = p_site_id and (d.location_id is null or
        row(d.reference_latitude,d.reference_longitude,d.geometry_note,d.legacy_name,d.legacy_code,d.legacy_location_type,d.legacy_parent_location_id)
        is distinct from row(l.reference_latitude,l.reference_longitude,l.geometry_note,l.name,l.code,l.location_type,l.parent_location_id))) then
    raise exception 'protected_copy_verification_failed' using errcode = '23514';
  end if;
  update public.sites set name = p_site_review->>'name', description = p_site_review->>'description',
    habitat_types = array(select jsonb_array_elements_text(p_site_review->'habitat_types')),
    reference_latitude = null, reference_longitude = null where id = p_site_id;
  -- Clear codes together so reviewed code swaps do not hit the active unique index.
  update public.locations set code = null where site_id = p_site_id;
  for v_review in select value from jsonb_array_elements(p_location_reviews) loop
    update public.locations set name = v_review->>'name', code = v_review->>'code',
      location_type = (v_review->>'location_type')::public.location_type,
      reference_latitude = null, reference_longitude = null, geometry_note = null
      where id = (v_review->>'id')::uuid and site_id = p_site_id;
  end loop;
  insert into public.site_roles (site_id, participant_id, role, status, valid_from, valid_until,
    generation, granted_by_participant_id, grant_reason)
    values (p_site_id, v_actor.participant_id, 'steward', 'active', v_now, null, 1,
      v_actor.participant_id, 'initial_site_cutover_steward');
  insert into public.site_role_events (site_id, participant_id, action, role_after, status_after,
    valid_from, valid_until, generation, actor_participant_id, reason, correlation_id)
    values (p_site_id, v_actor.participant_id, 'granted', 'steward', 'active', v_now, null, 1,
      v_actor.participant_id, 'initial_site_cutover_steward', v_correlation);
  perform private.insert_security_audit('site_authz_upgraded', 'participant', v_actor.participant_id,
    auth.uid(), v_actor.binding_id, v_actor.binding_epoch, 'site', p_site_id, p_reason, v_correlation);
  perform set_config('satoyama.site_cutover', p_site_id::text, true);
  -- Last data mutation. Any failure rolls back inventory, safe rows, role, event and audit.
  update public.sites set authz_version = 2 where id = p_site_id;
  perform set_config('satoyama.site_cutover', coalesce(v_previous_marker, ''), true);
end;
$$;

create or replace function private.enforce_site_authority_foundation()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare v_creator_ids uuid[];
begin
  if tg_op = 'INSERT' then
    if new.authz_version not in (1, 2) then
      raise exception 'site_authz_version_invalid' using errcode = '23514';
    end if;
    select array_agg(p.id order by p.id) into v_creator_ids
      from public.participants p where p.legacy_profile_id = new.owner_id;
    if cardinality(v_creator_ids) is distinct from 1 then
      raise exception 'site_creator_participant_mapping_invalid' using errcode = '23514';
    end if;
    if new.creator_participant_id is not null
       and new.creator_participant_id <> v_creator_ids[1] then
      raise exception 'site_creator_participant_mismatch' using errcode = '23514';
    end if;
    new.creator_participant_id := v_creator_ids[1];
    return new;
  end if;
  if new.creator_participant_id is distinct from old.creator_participant_id then
    raise exception 'site_creator_participant_immutable' using errcode = '23514';
  end if;
  if old.authz_version = 2 and new.authz_version <> 2 then
    raise exception 'site_authz_downgrade_forbidden' using errcode = '23514';
  end if;
  return new;
end;
$$;

-- The invoker role AND the scoped marker are required, never the GUC alone.
create function private.guard_site_cutover()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if new.authz_version <> old.authz_version and (
    current_user is distinct from (select pg_catalog.pg_get_userbyid(proowner) from pg_catalog.pg_proc
      where oid = 'public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid)'::regprocedure)
    or current_setting('satoyama.site_cutover', true) is distinct from new.id::text
  ) then raise exception 'site_authz_version_server_controlled' using errcode = '42501'; end if;
  return new;
end;
$$;
revoke execute on function private.guard_site_cutover() from public, anon, authenticated;
create trigger sites_01_guard_cutover before update on public.sites
  for each row execute function private.guard_site_cutover();

revoke execute on function public.get_legacy_survey_place_catalog(uuid) from public, anon;
revoke execute on function public.resolve_safe_place_history_labels(uuid[], uuid[]) from public, anon;
revoke execute on function public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid) from public, anon;
grant execute on function public.get_legacy_survey_place_catalog(uuid) to authenticated;
grant execute on function public.resolve_safe_place_history_labels(uuid[], uuid[]) to authenticated;
grant execute on function public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid) to authenticated;

commit;
