begin;

create table private.survey_area_schemes (
  id uuid primary key default gen_random_uuid(),
  program_id uuid not null references public.programs(id) on update restrict on delete restrict,
  site_id uuid not null references public.sites(id) on update restrict on delete restrict,
  name text not null check (btrim(name) <> ''),
  creator_participant_id uuid not null references public.participants(id) on update restrict on delete restrict,
  created_at timestamptz not null default now(),
  archived_at timestamptz
);

create table private.survey_area_scheme_versions (
  id uuid primary key default gen_random_uuid(),
  scheme_id uuid not null references private.survey_area_schemes(id) on update restrict on delete restrict,
  revision_no integer not null check (revision_no > 0),
  edition_label text not null check (btrim(edition_label) <> ''),
  effective_from date,
  state text not null default 'draft' check (state in ('draft', 'published', 'retired')),
  source_ref text,
  change_reason text,
  published_by uuid references public.participants(id) on update restrict on delete restrict,
  published_at timestamptz,
  retired_by uuid references public.participants(id) on update restrict on delete restrict,
  retired_at timestamptz,
  retired_reason text,
  unique (scheme_id, revision_no),
  constraint survey_area_version_publication check (
    case when state = 'draft' then
      published_by is null and published_at is null
    else
      published_by is not null and published_at is not null and isfinite(published_at)
      and effective_from is not null and isfinite(effective_from)
      and change_reason is not null and btrim(change_reason) <> ''
    end
  ),
  constraint survey_area_version_retirement check (
    case when state = 'retired' then
      retired_by is not null and retired_at is not null and isfinite(retired_at)
      and retired_at >= published_at and retired_reason is not null and btrim(retired_reason) <> ''
    else
      retired_by is null and retired_at is null and retired_reason is null
    end
  )
);

create unique index survey_area_one_published_version
  on private.survey_area_scheme_versions (scheme_id) where state = 'published';

create table private.survey_areas (
  id uuid primary key default gen_random_uuid(),
  scheme_version_id uuid not null references private.survey_area_scheme_versions(id) on update restrict on delete restrict,
  -- Derived by the trigger from the locked version and its immutable lineage.
  site_id uuid not null,
  code text not null check (btrim(code) <> ''),
  label text not null check (btrim(label) <> ''),
  area_type text not null check (area_type in ('section', 'route', 'point')),
  display_order integer not null,
  unique (scheme_version_id, code),
  unique (id, site_id)
);

create table private.survey_area_location_links (
  area_id uuid not null,
  location_id uuid not null references public.locations(id) on update restrict on delete restrict,
  site_id uuid not null,
  relation text not null check (btrim(relation) <> ''),
  source_ref text,
  primary key (area_id, location_id),
  -- A draft area can move to another Field only after its links are removed.
  -- The FK also enforces this when a link and an area move race.
  foreign key (area_id, site_id) references private.survey_areas(id, site_id)
    on update restrict on delete restrict
);

create index survey_area_schemes_program_id_idx on private.survey_area_schemes (program_id);
create index survey_area_schemes_site_id_idx on private.survey_area_schemes (site_id);
create index survey_area_schemes_creator_idx on private.survey_area_schemes (creator_participant_id);
create index survey_area_versions_published_by_idx on private.survey_area_scheme_versions (published_by);
create index survey_area_versions_retired_by_idx on private.survey_area_scheme_versions (retired_by);
create index survey_area_location_links_area_site_idx on private.survey_area_location_links (area_id, site_id);
create index survey_area_location_links_location_id_idx on private.survey_area_location_links (location_id);

create function private.guard_survey_area_scheme_scope()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.id, new.program_id, new.site_id) is distinct from (old.id, old.program_id, old.site_id) then
    raise exception 'survey_area_scheme_scope_immutable' using errcode = '23514';
  end if;
  return new;
end;
$$;

create function private.guard_survey_area_version()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    -- Keeping even unused draft rows reserves their revision numbers.
    raise exception 'survey_area_version_delete_forbidden' using errcode = '23514';
  end if;
  if tg_op = 'INSERT' then
    if new.state is distinct from 'draft' then
      raise exception 'survey_area_version_must_start_draft' using errcode = '23514';
    end if;
    return new;
  end if;
  if (new.id, new.scheme_id, new.revision_no) is distinct from (old.id, old.scheme_id, old.revision_no) then
    raise exception 'survey_area_version_identity_immutable' using errcode = '23514';
  end if;
  if old.state = 'draft' and new.state in ('draft', 'published') then
    return new;
  end if;
  if old.state = 'published' and new.state = 'retired'
    and (new.edition_label, new.effective_from, new.source_ref, new.change_reason, new.published_by, new.published_at)
      is not distinct from
        (old.edition_label, old.effective_from, old.source_ref, old.change_reason, old.published_by, old.published_at) then
    return new;
  end if;
  raise exception 'survey_area_version_change_forbidden' using errcode = '23514';
end;
$$;

create function private.lock_draft_survey_area_versions(p_version_ids uuid[])
returns void language plpgsql set search_path = '' as $$
declare
  parent_version_id uuid;
  parent_state text;
begin
  -- The locking read returns the current row after a wait at READ COMMITTED.
  -- At stricter isolation levels a concurrent update can instead abort the transaction.
  for parent_version_id in
    select distinct id from unnest(p_version_ids) as ids(id) where id is not null order by id
  loop
    select state into parent_state from private.survey_area_scheme_versions
    where id = parent_version_id for no key update;
    if not found then
      raise exception 'survey_area_version_missing' using errcode = '23503';
    end if;
    if parent_state <> 'draft' then
      raise exception 'survey_area_version_children_frozen' using errcode = '23514';
    end if;
  end loop;
end;
$$;

create function private.guard_survey_area()
returns trigger language plpgsql set search_path = '' as $$
declare
  old_version_id uuid;
  new_version_id uuid;
begin
  if tg_op <> 'INSERT' then old_version_id := old.scheme_version_id; end if;
  if tg_op <> 'DELETE' then new_version_id := new.scheme_version_id; end if;
  perform private.lock_draft_survey_area_versions(array[old_version_id, new_version_id]);
  if tg_op = 'DELETE' then return old; end if;

  select s.site_id into new.site_id
  from private.survey_area_scheme_versions v
  join private.survey_area_schemes s on s.id = v.scheme_id
  where v.id = new_version_id;
  return new;
end;
$$;

create function private.guard_survey_area_location_link()
returns trigger language plpgsql set search_path = '' as $$
declare
  old_area_id uuid;
  new_area_id uuid;
  parent_area record;
  parent_version_ids uuid[] := '{}';
  area_site_id uuid;
  location_site_id uuid;
begin
  if tg_op <> 'INSERT' then old_area_id := old.area_id; end if;
  if tg_op <> 'DELETE' then new_area_id := new.area_id; end if;
  -- A non-key area update can change the version even when the Field stays the same.
  for parent_area in
    select id, scheme_version_id, site_id from private.survey_areas
    where id in (old_area_id, new_area_id) order by id for share
  loop
    parent_version_ids := array_append(parent_version_ids, parent_area.scheme_version_id);
    if parent_area.id = new_area_id then area_site_id := parent_area.site_id; end if;
  end loop;
  perform private.lock_draft_survey_area_versions(parent_version_ids);
  if tg_op = 'DELETE' then return old; end if;
  if area_site_id is null then
    raise exception 'survey_area_missing' using errcode = '23503';
  end if;

  -- Keep the exact Location row through FK validation. Its site_id is already
  -- immutable under locations_enforce_hierarchy, and RESTRICT prevents replacement.
  select site_id into location_site_id from public.locations
  where id = new.location_id for key share;
  if not found then
    raise exception 'survey_area_location_missing' using errcode = '23503';
  end if;
  if location_site_id is distinct from area_site_id then
    raise exception 'survey_area_location_field_mismatch' using errcode = '23514';
  end if;
  new.site_id := area_site_id;
  return new;
end;
$$;

create function private.reject_survey_area_truncate()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'survey_area_truncate_forbidden' using errcode = '23514';
end;
$$;

create trigger survey_area_scheme_scope_guard before update on private.survey_area_schemes
  for each row execute function private.guard_survey_area_scheme_scope();
create trigger survey_area_version_guard before insert or update or delete on private.survey_area_scheme_versions
  for each row execute function private.guard_survey_area_version();
create trigger survey_area_guard before insert or update or delete on private.survey_areas
  for each row execute function private.guard_survey_area();
create trigger survey_area_location_link_guard before insert or update or delete on private.survey_area_location_links
  for each row execute function private.guard_survey_area_location_link();
create trigger survey_area_version_truncate_guard before truncate on private.survey_area_scheme_versions
  for each statement execute function private.reject_survey_area_truncate();
create trigger survey_area_truncate_guard before truncate on private.survey_areas
  for each statement execute function private.reject_survey_area_truncate();
create trigger survey_area_location_link_truncate_guard before truncate on private.survey_area_location_links
  for each statement execute function private.reject_survey_area_truncate();

alter table private.survey_area_schemes enable row level security;
alter table private.survey_area_scheme_versions enable row level security;
alter table private.survey_areas enable row level security;
alter table private.survey_area_location_links enable row level security;

revoke all on table private.survey_area_schemes, private.survey_area_scheme_versions,
  private.survey_areas, private.survey_area_location_links from public, anon, authenticated, service_role;
revoke all on function private.guard_survey_area_scheme_scope(), private.guard_survey_area_version(),
  private.lock_draft_survey_area_versions(uuid[]), private.guard_survey_area(),
  private.guard_survey_area_location_link(), private.reject_survey_area_truncate()
  from public, anon, authenticated, service_role;

-- Remove any environment-specific default ACL grants on these objects only.
do $$
declare
  granted_acl record;
begin
  for granted_acl in
    select 'table' as kind, c.oid::regclass::text as object_name, r.rolname
    from pg_class c cross join lateral aclexplode(c.relacl) a
    join pg_roles r on r.oid = a.grantee and r.oid <> c.relowner
    where c.oid in ('private.survey_area_schemes'::regclass, 'private.survey_area_scheme_versions'::regclass,
      'private.survey_areas'::regclass, 'private.survey_area_location_links'::regclass)
    union
    select 'function', p.oid::regprocedure::text, r.rolname
    from pg_proc p cross join lateral aclexplode(p.proacl) a
    join pg_roles r on r.oid = a.grantee and r.oid <> p.proowner
    where p.oid in ('private.guard_survey_area_scheme_scope()'::regprocedure, 'private.guard_survey_area_version()'::regprocedure,
      'private.lock_draft_survey_area_versions(uuid[])'::regprocedure, 'private.guard_survey_area()'::regprocedure,
      'private.guard_survey_area_location_link()'::regprocedure, 'private.reject_survey_area_truncate()'::regprocedure)
  loop
    execute format('revoke all on %s %s from %I', granted_acl.kind, granted_acl.object_name, granted_acl.rolname);
  end loop;
end;
$$;

commit;
