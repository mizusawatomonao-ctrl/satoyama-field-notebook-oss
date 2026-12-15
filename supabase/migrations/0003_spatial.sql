-- 0003_spatial
-- Site + hierarchical Location (adjacency list, no PostGIS/ltree, no fixed depth).
-- Ownership: sites.owner_id is the RLS key. locations carry NO owner_id
-- (DECISIONS B-11): ownership is derived from the parent site through a
-- single EXISTS subquery, which keeps RLS simple and leaves nothing to drift.
-- Every table in this migration has RLS enabled in this migration.

-- ===========================================================================
-- sites
-- ===========================================================================
create table public.sites (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  name text not null check (char_length(btrim(name)) between 1 and 200),
  description text check (char_length(description) <= 4000),
  reference_latitude double precision check (reference_latitude between -90 and 90),
  reference_longitude double precision check (reference_longitude between -180 and 180),
  habitat_types text[] not null default '{}',
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sites_reference_coords_pair
    check ((reference_latitude is null) = (reference_longitude is null))
);

comment on table public.sites is
  'Reusable broader field location owned by one profile. Reference coordinates are sensitive (private by default).';
comment on column public.sites.archived_at is
  'Soft delete (DECISIONS B-12). No physical delete from clients.';

create index sites_owner_id_idx on public.sites (owner_id);

create trigger sites_set_updated_at
  before update on public.sites
  for each row execute function public.set_updated_at();

alter table public.sites enable row level security;

revoke all on table public.sites from anon, authenticated;
grant select, insert, update on table public.sites to authenticated;

create policy sites_select_own
  on public.sites
  for select
  to authenticated
  using (owner_id = (select auth.uid()));

create policy sites_insert_own
  on public.sites
  for insert
  to authenticated
  with check (owner_id = (select auth.uid()));

-- with check also blocks transferring a site to another owner.
create policy sites_update_own
  on public.sites
  for update
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- ===========================================================================
-- locations
-- ===========================================================================
create table public.locations (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites (id) on delete restrict,
  parent_location_id uuid references public.locations (id) on delete restrict,
  location_type public.location_type not null default 'other',
  code text check (char_length(btrim(code)) between 1 and 50),
  name text not null check (char_length(btrim(name)) between 1 and 200),
  reference_latitude double precision check (reference_latitude between -90 and 90),
  reference_longitude double precision check (reference_longitude between -180 and 180),
  geometry_note text check (char_length(geometry_note) <= 4000),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint locations_reference_coords_pair
    check ((reference_latitude is null) = (reference_longitude is null)),
  constraint locations_not_own_parent
    check (parent_location_id is distinct from id)
);

comment on table public.locations is
  'Hierarchical spatial unit inside a site (area / sub-area / route / station ...). Parent must belong to the same site.';
comment on column public.locations.code is
  'Short label such as A or A-1; unique among active locations of a site.';

create index locations_site_parent_idx on public.locations (site_id, parent_location_id);

create unique index locations_site_code_active_uidx
  on public.locations (site_id, code)
  where code is not null and archived_at is null;

create trigger locations_set_updated_at
  before update on public.locations
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Hierarchy integrity trigger:
--   * parent must exist and belong to the same site;
--   * a location may not be moved to another site (children would drift);
--   * no cycles (a node may not become a descendant of itself).
-- Runs with the caller's privileges, so RLS applies to the parent lookup.
-- ---------------------------------------------------------------------------
create or replace function public.enforce_location_hierarchy()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_parent_site uuid;
  v_cycle boolean;
begin
  if tg_op = 'UPDATE' and new.site_id <> old.site_id then
    raise exception 'locations.site_id cannot be changed (create a new location instead)'
      using errcode = 'check_violation';
  end if;

  if new.parent_location_id is null then
    return new;
  end if;

  if new.parent_location_id = new.id then
    raise exception 'a location cannot be its own parent'
      using errcode = 'check_violation';
  end if;

  select site_id into v_parent_site
  from public.locations
  where id = new.parent_location_id;

  if v_parent_site is null then
    raise exception 'parent location % does not exist or is not accessible', new.parent_location_id
      using errcode = 'foreign_key_violation';
  end if;

  if v_parent_site <> new.site_id then
    raise exception 'parent location must belong to the same site'
      using errcode = 'check_violation';
  end if;

  if tg_op = 'UPDATE' then
    with recursive ancestors as (
      select l.id, l.parent_location_id, 1 as depth
      from public.locations l
      where l.id = new.parent_location_id
      union all
      select l.id, l.parent_location_id, a.depth + 1
      from public.locations l
      join ancestors a on l.id = a.parent_location_id
      where a.depth < 1000
    )
    select exists (select 1 from ancestors where id = new.id) into v_cycle;

    if v_cycle then
      raise exception 'location hierarchy cycle detected'
        using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_location_hierarchy() from public, anon, authenticated;

create trigger locations_enforce_hierarchy
  before insert or update of parent_location_id, site_id on public.locations
  for each row execute function public.enforce_location_hierarchy();

alter table public.locations enable row level security;

revoke all on table public.locations from anon, authenticated;
grant select, insert, update on table public.locations to authenticated;

create policy locations_select_own_site
  on public.locations
  for select
  to authenticated
  using (
    exists (
      select 1 from public.sites s
      where s.id = locations.site_id
        and s.owner_id = (select auth.uid())
    )
  );

create policy locations_insert_own_site
  on public.locations
  for insert
  to authenticated
  with check (
    exists (
      select 1 from public.sites s
      where s.id = locations.site_id
        and s.owner_id = (select auth.uid())
    )
  );

create policy locations_update_own_site
  on public.locations
  for update
  to authenticated
  using (
    exists (
      select 1 from public.sites s
      where s.id = locations.site_id
        and s.owner_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.sites s
      where s.id = locations.site_id
        and s.owner_id = (select auth.uid())
    )
  );
