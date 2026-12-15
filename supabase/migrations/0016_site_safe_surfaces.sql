-- S1.3: v2 Site/Location RPC-only safe catalog and mutation boundary.
begin;

-- The v1-only INSERT RLS policy remains the gate for direct authenticated
-- statements. The foundation trigger still validates creator mapping; a second
-- invoker trigger below also rejects v2 INSERT unless running under the owner
-- of the narrow SECURITY DEFINER create_site_v2 RPC.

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
  if new.authz_version <> old.authz_version then
    raise exception 'site_authz_version_server_controlled' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- A single, explicit safe-place serialization contract for later surfaces.
create function private.safe_site_json(p_site public.sites)
returns jsonb language sql immutable set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'id', p_site.id, 'name', p_site.name,
    'description', p_site.description, 'habitat_types', p_site.habitat_types,
    'archived_at', p_site.archived_at,
    'created_at', p_site.created_at, 'updated_at', p_site.updated_at
  )
$$;
create function private.safe_location_json(p_location public.locations)
returns jsonb language sql immutable set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'id', p_location.id, 'site_id', p_location.site_id,
    'parent_location_id', p_location.parent_location_id,
    'location_type', p_location.location_type, 'code', p_location.code,
    'name', p_location.name, 'archived_at', p_location.archived_at,
    'created_at', p_location.created_at, 'updated_at', p_location.updated_at
  )
$$;
revoke execute on function private.safe_site_json(public.sites)
  from public, anon, authenticated;
revoke execute on function private.safe_location_json(public.locations)
  from public, anon, authenticated;

create function public.list_accessible_sites_safe()
returns setof jsonb language plpgsql stable security definer set search_path = ''
as $$
declare v_actor record;
begin
  select * into strict v_actor from private.current_identity();
  if not private.participant_is_site_role_eligible(v_actor.participant_id) then
    raise exception 'eligible_account_required' using errcode = '42501';
  end if;
  return query
    select private.safe_site_json(s)
      from public.sites s
      join public.site_roles sr on sr.site_id = s.id
     where s.authz_version = 2
       and sr.participant_id = v_actor.participant_id
       and sr.status = 'active'
       and sr.valid_from <= pg_catalog.now()
       and (sr.valid_until is null or pg_catalog.now() < sr.valid_until)
     order by s.name, s.id;
end;
$$;

create function public.get_site_safe_catalog(p_site_id uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare v_actor record; v_site public.sites%rowtype; v_locations jsonb;
begin
  select * into strict v_actor from private.current_identity();
  if not private.participant_is_site_role_eligible(v_actor.participant_id)
     or not private.has_active_site_role(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_role_required' using errcode = '42501';
  end if;
  select * into v_site from public.sites where id = p_site_id and authz_version = 2;
  if not found then
    raise exception 'active_site_role_required' using errcode = '42501';
  end if;
  select coalesce(pg_catalog.jsonb_agg(private.safe_location_json(l) order by l.created_at, l.id), '[]'::jsonb)
    into v_locations from public.locations l where l.site_id = p_site_id;
  return pg_catalog.jsonb_build_object('site', private.safe_site_json(v_site), 'locations', v_locations);
end;
$$;

create function public.create_site_v2(
  p_name text, p_description text default null, p_habitat_types text[] default '{}'
)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare v_actor record; v_site_id uuid; v_now timestamptz := pg_catalog.now();
begin
  select * into strict v_actor from private.current_identity();
  if not private.participant_is_site_role_eligible(v_actor.participant_id) then
    raise exception 'eligible_account_required' using errcode = '42501';
  end if;
  -- Hold the creator's active identity rows through commit so the initial
  -- steward cannot be invalidated between eligibility check and role insert.
  perform 1
    from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id
   where p.id = v_actor.participant_id
     and b.id = v_actor.binding_id
   for share of p, b, u;
  if not found then
    raise exception 'eligible_account_required' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  if not private.participant_is_site_role_eligible(v_actor.participant_id) then
    raise exception 'eligible_account_required' using errcode = '42501';
  end if;
  if nullif(pg_catalog.btrim(coalesce(p_name, '')), '') is null then
    raise exception 'safe_name_required' using errcode = '22023';
  end if;
  insert into public.sites (
    owner_id, creator_participant_id, authz_version, name, description, habitat_types
  ) values (
    auth.uid(), v_actor.participant_id, 2, p_name, p_description, coalesce(p_habitat_types, '{}')
  ) returning id into v_site_id;
  insert into public.site_roles (
    site_id, participant_id, role, status, valid_from, valid_until, generation,
    granted_at, granted_by_participant_id, grant_reason, updated_at
  ) values (
    v_site_id, v_actor.participant_id, 'steward', 'active', v_now, null, 1,
    v_now, v_actor.participant_id, 'initial_v2_site_steward', v_now
  );
  insert into public.site_role_events (
    site_id, participant_id, action, role_after, status_after, valid_from,
    valid_until, generation, actor_participant_id, occurred_at, reason, correlation_id
  ) values (
    v_site_id, v_actor.participant_id, 'granted', 'steward', 'active', v_now,
    null, 1, v_actor.participant_id, v_now, 'initial_v2_site_steward', gen_random_uuid()
  );
  return v_site_id;
end;
$$;

-- Unlike the foundation trigger, this trigger must be SECURITY INVOKER so
-- current_user distinguishes a direct authenticated statement from the
-- definer RPC. PostgreSQL role membership, not a caller-controlled GUC,
-- determines whether a client can assume the RPC owner's execution role.
create function private.guard_site_v2_insert()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if new.authz_version = 2 and current_user is distinct from (
    select pg_catalog.pg_get_userbyid(p.proowner)
      from pg_catalog.pg_proc p
     where p.oid = pg_catalog.to_regprocedure('public.create_site_v2(text,text,text[])')
  ) then
    raise exception 'site_v2_insert_not_available' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_site_v2_insert()
  from public, anon, authenticated;
create trigger sites_01_guard_v2_insert
  before insert on public.sites
  for each row execute function private.guard_site_v2_insert();

create function public.update_site_safe(
  p_site_id uuid, p_name text, p_description text, p_habitat_types text[]
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare v_actor record; v_site public.sites%rowtype;
begin
  select * into strict v_actor from private.current_identity();
  begin
    v_site := private.lock_site_authority_scope(p_site_id);
  exception when no_data_found then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end;
  select * into strict v_actor from private.current_identity();
  if not private.is_active_site_steward(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = '23514';
  end if;
  update public.sites set name = p_name, description = p_description,
    habitat_types = p_habitat_types where id = p_site_id returning * into v_site;
  return private.safe_site_json(v_site);
end;
$$;

-- Structural validation runs as the migration owner. It uses no caller RLS
-- visibility as evidence that a parent exists or belongs to this Site.
create function private.enforce_location_hierarchy_v2()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_parent_site uuid; v_cycle boolean;
begin
  if tg_op = 'UPDATE' and new.site_id is distinct from old.site_id then
    raise exception 'location_site_immutable' using errcode = '23514';
  end if;
  if new.parent_location_id is null then return new; end if;
  if new.parent_location_id = new.id then
    raise exception 'location_parent_invalid' using errcode = '23514';
  end if;
  select site_id into v_parent_site from public.locations
    where id = new.parent_location_id;
  -- A caller must not learn whether an unavailable parent UUID exists under
  -- another Site. Both cases have the same client-visible error.
  if v_parent_site is null or v_parent_site <> new.site_id then
    raise exception 'location_parent_unavailable' using errcode = '23503';
  end if;
  if tg_op = 'UPDATE' then
    with recursive ancestors as (
      select l.id, l.parent_location_id, array[l.id] as seen
        from public.locations l where l.id = new.parent_location_id
      union all
      select l.id, l.parent_location_id, a.seen || l.id
        from public.locations l join ancestors a on l.id = a.parent_location_id
       where not l.id = any(a.seen)
    )
    select exists (select 1 from ancestors where id = new.id) into v_cycle;
    if v_cycle then
      raise exception 'location_hierarchy_cycle' using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function private.enforce_location_hierarchy_v2()
  from public, anon, authenticated;
drop trigger locations_enforce_hierarchy on public.locations;
create trigger locations_enforce_hierarchy
  before insert or update of parent_location_id, site_id on public.locations
  for each row execute function private.enforce_location_hierarchy_v2();

create function public.create_location_v2(
  p_site_id uuid, p_parent_location_id uuid, p_location_type public.location_type,
  p_code text, p_name text
)
returns uuid language plpgsql volatile security definer set search_path = ''
as $$
declare v_actor record; v_site public.sites%rowtype; v_id uuid;
begin
  select * into strict v_actor from private.current_identity();
  begin
    v_site := private.lock_site_authority_scope(p_site_id);
  exception when no_data_found then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end;
  select * into strict v_actor from private.current_identity();
  if not private.is_active_site_steward(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = '23514';
  end if;
  insert into public.locations (site_id, parent_location_id, location_type, code, name)
    values (p_site_id, p_parent_location_id, p_location_type, p_code, p_name)
    returning id into v_id;
  return v_id;
end;
$$;

create function public.update_location_safe(
  p_location_id uuid, p_parent_location_id uuid,
  p_location_type public.location_type, p_code text, p_name text
)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare v_actor record; v_site public.sites%rowtype; v_location public.locations%rowtype;
  v_site_id uuid;
begin
  select * into strict v_actor from private.current_identity();
  select site_id into v_site_id from public.locations where id = p_location_id;
  if not found then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  v_site := private.lock_site_authority_scope(v_site_id);
  select * into strict v_actor from private.current_identity();
  if not private.is_active_site_steward(v_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = '23514';
  end if;
  update public.locations set parent_location_id = p_parent_location_id,
    location_type = p_location_type, code = p_code, name = p_name
    where id = p_location_id and site_id = v_site_id and archived_at is null
    returning * into v_location;
  if not found then
    raise exception 'active_location_required' using errcode = '23514';
  end if;
  return private.safe_location_json(v_location);
end;
$$;

revoke execute on function public.list_accessible_sites_safe() from public, anon;
revoke execute on function public.get_site_safe_catalog(uuid) from public, anon;
revoke execute on function public.create_site_v2(text, text, text[]) from public, anon;
revoke execute on function public.update_site_safe(uuid, text, text, text[]) from public, anon;
revoke execute on function public.create_location_v2(uuid, uuid, public.location_type, text, text) from public, anon;
revoke execute on function public.update_location_safe(uuid, uuid, public.location_type, text, text) from public, anon;
grant execute on function public.list_accessible_sites_safe() to authenticated;
grant execute on function public.get_site_safe_catalog(uuid) to authenticated;
grant execute on function public.create_site_v2(text, text, text[]) to authenticated;
grant execute on function public.update_site_safe(uuid, text, text, text[]) to authenticated;
grant execute on function public.create_location_v2(uuid, uuid, public.location_type, text, text) to authenticated;
grant execute on function public.update_location_safe(uuid, uuid, public.location_type, text, text) to authenticated;

commit;
