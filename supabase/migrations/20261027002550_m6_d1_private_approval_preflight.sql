-- M6-D1: read-only actor/target snapshot, NOT a writer or operational gate.
begin;

create function private.inspect_m6_approval_actor_target(
  p_subject uuid, p_participant uuid, p_binding uuid, p_epoch bigint,
  p_installation uuid, p_context uuid, p_verified_auth_expires_at timestamptz,
  p_survey uuid, p_program uuid, p_site uuid,
  p_source_updated_at timestamptz, p_site_role_generation bigint
)
returns boolean
language sql volatile security invoker set search_path = '' as $$
  -- One wall-clock sample. No locks are held and this result MUST NOT authorize
  -- a later write. The future atomic writer must revalidate under its locks.
  with checked as materialized (select pg_catalog.clock_timestamp() at)
  select exists (
    select 1 from checked t
    join auth.users u on u.id = p_subject
    join public.participant_auth_bindings b on b.id = p_binding
    join public.participants p on p.id = p_participant
    join public.device_installations d on d.installation_id = p_installation
      and d.auth_context_id = p_context
    join public.surveys s on s.id = p_survey
    join public.sites site on site.id = p_site
    join public.programs program on program.id = p_program
    join public.program_roles pr on pr.program_id = program.id and pr.participant_id = p.id
    join public.site_roles sr on sr.site_id = site.id and sr.participant_id = p.id
    where u.deleted_at is null and not u.is_anonymous
      and u.confirmed_at is not null and t.at < p_verified_auth_expires_at
      and b.auth_subject = u.id and b.auth_user_id = u.id
      and b.participant_id = p.id and b.binding_epoch = p_epoch
      and b.auth_kind = 'permanent' and b.revoked_at is null
      and p.status = 'active' and p.current_kind = 'account'
      and p.legacy_profile_id = u.id
      and d.state = 'active' and d.binding_id = b.id
      and d.participant_id = p.id and d.binding_epoch = b.binding_epoch
      and d.auth_kind = 'permanent'
      and s.authz_version = 1 and s.owner_id = u.id
      and s.creator_participant_id = p.id and s.site_id = site.id
      and s.updated_at = p_source_updated_at
      and site.authz_version = 2 and site.archived_at is null
      and program.state = 'active'
      and pr.role = 'leader' and pr.revoked_at is null
      and pr.valid_from <= t.at and (pr.valid_until is null or t.at < pr.valid_until)
      and sr.role = 'steward' and sr.status = 'active' and sr.revoked_at is null
      and sr.valid_from <= t.at and sr.valid_until is null
      and sr.generation = p_site_role_generation
  )
$$;
alter function private.inspect_m6_approval_actor_target(
  uuid,uuid,uuid,bigint,uuid,uuid,timestamptz,uuid,uuid,uuid,timestamptz,bigint
) owner to postgres;
revoke all on function private.inspect_m6_approval_actor_target(
  uuid,uuid,uuid,bigint,uuid,uuid,timestamptz,uuid,uuid,uuid,timestamptz,bigint
) from public,anon,authenticated,service_role;
comment on function private.inspect_m6_approval_actor_target(
  uuid,uuid,uuid,bigint,uuid,uuid,timestamptz,uuid,uuid,uuid,timestamptz,bigint
) is 'Private read-only single-owner snapshot only. Supplied identity is not authenticated by SQL. Not approval, manifest verification, readiness, seal or cutover authority. No caller grant; a future trusted writer must authenticate and recheck live state atomically.';

commit;
