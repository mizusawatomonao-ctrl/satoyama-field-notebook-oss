-- M6-D separable foundation only: writer/authentication boundary remains closed.
begin;

-- No historical registration can be assigned an inferred manifest.
do $$
begin
  if exists (select 1 from private.media_cutover_target_registrations) then
    raise exception 'm6_d_requires_empty_inactive_ledger' using errcode = '55000';
  end if;
end;
$$;

alter table private.media_cutover_target_registrations
  add column intended_manifest_revision bigint not null
    check (intended_manifest_revision > 0),
  add column manifest_format_version integer not null
    check (manifest_format_version > 0),
  add column manifest_digest_sha256 text not null
    check (manifest_digest_sha256 ~ '^[0-9a-f]{64}$');

comment on column private.media_cutover_target_registrations.intended_manifest_revision is
  'Intended M1 manifest revision, independent of the per-Survey approval scope revision. No artifact FK: approval may precede its artifact. A header match alone does not establish readiness.';
comment on column private.media_cutover_target_registrations.manifest_format_version is
  'Exact intended manifest format version. This immutable reference does not authenticate the manifest or its bytes.';
comment on column private.media_cutover_target_registrations.manifest_digest_sha256 is
  'Exact intended manifest SHA-256 reference, not a copy or second readiness ledger. Never retarget an existing approval to a later artifact.';

-- Read-only private diagnostic; deliberately does not return readiness or trust.
-- Current identity, authority, audit authenticity, live snapshot and bytes remain
-- mandatory separate checks. No role receives a new EXECUTE or schema privilege.
create function private.inspect_media_cutover_manifest_reference(
  p_survey_id uuid, p_approval_revision bigint
)
returns table (reference_status text, matched_artifact_id uuid)
language sql stable security invoker set search_path = '' as $$
  select
    case
      when r.survey_id is null then 'approval_missing'
      when exists (
        select 1 from private.media_cutover_target_registrations newer
        where newer.survey_id = r.survey_id and newer.revision > r.revision
      ) then 'approval_superseded'
      when a.id is null then 'artifact_missing'
      when a.intended_program_id is distinct from r.intended_program_id
        or a.manifest_format_version is distinct from r.manifest_format_version
        or a.manifest_digest_sha256 is distinct from r.manifest_digest_sha256
        then 'artifact_mismatch'
      when exists (
        select 1 from private.cutover_readiness_artifacts newer
        where newer.survey_id = r.survey_id and newer.revision > a.revision
      ) then 'manifest_superseded'
      else 'reference_matches_only'
    end,
    case when a.intended_program_id = r.intended_program_id
      and a.manifest_format_version = r.manifest_format_version
      and a.manifest_digest_sha256 = r.manifest_digest_sha256
      and not exists (
        select 1 from private.media_cutover_target_registrations newer
        where newer.survey_id = r.survey_id and newer.revision > r.revision
      )
      and not exists (
        select 1 from private.cutover_readiness_artifacts newer
        where newer.survey_id = r.survey_id and newer.revision > a.revision
      )
      then a.id else null::uuid end
  from (values (1)) seed(n)
  left join private.media_cutover_target_registrations r
    on r.survey_id = p_survey_id and r.revision = p_approval_revision
  left join private.cutover_readiness_artifacts a
    on a.survey_id = r.survey_id and a.revision = r.intended_manifest_revision;
$$;
alter function private.inspect_media_cutover_manifest_reference(uuid,bigint) owner to postgres;
revoke all on function private.inspect_media_cutover_manifest_reference(uuid,bigint)
  from public, anon, authenticated, service_role;
comment on function private.inspect_media_cutover_manifest_reference(uuid,bigint) is
  'Private header-reference diagnostic only. reference_matches_only is not authenticated approval, verified bytes, readiness, seal or cutover authority.';

-- M-R1 INSERT/UPDATE/DELETE/TRUNCATE guards, RLS, table ACLs and M1 are unchanged.
commit;
