-- 0005_field
-- Phase 2: Survey + Observation (field capture core).
-- Every table here has RLS enabled in this file. No client DELETE (archive-first).
--
-- Time semantics: instants are stored as timestamptz (UTC). The IANA zone in
-- which the survey was recorded is kept in surveys.time_zone so wall-clock
-- display can be reconstructed without depending on the server's zone.
-- Future camera/import sources carry their own timestamp provenance in their
-- own tables; nothing here assumes device time == server time.
--
-- Zero vs missing (DECISIONS §3.4) for an opportunistic Observation:
--   "0"      -> count_value = 0, count_basis exact/estimate/minimum
--   未観察   -> presence = 'absent' (searched, not found)
--   不明     -> presence = 'uncertain' and/or count_basis = 'not_counted'
--   未調査   -> no observation row at all (never encoded as 0)
-- count_value IS NULL is always paired with count_basis = 'not_counted',
-- so a missing count can never be mistaken for a zero.

create type public.identification_status as enum ('unidentified', 'provisional', 'confirmed');
create type public.observation_visibility as enum ('private', 'members', 'public');
create type public.location_visibility as enum ('exact', 'approximate', 'hidden');
create type public.observation_presence as enum ('present', 'absent', 'uncertain');
create type public.count_basis as enum ('exact', 'estimate', 'minimum', 'not_counted');

-- ===========================================================================
-- surveys
-- ===========================================================================
create table public.surveys (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  observer_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  site_id uuid not null references public.sites (id) on delete restrict,
  location_id uuid references public.locations (id) on delete restrict,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  time_zone text not null default 'Asia/Tokyo' check (char_length(time_zone) between 1 and 64),
  weather text check (char_length(weather) <= 200),
  air_temperature_c numeric(5, 2) check (air_temperature_c between -60 and 70),
  notes text check (char_length(notes) <= 4000),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint surveys_ended_after_started check (ended_at is null or ended_at >= started_at)
);

comment on table public.surveys is
  'One field visit. owner_id is the RLS key; observer_id is the person who observed (same user in v0.1.1). A protocol_version_id column is added by the monitoring phase, not reserved here.';
comment on column public.surveys.time_zone is
  'IANA zone in which started_at/ended_at/observed_at were entered (display only; values are UTC instants).';

create index surveys_owner_started_idx on public.surveys (owner_id, started_at desc);
create index surveys_site_started_idx on public.surveys (site_id, started_at desc);

create trigger surveys_set_updated_at
  before update on public.surveys
  for each row execute function public.set_updated_at();

-- Consistency with the spatial hierarchy (B-11: owner_id must not drift from the parent).
create or replace function public.enforce_survey_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_site_owner uuid;
  v_location_site uuid;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'surveys.owner_id cannot be changed' using errcode = 'check_violation';
  end if;

  select owner_id into v_site_owner from public.sites where id = new.site_id;
  if v_site_owner is null then
    raise exception 'site % does not exist or is not accessible', new.site_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_site_owner <> new.owner_id then
    raise exception 'survey owner must own the site' using errcode = 'check_violation';
  end if;

  if new.location_id is not null then
    select site_id into v_location_site from public.locations where id = new.location_id;
    if v_location_site is null then
      raise exception 'location % does not exist or is not accessible', new.location_id
        using errcode = 'foreign_key_violation';
    end if;
    if v_location_site <> new.site_id then
      raise exception 'survey location must belong to the survey site' using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_survey_consistency() from public, anon, authenticated;

create trigger surveys_enforce_consistency
  before insert or update of owner_id, site_id, location_id on public.surveys
  for each row execute function public.enforce_survey_consistency();

alter table public.surveys enable row level security;

revoke all on table public.surveys from anon, authenticated;
grant select, insert, update on table public.surveys to authenticated;

create policy surveys_select_own on public.surveys
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy surveys_insert_own on public.surveys
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

create policy surveys_update_own on public.surveys
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- ===========================================================================
-- observations
-- ===========================================================================
create table public.observations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  observer_id uuid not null default auth.uid() references public.profiles (id) on delete restrict,
  survey_id uuid not null references public.surveys (id) on delete restrict,
  location_id uuid references public.locations (id) on delete restrict,
  observed_at timestamptz not null default now(),
  current_scientific_name text check (char_length(current_scientific_name) <= 200),
  current_vernacular_name text check (char_length(current_vernacular_name) <= 200),
  taxonomic_group text check (char_length(taxonomic_group) <= 100),
  presence public.observation_presence not null default 'present',
  count_value integer check (count_value >= 0),
  count_basis public.count_basis not null default 'not_counted',
  abundance_text text check (char_length(abundance_text) <= 200),
  notes text check (char_length(notes) <= 4000),
  identification_status public.identification_status not null default 'unidentified',
  observation_visibility public.observation_visibility not null default 'private',
  location_visibility public.location_visibility not null default 'exact',
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A missing count is explicit, never an implicit zero.
  constraint observations_count_basis_consistent
    check ((count_basis = 'not_counted') = (count_value is null)),
  -- "Searched, not found" cannot carry a positive count.
  constraint observations_absent_has_no_count
    check (presence <> 'absent' or coalesce(count_value, 0) = 0)
);

comment on table public.observations is
  'Opportunistic organism observation inside a survey. Unknown taxon is valid. current_* names are convenient state; identification history arrives in a later phase.';
comment on column public.observations.count_value is
  'NULL only together with count_basis = not_counted. 0 is a real zero.';
comment on column public.observations.presence is
  'present / absent (searched, not found) / uncertain. Not surveyed = no row.';

create index observations_survey_observed_idx on public.observations (survey_id, observed_at);
create index observations_owner_observed_idx on public.observations (owner_id, observed_at desc);

create trigger observations_set_updated_at
  before update on public.observations
  for each row execute function public.set_updated_at();

create or replace function public.enforce_observation_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_survey_owner uuid;
  v_survey_site uuid;
  v_location_site uuid;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'observations.owner_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.survey_id <> old.survey_id then
    raise exception 'observations.survey_id cannot be changed' using errcode = 'check_violation';
  end if;

  select owner_id, site_id into v_survey_owner, v_survey_site
  from public.surveys where id = new.survey_id;
  if v_survey_owner is null then
    raise exception 'survey % does not exist or is not accessible', new.survey_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_survey_owner <> new.owner_id then
    raise exception 'observation owner must own the survey' using errcode = 'check_violation';
  end if;

  if new.location_id is not null then
    select site_id into v_location_site from public.locations where id = new.location_id;
    if v_location_site is null then
      raise exception 'location % does not exist or is not accessible', new.location_id
        using errcode = 'foreign_key_violation';
    end if;
    if v_location_site <> v_survey_site then
      raise exception 'observation location must belong to the survey site' using errcode = 'check_violation';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_observation_consistency() from public, anon, authenticated;

create trigger observations_enforce_consistency
  before insert or update of owner_id, survey_id, location_id on public.observations
  for each row execute function public.enforce_observation_consistency();

alter table public.observations enable row level security;

revoke all on table public.observations from anon, authenticated;
grant select, insert, update on table public.observations to authenticated;

create policy observations_select_own on public.observations
  for select to authenticated
  using (owner_id = (select auth.uid()));

create policy observations_insert_own on public.observations
  for insert to authenticated
  with check (owner_id = (select auth.uid()));

create policy observations_update_own on public.observations
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));
