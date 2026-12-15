-- M1: additive, inactive preservation facts. No backfill, cutover, or authority.
begin;

create table private.media_creator_attributions (
  media_asset_id uuid primary key references public.media_assets(id) on delete restrict,
  participant_id uuid not null references public.participants(id) on delete restrict,
  source_kind text not null check (source_kind = 'legacy_owner_mapping'),
  source_legacy_owner_id uuid not null,
  recorded_at timestamptz not null default clock_timestamp()
);
create index media_creator_attributions_participant_idx
  on private.media_creator_attributions(participant_id);
comment on table private.media_creator_attributions is
  'Immutable recorded creator authorization/provenance attribution, not proof of the physical photographer. M1 grants no media access.';
comment on column private.media_creator_attributions.source_legacy_owner_id is
  'Retained legacy owner snapshot, deliberately without an Auth/profile FK or binding ID.';

create table private.protected_media_objects (
  id uuid primary key default gen_random_uuid(),
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  object_class text not null check (object_class in ('original', 'derivative')),
  derivative_kind public.media_derivative_kind,
  profile_version smallint,
  registered_at timestamptz not null default clock_timestamp(),
  constraint protected_media_objects_shape check (
    (object_class = 'original' and derivative_kind is null and profile_version is null)
    or (object_class = 'derivative' and derivative_kind is not null
      and profile_version is not null and profile_version > 0)
  ),
  constraint protected_media_objects_derivative_fk
    foreign key (media_asset_id, derivative_kind, profile_version)
    references public.media_derivatives(media_asset_id, kind, profile_version) on delete restrict,
  constraint protected_media_objects_derivative_key
    unique (media_asset_id, derivative_kind, profile_version)
);
create unique index protected_media_objects_original_key
  on private.protected_media_objects(media_asset_id) where object_class = 'original';
comment on table private.protected_media_objects is
  'Logical preserved original/derivative identity. Future scope must resolve media asset -> Observation -> current Survey; no Survey snapshot is authority.';

create table private.protected_media_object_keys (
  id uuid primary key default gen_random_uuid(),
  protected_media_object_id uuid not null references private.protected_media_objects(id) on delete restrict,
  storage_bucket text not null check (char_length(storage_bucket) between 1 and 1024),
  storage_path text not null check (char_length(storage_path) between 1 and 1024),
  registered_at timestamptz not null default clock_timestamp(),
  constraint protected_media_object_keys_exact_key unique (storage_bucket, storage_path)
);
create index protected_media_object_keys_object_idx
  on private.protected_media_object_keys(protected_media_object_id);
comment on table private.protected_media_object_keys is
  'Append-only exact bucket/path evidence; multiple preserved keys per logical object are allowed. Registration proves neither current Storage existence nor checksum integrity (M6).';

create table private.cutover_readiness_artifacts (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys(id) on delete restrict,
  intended_program_id uuid not null references public.programs(id) on delete restrict,
  revision bigint not null check (revision > 0),
  manifest_format_version integer not null check (manifest_format_version > 0),
  manifest_digest_sha256 text not null check (manifest_digest_sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  constraint cutover_readiness_artifacts_revision_key unique (survey_id, revision),
  constraint cutover_readiness_artifacts_completion_key
    unique (id, survey_id, intended_program_id, manifest_digest_sha256)
);
create index cutover_readiness_artifacts_program_idx
  on private.cutover_readiness_artifacts(intended_program_id);
comment on table private.cutover_readiness_artifacts is
  'Immutable trusted manifest header/revision foundation. M6 supplies details and current-state revalidation; consumption is derived from successful completion, never mutable state.';

create table private.legacy_survey_cutover_completions (
  survey_id uuid primary key references public.surveys(id) on delete restrict,
  operation_id uuid not null unique,
  correlation_id uuid not null,
  readiness_id uuid not null unique,
  program_id uuid not null references public.programs(id) on delete restrict,
  manifest_digest_sha256 text not null,
  actor_participant_id uuid not null references public.participants(id) on delete restrict,
  recorded_creator_participant_id uuid not null references public.participants(id) on delete restrict,
  creator_membership_generation bigint not null check (creator_membership_generation = 1),
  cutover_at timestamptz not null,
  from_authz_version smallint not null check (from_authz_version = 1),
  to_authz_version smallint not null check (to_authz_version = 2),
  legacy_started_at timestamptz not null,
  legacy_ended_at timestamptz,
  legacy_field_ended_at timestamptz,
  legacy_field_end_version bigint not null check (legacy_field_end_version >= 0),
  actual_field_finish_known boolean not null,
  constraint legacy_survey_cutover_completions_readiness_fk
    foreign key (readiness_id, survey_id, program_id, manifest_digest_sha256)
    references private.cutover_readiness_artifacts
      (id, survey_id, intended_program_id, manifest_digest_sha256) on delete restrict,
  constraint legacy_survey_cutover_completions_lifecycle_shape check (
    actual_field_finish_known = (legacy_field_ended_at is not null)
    and (legacy_field_end_version > 0 or legacy_field_ended_at is null)
  )
);
create index legacy_survey_cutover_completions_program_idx
  on private.legacy_survey_cutover_completions(program_id);
create index legacy_survey_cutover_completions_actor_idx
  on private.legacy_survey_cutover_completions(actor_participant_id);
create index legacy_survey_cutover_completions_creator_idx
  on private.legacy_survey_cutover_completions(recorded_creator_participant_id);
comment on table private.legacy_survey_cutover_completions is
  'One immutable successful cutover receipt per Survey. M1 creates no receipts or memberships; M7 must atomically record the actual cutover and preserved lifecycle.';
comment on column private.legacy_survey_cutover_completions.legacy_ended_at is
  'Legacy recorded end, preserved literally; not evidence of actual field finish or native v2 write-close. cutover_at records authorization closure separately.';
comment on column private.legacy_survey_cutover_completions.actual_field_finish_known is
  'False with NULL legacy field finish and version 0 preserves D2 unknown actual finish; legacy ended_at never implies known finish.';

create function private.reject_preservation_mutation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'preservation_fact_is_immutable' using errcode = '42501';
end;
$$;

create function private.validate_media_creator_attribution()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  -- Hold the source evidence through insertion; no credential/binding is authority.
  perform 1 from public.media_assets ma join public.participants p
    on p.legacy_profile_id = ma.owner_id
   where ma.id = new.media_asset_id and p.id = new.participant_id
     and ma.owner_id = new.source_legacy_owner_id
   for share of ma, p;
  if not found then
    raise exception 'media_creator_legacy_mapping_mismatch' using errcode = '23514';
  end if;
  return new;
end;
$$;

create function private.validate_protected_media_object_key()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare v_object private.protected_media_objects%rowtype;
begin
  select * into v_object from private.protected_media_objects
   where id = new.protected_media_object_id;
  if v_object.object_class = 'original' then
    perform 1 from public.media_assets ma
     where ma.id = v_object.media_asset_id and ma.storage_bucket = new.storage_bucket
       and ma.storage_path = new.storage_path for share of ma;
  elsif v_object.object_class = 'derivative' then
    -- Existing prepareImageDerivativeUpload and signMedia both use the parent
    -- media.storage_bucket, while 0009 stores the derivative's exact path.
    perform 1 from public.media_assets ma join public.media_derivatives md
      on md.media_asset_id = ma.id
     where ma.id = v_object.media_asset_id and md.kind = v_object.derivative_kind
       and md.profile_version = v_object.profile_version
       and ma.storage_bucket = new.storage_bucket and md.storage_path = new.storage_path
     for share of ma, md;
  else
    raise exception 'protected_media_object_unavailable' using errcode = '23503';
  end if;
  if not found then
    raise exception 'protected_media_exact_key_mismatch' using errcode = '23514';
  end if;
  return new;
end;
$$;

alter function private.reject_preservation_mutation() owner to postgres;
alter function private.validate_media_creator_attribution() owner to postgres;
alter function private.validate_protected_media_object_key() owner to postgres;
revoke all on function private.reject_preservation_mutation() from public, anon, authenticated;
revoke all on function private.validate_media_creator_attribution() from public, anon, authenticated;
revoke all on function private.validate_protected_media_object_key() from public, anon, authenticated;

create trigger media_creator_attributions_validate before insert
  on private.media_creator_attributions for each row
  execute function private.validate_media_creator_attribution();
create trigger protected_media_object_keys_validate before insert
  on private.protected_media_object_keys for each row
  execute function private.validate_protected_media_object_key();

-- Apply the same closed boundary to every preservation table, with no policies.
do $$
declare v_table text;
begin
  foreach v_table in array array[
    'media_creator_attributions', 'protected_media_objects', 'protected_media_object_keys',
    'cutover_readiness_artifacts', 'legacy_survey_cutover_completions'
  ] loop
    execute format('alter table private.%I owner to postgres', v_table);
    execute format('alter table private.%I enable row level security', v_table);
    execute format('revoke all on table private.%I from public, anon, authenticated', v_table);
    execute format('create trigger preservation_immutable before update or delete on private.%I
      for each row execute function private.reject_preservation_mutation()', v_table);
  end loop;
end;
$$;

commit;
