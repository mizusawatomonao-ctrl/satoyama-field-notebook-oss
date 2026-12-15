-- 0015_site_authority_roles
-- S1.2: Site v2 authority projection/history and version-exclusive base-table
-- RLS. Safe Site/Location reads and the production v1 -> v2 cutover remain
-- deliberately unavailable until later S1 slices.

begin;

create type public.site_role as enum ('viewer', 'steward');
create type public.site_role_status as enum ('active', 'revoked');
create type public.site_role_event_action as enum ('granted', 'role_changed', 'revoked');

-- -------------------------------------------------------------------------
-- Current Site authority projection and immutable domain history.
-- -------------------------------------------------------------------------
create table public.site_roles (
  site_id uuid not null references public.sites (id) on delete restrict,
  participant_id uuid not null references public.participants (id) on delete restrict,
  role public.site_role not null,
  status public.site_role_status not null default 'active',
  valid_from timestamptz not null default now(),
  valid_until timestamptz,
  generation bigint not null check (generation > 0),
  granted_at timestamptz not null default now(),
  granted_by_participant_id uuid not null references public.participants (id) on delete restrict,
  grant_reason text not null check (char_length(btrim(grant_reason)) between 1 and 2000),
  revoked_at timestamptz,
  revoked_by_participant_id uuid references public.participants (id) on delete restrict,
  revoke_reason text check (
    revoke_reason is null or char_length(btrim(revoke_reason)) between 1 and 2000
  ),
  updated_at timestamptz not null default now(),
  primary key (site_id, participant_id),
  constraint site_roles_interval check (valid_until is null or valid_until > valid_from),
  constraint site_roles_steward_no_expiry check (role <> 'steward' or valid_until is null),
  constraint site_roles_status_shape check (
    (status = 'active' and revoked_at is null and revoked_by_participant_id is null and revoke_reason is null)
    or
    (status = 'revoked' and revoked_at is not null and revoked_by_participant_id is not null and revoke_reason is not null)
  )
);

create index site_roles_participant_active_idx
  on public.site_roles (participant_id, site_id, role, valid_from, valid_until)
  where status = 'active';
create index site_roles_site_active_steward_idx
  on public.site_roles (site_id, participant_id)
  where status = 'active' and role = 'steward';

create table public.site_role_events (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites (id) on delete restrict,
  participant_id uuid not null references public.participants (id) on delete restrict,
  action public.site_role_event_action not null,
  role_before public.site_role,
  role_after public.site_role,
  status_before public.site_role_status,
  status_after public.site_role_status not null,
  valid_from timestamptz not null,
  valid_until timestamptz,
  generation bigint not null check (generation > 0),
  actor_participant_id uuid not null references public.participants (id) on delete restrict,
  occurred_at timestamptz not null default now(),
  reason text not null check (char_length(btrim(reason)) between 1 and 2000),
  correlation_id uuid not null,
  constraint site_role_events_version_key unique (site_id, participant_id, generation),
  constraint site_role_events_interval check (valid_until is null or valid_until > valid_from),
  constraint site_role_events_steward_no_expiry check (
    role_after is distinct from 'steward' or valid_until is null
  ),
  constraint site_role_events_action_shape check (
    (action = 'granted' and role_before is null and role_after is not null
      and status_before is null and status_after = 'active')
    or
    (action = 'role_changed' and role_before is not null and role_after is not null
      and role_before <> role_after and status_before = 'active' and status_after = 'active')
    or
    (action = 'revoked' and role_before is not null and role_after is null
      and status_before = 'active' and status_after = 'revoked')
  )
);

create index site_role_events_participant_idx
  on public.site_role_events (participant_id, site_id, occurred_at desc);
create index site_role_events_correlation_idx
  on public.site_role_events (correlation_id, occurred_at);

comment on table public.site_roles is
  'Current Site v2 authorization projection. Expiry is evaluated against server now(); v1 Sites never consult this table.';
comment on table public.site_role_events is
  'Immutable, typed Site authority history maintained transactionally with site_roles.';

create trigger site_role_events_append_only
  before update or delete on public.site_role_events
  for each row execute function private.reject_history_mutation();

-- -------------------------------------------------------------------------
-- Site authority helpers. Permanent Account eligibility reuses the canonical
-- PR2 helper; global-administrator membership itself grants no Site authority.
-- -------------------------------------------------------------------------
create or replace function private.participant_is_site_role_eligible(
  p_participant_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.participant_is_admin_eligible(p_participant_id)
$$;

revoke execute on function private.participant_is_site_role_eligible(uuid)
  from public, anon, authenticated;

create or replace function private.has_active_site_role(
  p_site_id uuid,
  p_participant_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.sites s
      join public.site_roles sr on sr.site_id = s.id
     where s.id = p_site_id
       and s.authz_version = 2
       and sr.participant_id = p_participant_id
       and sr.status = 'active'
       and sr.valid_from <= pg_catalog.now()
       and (sr.valid_until is null or pg_catalog.now() < sr.valid_until)
       and private.participant_is_site_role_eligible(sr.participant_id)
  )
$$;

create or replace function private.is_active_site_steward(
  p_site_id uuid,
  p_participant_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.sites s
      join public.site_roles sr on sr.site_id = s.id
     where s.id = p_site_id
       and s.authz_version = 2
       and sr.participant_id = p_participant_id
       and sr.role = 'steward'
       and sr.status = 'active'
       and sr.valid_from <= pg_catalog.now()
       and sr.valid_until is null
       and private.participant_is_site_role_eligible(sr.participant_id)
  )
$$;

revoke execute on function private.has_active_site_role(uuid, uuid)
  from public, anon, authenticated;
revoke execute on function private.is_active_site_steward(uuid, uuid)
  from public, anon, authenticated;

-- Every Site authority mutation takes this row lock before rechecking actor
-- authority. The same lock is also the natural serialization point for later
-- cutover/archive/mutation slices.
create or replace function private.lock_site_authority_scope(p_site_id uuid)
returns public.sites
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_site public.sites%rowtype;
begin
  select * into v_site
    from public.sites
   where id = p_site_id
   for update;
  if not found then
    raise exception 'site_not_found' using errcode = 'no_data_found';
  end if;
  return v_site;
end;
$$;

revoke execute on function private.lock_site_authority_scope(uuid)
  from public, anon, authenticated;

-- -------------------------------------------------------------------------
-- Narrow Site authority mutation RPCs.
-- -------------------------------------------------------------------------
create or replace function public.grant_site_role(
  p_site_id uuid,
  p_participant_id uuid,
  p_role public.site_role,
  p_valid_until timestamptz,
  p_reason text,
  p_correlation_id uuid default null
)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_site public.sites%rowtype;
  v_old public.site_roles%rowtype;
  v_generation bigint;
  v_now timestamptz := pg_catalog.now();
  v_action public.site_role_event_action;
  v_old_effective boolean := false;
  v_other_stewards bigint;
  v_correlation_id uuid := coalesce(p_correlation_id, gen_random_uuid());
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'site_role_reason_required' using errcode = '22023';
  end if;
  if p_role is null then
    raise exception 'site_role_required' using errcode = '22023';
  end if;
  if p_role = 'steward' and p_valid_until is not null then
    raise exception 'site_steward_expiry_forbidden' using errcode = '22023';
  end if;
  if p_role = 'viewer' and p_valid_until is not null and p_valid_until <= v_now then
    raise exception 'site_viewer_expiry_invalid' using errcode = '22023';
  end if;

  -- Resolve once to reject missing canonical identity, then resolve again after
  -- the potentially-blocking Site lock so a stale binding cannot be reused.
  select * into strict v_actor from private.current_identity();
  v_site := private.lock_site_authority_scope(p_site_id);
  select * into strict v_actor from private.current_identity();

  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = 'check_violation';
  end if;
  if not private.is_active_site_steward(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  if not private.participant_is_site_role_eligible(p_participant_id) then
    raise exception 'site_role_target_ineligible' using errcode = '22023';
  end if;

  select * into v_old
    from public.site_roles
   where site_id = p_site_id
     and participant_id = p_participant_id
   for update;

  if found then
    v_old_effective := v_old.status = 'active'
      and v_old.valid_from <= v_now
      and (v_old.valid_until is null or v_now < v_old.valid_until)
      and private.participant_is_site_role_eligible(v_old.participant_id);

    if v_old_effective
       and v_old.role = p_role
       and v_old.valid_until is not distinct from p_valid_until then
      return v_old.generation;
    end if;
  end if;

  -- A steward -> viewer change is authority removal and must obey the same
  -- last-steward invariant as explicit revocation.
  if v_old_effective and v_old.role = 'steward' and p_role <> 'steward' then
    select count(*) into v_other_stewards
      from public.site_roles sr
     where sr.site_id = p_site_id
       and sr.participant_id <> p_participant_id
       and sr.role = 'steward'
       and sr.status = 'active'
       and sr.valid_from <= v_now
       and sr.valid_until is null
       and private.participant_is_site_role_eligible(sr.participant_id);
    if v_other_stewards < 1 then
      raise exception 'last_active_site_steward'
        using errcode = 'check_violation';
    end if;
  end if;

  v_generation := coalesce(v_old.generation, 0) + 1;
  v_action := case
    when v_old_effective and v_old.role <> p_role
      then 'role_changed'::public.site_role_event_action
    else 'granted'::public.site_role_event_action
  end;

  insert into public.site_roles (
    site_id, participant_id, role, status, valid_from, valid_until, generation,
    granted_at, granted_by_participant_id, grant_reason,
    revoked_at, revoked_by_participant_id, revoke_reason, updated_at
  ) values (
    p_site_id, p_participant_id, p_role, 'active', v_now, p_valid_until, v_generation,
    v_now, v_actor.participant_id, btrim(p_reason),
    null, null, null, v_now
  ) on conflict (site_id, participant_id) do update set
    role = excluded.role,
    status = 'active',
    valid_from = excluded.valid_from,
    valid_until = excluded.valid_until,
    generation = excluded.generation,
    granted_at = excluded.granted_at,
    granted_by_participant_id = excluded.granted_by_participant_id,
    grant_reason = excluded.grant_reason,
    revoked_at = null,
    revoked_by_participant_id = null,
    revoke_reason = null,
    updated_at = excluded.updated_at;

  insert into public.site_role_events (
    site_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason, correlation_id
  ) values (
    p_site_id,
    p_participant_id,
    v_action,
    case when v_action = 'role_changed' then v_old.role else null end,
    p_role,
    case when v_action = 'role_changed' then v_old.status else null end,
    'active',
    v_now,
    p_valid_until,
    v_generation,
    v_actor.participant_id,
    btrim(p_reason),
    v_correlation_id
  );

  return v_generation;
end;
$$;

create or replace function public.revoke_site_role(
  p_site_id uuid,
  p_participant_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_site public.sites%rowtype;
  v_old public.site_roles%rowtype;
  v_generation bigint;
  v_now timestamptz := pg_catalog.now();
  v_other_stewards bigint;
  v_correlation_id uuid := coalesce(p_correlation_id, gen_random_uuid());
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'site_role_reason_required' using errcode = '22023';
  end if;

  select * into strict v_actor from private.current_identity();
  v_site := private.lock_site_authority_scope(p_site_id);
  select * into strict v_actor from private.current_identity();

  if v_site.authz_version <> 2 then
    raise exception 'v2_site_required' using errcode = 'check_violation';
  end if;
  if not private.is_active_site_steward(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;

  select * into v_old
    from public.site_roles
   where site_id = p_site_id
     and participant_id = p_participant_id
   for update;
  if not found or v_old.status <> 'active' then
    raise exception 'active_site_role_required' using errcode = 'no_data_found';
  end if;

  if v_old.role = 'steward'
     and v_old.valid_from <= v_now
     and v_old.valid_until is null
     and private.participant_is_site_role_eligible(v_old.participant_id) then
    select count(*) into v_other_stewards
      from public.site_roles sr
     where sr.site_id = p_site_id
       and sr.participant_id <> p_participant_id
       and sr.role = 'steward'
       and sr.status = 'active'
       and sr.valid_from <= v_now
       and sr.valid_until is null
       and private.participant_is_site_role_eligible(sr.participant_id);
    if v_other_stewards < 1 then
      raise exception 'last_active_site_steward'
        using errcode = 'check_violation';
    end if;
  end if;

  v_generation := v_old.generation + 1;
  update public.site_roles
     set status = 'revoked',
         generation = v_generation,
         revoked_at = v_now,
         revoked_by_participant_id = v_actor.participant_id,
         revoke_reason = btrim(p_reason),
         updated_at = v_now
   where site_id = p_site_id
     and participant_id = p_participant_id;

  insert into public.site_role_events (
    site_id, participant_id, action, role_before, role_after,
    status_before, status_after, valid_from, valid_until, generation,
    actor_participant_id, reason, correlation_id
  ) values (
    p_site_id,
    p_participant_id,
    'revoked',
    v_old.role,
    null,
    v_old.status,
    'revoked',
    v_old.valid_from,
    v_old.valid_until,
    v_generation,
    v_actor.participant_id,
    btrim(p_reason),
    v_correlation_id
  );

  return v_generation;
end;
$$;

revoke execute on function public.grant_site_role(
  uuid, uuid, public.site_role, timestamptz, text, uuid
) from public, anon;
revoke execute on function public.revoke_site_role(uuid, uuid, text, uuid)
  from public, anon;
grant execute on function public.grant_site_role(
  uuid, uuid, public.site_role, timestamptz, text, uuid
) to authenticated;
grant execute on function public.revoke_site_role(uuid, uuid, text, uuid)
  to authenticated;

-- -------------------------------------------------------------------------
-- Authority tables are RPC-only. No direct client reads or writes are part of
-- the S1.2 surface; future safe catalog RPCs use security-definer helpers.
-- -------------------------------------------------------------------------
alter table public.site_roles enable row level security;
alter table public.site_role_events enable row level security;

revoke all on table public.site_roles from anon, authenticated;
revoke all on table public.site_role_events from anon, authenticated;

-- -------------------------------------------------------------------------
-- Mutually-exclusive Site/Location base-table RLS.
--
-- v1 remains legacy owner-only. v2 receives no base-table client path in
-- S1.2, including for viewer/steward roles. Safe reads arrive in S1.3.
-- -------------------------------------------------------------------------
drop policy if exists sites_select_own on public.sites;
drop policy if exists sites_insert_own on public.sites;
drop policy if exists sites_update_own on public.sites;

create policy sites_select_v1_legacy_owner on public.sites
  for select to authenticated
  using (
    authz_version = 1
    and owner_id = (select auth.uid())
  );

create policy sites_insert_v1_legacy_owner on public.sites
  for insert to authenticated
  with check (
    authz_version = 1
    and owner_id = (select auth.uid())
  );

create policy sites_update_v1_legacy_owner on public.sites
  for update to authenticated
  using (
    authz_version = 1
    and owner_id = (select auth.uid())
  )
  with check (
    authz_version = 1
    and owner_id = (select auth.uid())
  );

drop policy if exists locations_select_own_site on public.locations;
drop policy if exists locations_insert_own_site on public.locations;
drop policy if exists locations_update_own_site on public.locations;

create policy locations_select_v1_legacy_owner on public.locations
  for select to authenticated
  using (
    exists (
      select 1
        from public.sites s
       where s.id = locations.site_id
         and s.authz_version = 1
         and s.owner_id = (select auth.uid())
    )
  );

create policy locations_insert_v1_legacy_owner on public.locations
  for insert to authenticated
  with check (
    exists (
      select 1
        from public.sites s
       where s.id = locations.site_id
         and s.authz_version = 1
         and s.owner_id = (select auth.uid())
    )
  );

create policy locations_update_v1_legacy_owner on public.locations
  for update to authenticated
  using (
    exists (
      select 1
        from public.sites s
       where s.id = locations.site_id
         and s.authz_version = 1
         and s.owner_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1
        from public.sites s
       where s.id = locations.site_id
         and s.authz_version = 1
         and s.owner_id = (select auth.uid())
    )
  );

commit;
