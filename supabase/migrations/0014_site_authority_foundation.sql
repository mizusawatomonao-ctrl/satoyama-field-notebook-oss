-- 0014_site_authority_foundation
-- S1.1 only: establish the Site authorization-version root, immutable creator
-- provenance, and closed protected-storage tables. Site/Location RLS remains
-- the legacy owner_id-based policy from 0003_spatial.

begin;

-- -------------------------------------------------------------------------
-- Site version root and creator provenance.
-- Existing Sites remain v1. No v1 -> v2 production path is introduced here.
-- -------------------------------------------------------------------------
alter table public.sites
  add column authz_version smallint not null default 1,
  add column creator_participant_id uuid
    references public.participants (id) on delete restrict;

alter table public.sites
  add constraint sites_authz_version_known check (authz_version in (1, 2));

-- Validate the complete mapping before writing anything. The unique constraint
-- on participants.legacy_profile_id already prevents ambiguity in the normal
-- schema; counting here keeps the migration fail-closed if that invariant has
-- been damaged or a Site owner has no PR2 participant mapping.
do $$
declare
  v_owner_id uuid;
  v_mapping_count bigint;
begin
  select site_owner.owner_id, count(p.id) as mapping_count
  into v_owner_id, v_mapping_count
  from (
    select distinct owner_id
    from public.sites
  ) site_owner
  left join public.participants p
    on p.legacy_profile_id = site_owner.owner_id
  group by site_owner.owner_id
  having count(p.id) <> 1
  order by site_owner.owner_id
  limit 1;

  if found then
    raise exception 'site_creator_participant_mapping_invalid: owner %, mappings %',
      v_owner_id, v_mapping_count
      using errcode = 'check_violation';
  end if;
end;
$$;

update public.sites s
   set creator_participant_id = p.id
  from public.participants p
 where p.legacy_profile_id = s.owner_id;

do $$
begin
  if exists (
    select 1
      from public.sites s
      left join public.participants p
        on p.id = s.creator_participant_id
       and p.legacy_profile_id = s.owner_id
     where p.id is null
  ) then
    raise exception 'site_creator_participant_backfill_invalid'
      using errcode = 'check_violation';
  end if;
end;
$$;

alter table public.sites
  alter column creator_participant_id set not null;

comment on column public.sites.authz_version is
  'Authorization source of truth: 1=legacy owner_id authorization, 2=future participant plus Site-role authorization. S1.1 provides no v2 transition path.';
comment on column public.sites.creator_participant_id is
  'Immutable Site creator provenance, backfilled from the PR2 canonical legacy profile-to-participant mapping. Not an S1.1 authorization key.';

create or replace function private.enforce_site_authority_foundation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_creator_ids uuid[];
begin
  if tg_op = 'INSERT' then
    if new.authz_version <> 1 then
      raise exception 'site_v2_insert_not_available'
        using errcode = 'insufficient_privilege';
    end if;

    select array_agg(p.id order by p.id)
      into v_creator_ids
      from public.participants p
     where p.legacy_profile_id = new.owner_id;

    if cardinality(v_creator_ids) is distinct from 1 then
      raise exception 'site_creator_participant_mapping_invalid: owner %, mappings %',
        new.owner_id, coalesce(cardinality(v_creator_ids), 0)
        using errcode = 'check_violation';
    end if;

    if new.creator_participant_id is not null
       and new.creator_participant_id <> v_creator_ids[1] then
      raise exception 'site_creator_participant_mismatch'
        using errcode = 'check_violation';
    end if;
    new.creator_participant_id := v_creator_ids[1];
    return new;
  end if;

  if new.creator_participant_id is distinct from old.creator_participant_id then
    raise exception 'site_creator_participant_immutable'
      using errcode = 'check_violation';
  end if;
  if old.authz_version = 2 and new.authz_version <> 2 then
    raise exception 'site_authz_downgrade_forbidden'
      using errcode = 'check_violation';
  end if;
  if new.authz_version <> old.authz_version then
    raise exception 'site_authz_version_server_controlled'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_site_authority_foundation()
  from public, anon, authenticated;

create trigger sites_00_guard_authority_foundation
  before insert or update on public.sites
  for each row execute function private.enforce_site_authority_foundation();

-- -------------------------------------------------------------------------
-- Protected Site/Location storage skeleton.
--
-- These one-to-one rows cover the exact legacy fields and only the additional
-- protected concepts explicitly named in the accepted design. S1.1 does not
-- copy, clear, or otherwise mutate any legacy Site/Location value.
-- -------------------------------------------------------------------------
create table private.site_sensitive_details (
  site_id uuid primary key references public.sites (id) on delete restrict,
  reference_latitude double precision
    check (reference_latitude between -90 and 90),
  reference_longitude double precision
    check (reference_longitude between -180 and 180),
  protected_label text
    check (protected_label is null or char_length(btrim(protected_label)) between 1 and 200),
  sensitive_identifier text
    check (sensitive_identifier is null or char_length(btrim(sensitive_identifier)) between 1 and 200),
  internal_notes text
    check (internal_notes is null or char_length(internal_notes) <= 4000),
  unreviewed_sensitive_text text
    check (unreviewed_sensitive_text is null or char_length(unreviewed_sensitive_text) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint site_sensitive_details_reference_coords_pair
    check ((reference_latitude is null) = (reference_longitude is null))
);

create table private.location_sensitive_details (
  location_id uuid primary key references public.locations (id) on delete restrict,
  reference_latitude double precision
    check (reference_latitude between -90 and 90),
  reference_longitude double precision
    check (reference_longitude between -180 and 180),
  geometry_note text
    check (geometry_note is null or char_length(geometry_note) <= 4000),
  protected_label text
    check (protected_label is null or char_length(btrim(protected_label)) between 1 and 200),
  sensitive_identifier text
    check (sensitive_identifier is null or char_length(btrim(sensitive_identifier)) between 1 and 200),
  internal_notes text
    check (internal_notes is null or char_length(internal_notes) <= 4000),
  unreviewed_sensitive_text text
    check (unreviewed_sensitive_text is null or char_length(unreviewed_sensitive_text) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint location_sensitive_details_reference_coords_pair
    check ((reference_latitude is null) = (reference_longitude is null))
);

comment on table private.site_sensitive_details is
  'Closed one-to-one protected storage for exact or unreviewed Site values. No S1.1 client read/write surface exists.';
comment on table private.location_sensitive_details is
  'Closed one-to-one protected storage for exact or unreviewed Location values. No S1.1 client read/write surface exists.';

create trigger site_sensitive_details_set_updated_at
  before update on private.site_sensitive_details
  for each row execute function public.set_updated_at();

create trigger location_sensitive_details_set_updated_at
  before update on private.location_sensitive_details
  for each row execute function public.set_updated_at();

alter table private.site_sensitive_details enable row level security;
alter table private.location_sensitive_details enable row level security;

-- The private schema is already USAGE-revoked by 0011. Explicit table revokes
-- preserve the boundary even if schema privileges change later. No policies or
-- client grants are created; owner/security-definer internal code remains able
-- to use these tables in later S1 slices.
revoke all on table private.site_sensitive_details
  from public, anon, authenticated;
revoke all on table private.location_sensitive_details
  from public, anon, authenticated;

commit;
