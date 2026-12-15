-- M4-A only: inactive server-only foundation. No Storage or scientific writes.
begin;

-- No credential or membership is provisioned. M4-B must separately provision
-- an isolated server login, never authenticator/anon/authenticated/service_role.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'media_delivery_server') then
    create role media_delivery_server nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  elsif exists (select 1 from pg_catalog.pg_roles where rolname = 'media_delivery_server'
      and (rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls))
    or exists (select 1 from pg_catalog.pg_auth_members
      where roleid = 'media_delivery_server'::regrole or member = 'media_delivery_server'::regrole) then
    raise exception 'media_delivery_server_role_conflict';
  end if;
end;
$$;
grant usage on schema private to media_delivery_server;

-- A preparation is a one-use comparison recipe, NOT a delivery authorization.
-- No JWT, Storage path, or scientific payload is persisted here. No FKs: a
-- transient recipe must not obstruct credential deletion; every edge is checked
-- again under locks at final authorization. Discard abandoned recipes in M4-B.
create table private.media_delivery_preparations (
  request_id uuid primary key default gen_random_uuid(),
  auth_subject uuid not null,
  is_anonymous boolean not null,
  participant_id uuid not null,
  binding_id uuid not null,
  binding_epoch bigint not null,
  media_asset_id uuid not null,
  requested_class text not null,
  profile_version smallint,
  observation_id uuid not null,
  survey_id uuid not null,
  protected_object_id uuid not null,
  protected_key_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  constraint media_delivery_preparations_shape check (
    (requested_class = 'original' and profile_version is null)
    or (requested_class in ('preview', 'thumbnail', 'poster') and profile_version is not null and profile_version > 0)
  )
);

create table private.media_original_release_events (
  request_id uuid primary key,
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  protected_object_id uuid not null references private.protected_media_objects(id) on delete restrict,
  observation_id uuid not null references public.observations(id) on delete restrict,
  survey_id uuid not null references public.surveys(id) on delete restrict,
  creator_participant_id uuid not null references public.participants(id) on delete restrict,
  membership_generation bigint not null check (membership_generation > 0),
  authorized_at timestamptz not null
);
comment on table private.media_original_release_events is
  'Append-only authorization-to-release event for one original request. Not client receipt or transfer completion; no filenames, keys, EXIF/GPS, credentials or scientific content.';
alter table private.media_delivery_preparations owner to postgres;
alter table private.media_original_release_events owner to postgres;
alter table private.media_delivery_preparations enable row level security;
alter table private.media_original_release_events enable row level security;
revoke all on private.media_delivery_preparations, private.media_original_release_events
  from public, anon, authenticated, service_role, media_delivery_server;
create trigger media_original_release_events_append_only before update or delete
  on private.media_original_release_events for each row
  execute function private.reject_preservation_mutation();
create trigger media_original_release_events_no_truncate before truncate
  on private.media_original_release_events for each statement
  execute function private.reject_preservation_mutation();

-- Closed invoker helper; only the postgres-owned entry points can reach it.
-- VOLATILE + READ COMMITTED gives each internal query a fresh snapshot. Never
-- reuse M3's STABLE/now() predicate for this delivery decision.
create function private.lock_media_delivery_state(
  p_subject uuid, p_anonymous boolean, p_media uuid, p_class text, p_version smallint,
  p_verified_auth_expires_at timestamptz
) returns table (
  participant_id uuid, binding_id uuid, binding_epoch bigint,
  observation_id uuid, survey_id uuid, protected_object_id uuid, protected_key_id uuid,
  membership_generation bigint, checked_at timestamptz, storage_bucket text, storage_path text
) language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_binding public.participant_auth_bindings%rowtype;
  v_user auth.users%rowtype;
  v_participant public.participants%rowtype;
  v_survey public.surveys%rowtype;
  v_observation public.observations%rowtype;
  v_media public.media_assets%rowtype;
  v_membership public.session_memberships%rowtype;
  v_derivative public.media_derivatives%rowtype;
  v_object private.protected_media_objects%rowtype;
  v_key private.protected_media_object_keys%rowtype;
  v_observation_id uuid;
  v_survey_id uuid;
  v_binding_id uuid;
  v_at timestamptz;
begin
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed'
    or p_subject is null or p_anonymous is null or p_media is null or p_class is null
    or p_verified_auth_expires_at is null or not pg_catalog.isfinite(p_verified_auth_expires_at)
    or not ((p_class = 'original' and p_version is null)
      or (p_class in ('preview', 'thumbnail', 'poster') and p_version is not null and p_version > 0)) then
    raise exception 'media_delivery_unavailable' using errcode = '42501';
  end if;
  -- Hints only. After locking, refuse changed parents rather than chase a new
  -- scope while holding the old Survey. No legacy owner fallback.
  select ma.observation_id, o.survey_id into strict v_observation_id, v_survey_id
    from public.media_assets ma join public.observations o on o.id = ma.observation_id
    where ma.id = p_media;
  select b.id into strict v_binding_id from public.participant_auth_bindings b
    where b.auth_subject = p_subject and b.revoked_at is null;

  -- Survey SHARE conflicts with existing revoke/grant's Survey UPDATE and
  -- permits independent reads. It is the only state lock allowed to wait.
  select * into strict v_survey from public.surveys s where s.id = v_survey_id for share;
  -- Auth deletion owns the user row before its binding trigger. Acquire the
  -- user first. Subordinate NOWAIT locks avoid cycles with existing triggers
  -- that own an Observation/Media row before requesting its Survey lock.
  select * into strict v_user from auth.users u where u.id = p_subject for share nowait;
  select * into strict v_binding from public.participant_auth_bindings b
    where b.id = v_binding_id for share nowait;
  select * into strict v_participant from public.participants p
    where p.id = v_binding.participant_id for share nowait;
  select * into strict v_membership from public.session_memberships m
    where m.survey_id = v_survey_id and m.participant_id = v_participant.id for share nowait;
  select * into strict v_observation from public.observations o
    where o.id = v_observation_id for share nowait;
  select * into strict v_media from public.media_assets ma where ma.id = p_media for share nowait;

  if p_class = 'original' then
    select * into strict v_object from private.protected_media_objects po
      where po.media_asset_id = p_media and po.object_class = 'original' for share nowait;
    select * into strict v_key from private.protected_media_object_keys k
      where k.protected_media_object_id = v_object.id
        and k.storage_bucket = v_media.storage_bucket and k.storage_path = v_media.storage_path
      for share nowait;
  else
    select * into strict v_derivative from public.media_derivatives d
      where d.media_asset_id = p_media and d.kind::text = p_class and d.profile_version = p_version
      for share nowait;
    select * into strict v_object from private.protected_media_objects po
      where po.media_asset_id = p_media and po.object_class = 'derivative'
        and po.derivative_kind::text = p_class and po.profile_version = p_version for share nowait;
    select * into strict v_key from private.protected_media_object_keys k
      where k.protected_media_object_id = v_object.id
        and k.storage_bucket = v_media.storage_bucket and k.storage_path = v_derivative.storage_path
      for share nowait;
  end if;
  perform 1 from private.media_creator_attributions a
    where a.media_asset_id = p_media and a.participant_id = v_participant.id for share nowait;
  if not found then raise exception 'media_delivery_unavailable' using errcode = '42501'; end if;

  -- Fresh wall clock AFTER every possibly blocking lock. All mutable rows are
  -- held through COMMIT, including Auth deletion/rebinding and parent mutation.
  v_at := pg_catalog.clock_timestamp();
  if v_at >= p_verified_auth_expires_at or v_survey.authz_version <> 2
    or v_media.observation_id is distinct from v_observation.id
    or v_observation.survey_id is distinct from v_survey.id
    or v_media.archived_at is not null or v_observation.archived_at is not null
    or v_binding.revoked_at is not null or v_binding.auth_subject is distinct from p_subject
    or v_binding.auth_user_id is distinct from v_user.id or v_user.deleted_at is not null
    or v_user.is_anonymous is distinct from p_anonymous
    or v_binding.auth_kind is distinct from (case when p_anonymous then 'anonymous' else 'permanent' end)::public.participant_auth_kind
    or v_participant.status <> 'active'
    or v_participant.current_kind is distinct from (case when p_anonymous then 'guest' else 'account' end)::public.participant_kind
    or v_membership.role <> 'contributor' or v_membership.status <> 'active'
    or v_membership.valid_from > v_at
    or (v_membership.valid_until is not null and v_at >= v_membership.valid_until) then
    raise exception 'media_delivery_unavailable' using errcode = '42501';
  end if;
  return query select v_participant.id, v_binding.id, v_binding.binding_epoch,
    v_observation.id, v_survey.id, v_object.id, v_key.id, v_membership.generation, v_at,
    v_key.storage_bucket, v_key.storage_path;
exception when no_data_found or too_many_rows or lock_not_available then
  raise exception 'media_delivery_unavailable' using errcode = '42501';
end;
$$;

-- The dedicated server MUST authenticate the original user with Supabase Auth
-- before supplying VERIFIED claims and signed credential expiry. DB does not verify JWT signatures
-- or Storage response preparation. Neither a browser hint nor a service-role
-- call is accepted. See docs/M4_A_TRUSTED_DELIVERY_FOUNDATION.md.
create function private.resolve_media_delivery(
  p_verified_subject uuid, p_verified_is_anonymous boolean,
  p_media_asset_id uuid, p_requested_class text, p_profile_version smallint,
  p_verified_auth_expires_at timestamptz
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_state record; v_request uuid;
begin
  select * into strict v_state from private.lock_media_delivery_state(
    p_verified_subject, p_verified_is_anonymous, p_media_asset_id, p_requested_class, p_profile_version,
    p_verified_auth_expires_at);
  insert into private.media_delivery_preparations (
    auth_subject, is_anonymous, participant_id, binding_id, binding_epoch,
    media_asset_id, requested_class, profile_version, observation_id, survey_id,
    protected_object_id, protected_key_id
  ) values (
    p_verified_subject, p_verified_is_anonymous, v_state.participant_id, v_state.binding_id, v_state.binding_epoch,
    p_media_asset_id, p_requested_class, p_profile_version, v_state.observation_id, v_state.survey_id,
    v_state.protected_object_id, v_state.protected_key_id
  ) returning request_id into v_request;
  return pg_catalog.jsonb_build_object('request_id', v_request,
    'storage_bucket', v_state.storage_bucket, 'storage_path', v_state.storage_path);
end;
$$;

create function private.finish_media_delivery(
  p_request_id uuid, p_verified_subject uuid, p_verified_is_anonymous boolean, p_original boolean,
  p_verified_auth_expires_at timestamptz
) returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare v_preparation private.media_delivery_preparations%rowtype; v_state record;
begin
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'media_delivery_unavailable' using errcode = '42501';
  end if;
  select * into v_preparation from private.media_delivery_preparations
    where request_id = p_request_id for update;
  if not found or v_preparation.auth_subject is distinct from p_verified_subject
    or v_preparation.is_anonymous is distinct from p_verified_is_anonymous
    or (v_preparation.requested_class = 'original') is distinct from p_original then
    raise exception 'media_delivery_unavailable' using errcode = '42501';
  end if;
  select * into strict v_state from private.lock_media_delivery_state(
    p_verified_subject, p_verified_is_anonymous, v_preparation.media_asset_id,
    v_preparation.requested_class, v_preparation.profile_version, p_verified_auth_expires_at);
  if v_state.participant_id is distinct from v_preparation.participant_id
    or v_state.binding_id is distinct from v_preparation.binding_id
    or v_state.binding_epoch is distinct from v_preparation.binding_epoch
    or v_state.observation_id is distinct from v_preparation.observation_id
    or v_state.survey_id is distinct from v_preparation.survey_id
    or v_state.protected_object_id is distinct from v_preparation.protected_object_id
    or v_state.protected_key_id is distinct from v_preparation.protected_key_id then
    raise exception 'media_delivery_unavailable' using errcode = '42501';
  end if;
  -- LOCAL persists to the transaction commit, unlike a function SET option
  -- which would be restored before COMMIT. SQL return is not commit success.
  perform pg_catalog.set_config('synchronous_commit', 'on', true);
  if p_original then
    insert into private.media_original_release_events (
      request_id, media_asset_id, protected_object_id, observation_id, survey_id,
      creator_participant_id, membership_generation, authorized_at
    ) values (p_request_id, v_preparation.media_asset_id, v_state.protected_object_id,
      v_state.observation_id, v_state.survey_id, v_state.participant_id,
      v_state.membership_generation, v_state.checked_at);
  end if;
  delete from private.media_delivery_preparations where request_id = p_request_id;
  return pg_catalog.jsonb_build_object('request_id', p_request_id, 'authorized_at', v_state.checked_at);
end;
$$;

-- Separate original final boundary; no derivative fallback or client audit API.
create function private.authorize_original_media_delivery(
  p_request_id uuid, p_verified_subject uuid, p_verified_is_anonymous boolean,
  p_verified_auth_expires_at timestamptz
) returns jsonb language sql volatile security definer set search_path = '' as $$
  select private.finish_media_delivery(p_request_id, p_verified_subject, p_verified_is_anonymous, true, p_verified_auth_expires_at)
$$;
create function private.authorize_derivative_media_delivery(
  p_request_id uuid, p_verified_subject uuid, p_verified_is_anonymous boolean,
  p_verified_auth_expires_at timestamptz
) returns jsonb language sql volatile security definer set search_path = '' as $$
  select private.finish_media_delivery(p_request_id, p_verified_subject, p_verified_is_anonymous, false, p_verified_auth_expires_at)
$$;
create function private.discard_media_delivery(p_request_id uuid)
returns void language sql volatile security definer set search_path = '' as $$
  delete from private.media_delivery_preparations where request_id = p_request_id
$$;

alter function private.lock_media_delivery_state(uuid, boolean, uuid, text, smallint, timestamptz) owner to postgres;
alter function private.finish_media_delivery(uuid, uuid, boolean, boolean, timestamptz) owner to postgres;
alter function private.resolve_media_delivery(uuid, boolean, uuid, text, smallint, timestamptz) owner to postgres;
alter function private.authorize_original_media_delivery(uuid, uuid, boolean, timestamptz) owner to postgres;
alter function private.authorize_derivative_media_delivery(uuid, uuid, boolean, timestamptz) owner to postgres;
alter function private.discard_media_delivery(uuid) owner to postgres;
revoke all on function private.lock_media_delivery_state(uuid, boolean, uuid, text, smallint, timestamptz),
  private.finish_media_delivery(uuid, uuid, boolean, boolean, timestamptz),
  private.resolve_media_delivery(uuid, boolean, uuid, text, smallint, timestamptz),
  private.authorize_original_media_delivery(uuid, uuid, boolean, timestamptz),
  private.authorize_derivative_media_delivery(uuid, uuid, boolean, timestamptz),
  private.discard_media_delivery(uuid)
  from public, anon, authenticated, service_role, media_delivery_server;
grant execute on function private.resolve_media_delivery(uuid, boolean, uuid, text, smallint, timestamptz),
  private.authorize_original_media_delivery(uuid, uuid, boolean, timestamptz),
  private.authorize_derivative_media_delivery(uuid, uuid, boolean, timestamptz),
  private.discard_media_delivery(uuid) to media_delivery_server;

commit;
