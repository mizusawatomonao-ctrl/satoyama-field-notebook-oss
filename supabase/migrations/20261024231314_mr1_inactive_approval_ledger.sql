-- M-R1: inactive approval evidence only. No writer, backfill or operational API.
begin;

create table private.media_cutover_target_registrations (
  survey_id uuid not null references public.surveys(id) on delete restrict,
  revision bigint not null check (revision > 0),
  operation_id uuid not null unique,
  intended_program_id uuid not null references public.programs(id) on delete restrict,
  site_id uuid not null references public.sites(id) on delete restrict,
  source_authz_version smallint not null check (source_authz_version = 1),
  source_survey_updated_at timestamptz not null,
  scope_digest_sha256 text not null check (scope_digest_sha256 ~ '^[0-9a-f]{64}$'),
  actor_participant_id uuid not null references public.participants(id) on delete restrict,
  actor_binding_id uuid not null references public.participant_auth_bindings(id) on delete restrict,
  actor_auth_subject uuid not null,
  actor_binding_epoch bigint not null check (actor_binding_epoch > 0),
  program_authority_audit_reference uuid not null,
  site_authority_audit_reference uuid not null,
  approval_audit_reference uuid not null unique,
  approved_at timestamptz not null,
  registered_at timestamptz not null default clock_timestamp(),
  primary key (survey_id, revision),
  constraint media_cutover_target_approval_order check (approved_at <= registered_at)
);

comment on table private.media_cutover_target_registrations is
  'Inactive immutable Survey approval evidence only. UUIDs, FKs, digests and audit references do not prove current authority. M6 must validate a trusted writer, approval and replay semantics before any registration.';
comment on column private.media_cutover_target_registrations.revision is
  'Per-Survey approval scope revision, distinct from manifest revision. A revised approval requires a new immutable revision.';
comment on column private.media_cutover_target_registrations.scope_digest_sha256 is
  'Approval scope digest only, not original-byte verification, readiness or seal evidence. private.cutover_readiness_artifacts remains the sole manifest/readiness source of truth.';
comment on column private.media_cutover_target_registrations.actor_binding_id is
  'Retained participant/binding/subject/epoch evidence, not a capability. M6 must revalidate live permanent Account, full binding and revocation state.';
comment on column private.media_cutover_target_registrations.program_authority_audit_reference is
  'Opaque audit reference, not verified Program authority. M6 must authenticate audit evidence and current authority for the intended Program.';
comment on column private.media_cutover_target_registrations.site_authority_audit_reference is
  'Opaque audit reference, not verified Site authority. M6 must validate Site role/generation, identity, prerequisites and provenance.';

alter table private.media_cutover_target_registrations owner to postgres;
alter table private.media_cutover_target_registrations enable row level security;
revoke all on private.media_cutover_target_registrations from public, anon, authenticated, service_role;

-- No GUC/JWT/role bypass. Activation requires a separately reviewed migration.
create function private.reject_inactive_media_target_registration()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception 'media_target_registration_inactive' using errcode = '42501';
end;
$$;
alter function private.reject_inactive_media_target_registration() owner to postgres;
revoke all on function private.reject_inactive_media_target_registration()
  from public, anon, authenticated, service_role;

-- Statement guards reject even zero-row operations on the empty ledger.
create trigger media_target_registration_inactive before insert
  on private.media_cutover_target_registrations for each statement
  execute function private.reject_inactive_media_target_registration();
create trigger media_target_registration_immutable before update or delete
  on private.media_cutover_target_registrations for each statement
  execute function private.reject_inactive_media_target_registration();
create trigger media_target_registration_no_truncate before truncate
  on private.media_cutover_target_registrations for each statement
  execute function private.reject_inactive_media_target_registration();

commit;
