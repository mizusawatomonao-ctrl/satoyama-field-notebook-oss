-- M5-I1 only: inactive classifier and EMPTY seal foundation. No Storage policy,
-- seal operation, mutation barrier, backfill, delivery activation or cutover.
begin;

create table private.media_storage_seals (
  survey_id uuid primary key references public.surveys(id) on delete restrict,
  operation_id uuid not null unique,
  authorized_actor uuid not null,
  sealed_at timestamptz not null default clock_timestamp(),
  audit_reference uuid not null,
  constraint media_storage_seals_fixed_cohort check (survey_id in (
    '127b138c-9882-4ddc-a7ce-29a936bda0de'::uuid,
    '380b1109-c427-4c3b-bbd0-51deacb38591'::uuid
  ))
);
comment on table private.media_storage_seals is
  'Empty append-only S1/S2 marker foundation. A marker alone proves neither a DB mutation barrier nor Storage quiescence/readiness. Trusted operation and audit semantics require M6/M7 review.';
comment on column private.media_storage_seals.authorized_actor is
  'Opaque retained actor evidence identifier, not a credential/binding FK or an authorization grant. M6/M7 must validate actor authority and audit reference atomically.';
alter table private.media_storage_seals owner to postgres;
alter table private.media_storage_seals enable row level security;
revoke all on private.media_storage_seals from public, anon, authenticated, service_role;
create trigger media_storage_seals_append_only before update or delete
  on private.media_storage_seals for each row
  execute function private.reject_preservation_mutation();
create trigger media_storage_seals_no_truncate before truncate
  on private.media_storage_seals for each statement
  execute function private.reject_preservation_mutation();

-- A non-login, non-bypass owner with column SELECT only. Dedicated SELECT
-- policies avoid superuser/BYPASSRLS ownership and grant no API-role access.
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'media_storage_classifier') then
    create role media_storage_classifier nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  elsif exists (select 1 from pg_catalog.pg_roles where rolname = 'media_storage_classifier'
    and (rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls))
    or exists (select 1 from pg_catalog.pg_auth_members
      where member = 'media_storage_classifier'::regrole
        or (roleid = 'media_storage_classifier'::regrole and not (
          member = 'postgres'::regrole and admin_option and not inherit_option and not set_option
        ))) then
    raise exception 'media_storage_classifier_role_conflict';
  end if;
end;
$$;
create schema media_containment authorization postgres;
revoke all on schema media_containment from public, anon, authenticated, service_role;
grant usage on schema media_containment, private, public to media_storage_classifier;
grant select (survey_id) on private.media_storage_seals to media_storage_classifier;
grant select (protected_media_object_id, storage_bucket, storage_path)
  on private.protected_media_object_keys to media_storage_classifier;
grant select (id, media_asset_id, object_class, derivative_kind, profile_version)
  on private.protected_media_objects to media_storage_classifier;
grant select (id, owner_id, observation_id, storage_bucket, storage_path)
  on public.media_assets to media_storage_classifier;
grant select (media_asset_id, kind, profile_version, storage_path)
  on public.media_derivatives to media_storage_classifier;
grant select (id, survey_id) on public.observations to media_storage_classifier;
grant select (id, authz_version) on public.surveys to media_storage_classifier;
do $$
declare v_table text;
begin
  foreach v_table in array array[
    'private.media_storage_seals', 'private.protected_media_object_keys',
    'private.protected_media_objects', 'public.media_assets',
    'public.media_derivatives', 'public.observations', 'public.surveys'
  ] loop
    execute format('create policy media_storage_classifier_read on %s for select to media_storage_classifier using (true)', v_table);
  end loop;
end;
$$;

-- TRUE means only "no M5 veto", never an access grant or proof of non-protection.
-- The owner-folder check is an anti-oracle gate, not v2 creator authorization.
-- It runs BEFORE any private/live lookup, including for unknown/invalid claims.
-- STABLE uses one statement snapshot; this is not a seal serialization barrier.
create function media_containment.m5_allow_direct_media_object(p_bucket text, p_key text)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare v_subject pg_catalog.uuid; v_allow pg_catalog.bool;
begin
  if p_bucket is null or p_key is null
    or pg_catalog.char_length(p_bucket) not between 1 and 1024
    or pg_catalog.char_length(p_key) not between 1 and 1024 then
    return false;
  end if;
  if p_bucket <> 'media' then return true; end if;
  -- Same verified request GUC precedence/cast as auth.uid(), without granting
  -- this role access to Supabase's separately-owned auth schema. Migration
  -- postgres cannot grant auth USAGE on real Supabase; do not widen Auth ACLs.
  v_subject := coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub')
  )::pg_catalog.uuid;
  if v_subject is null
    or pg_catalog.split_part(p_key, '/', 1) <> v_subject::pg_catalog.text
    or pg_catalog.strpos(p_key, '/') = 0
    or pg_catalog.length(p_key) <= pg_catalog.length(v_subject::pg_catalog.text) + 1 then
    return false;
  end if;

  with candidates as (
    -- Keep dangling registry keys as candidates; never erase them via INNER JOIN.
    select po.media_asset_id, po.object_class, po.derivative_kind, po.profile_version,
      po.id is null as broken
    from private.protected_media_object_keys k
    left join private.protected_media_objects po on po.id = k.protected_media_object_id
    where k.storage_bucket = p_bucket and k.storage_path = p_key
    union
    select ma.id, 'original', null::public.media_derivative_kind, null::pg_catalog.int2, false
    from public.media_assets ma
    where ma.storage_bucket = p_bucket and ma.storage_path = p_key
    union
    -- Derivatives have no bucket column: a missing parent is unsafe in media.
    select d.media_asset_id, 'derivative', d.kind, d.profile_version, false
    from public.media_derivatives d where d.storage_path = p_key
  ), resolved as (
    select c.*, ma.id as live_media, o.id as live_observation, s.id as live_survey,
      ma.storage_bucket, ma.owner_id, s.authz_version, seal.survey_id as sealed_survey,
      d.media_asset_id as live_derivative
    from candidates c
    left join public.media_assets ma on ma.id = c.media_asset_id
    left join public.observations o on o.id = ma.observation_id
    left join public.surveys s on s.id = o.survey_id
    left join private.media_storage_seals seal on seal.survey_id = s.id
    left join public.media_derivatives d on c.object_class = 'derivative'
      and d.media_asset_id = c.media_asset_id and d.kind = c.derivative_kind
      and d.profile_version = c.profile_version
  )
  select case
    when count(*) = 0 then true -- UNKNOWN: delegate to legacy folder RLS only.
    when count(*) <> 1 then false -- Logical collision, even within one Media.
    else coalesce(bool_and(
      not broken and live_media is not null and live_observation is not null
      and live_survey is not null and storage_bucket = p_bucket and owner_id = v_subject
      and authz_version in (1, 2)
      and ((object_class = 'original' and derivative_kind is null and profile_version is null)
        or (object_class = 'derivative' and derivative_kind is not null
          and profile_version > 0 and live_derivative is not null))
      and not (live_survey in (
        '127b138c-9882-4ddc-a7ce-29a936bda0de'::pg_catalog.uuid,
        '380b1109-c427-4c3b-bbd0-51deacb38591'::pg_catalog.uuid
      ) and (authz_version = 2 or sealed_survey is not null))
      -- Other healthy v1 is outside M5; other v2 is not proven out of scope.
      and (authz_version = 1 or live_survey in (
        '127b138c-9882-4ddc-a7ce-29a936bda0de'::pg_catalog.uuid,
        '380b1109-c427-4c3b-bbd0-51deacb38591'::pg_catalog.uuid
      ))
    ), false)
  end into v_allow from resolved;
  return v_allow;
end;
$$;
-- Close default EXECUTE while postgres still owns the function. After the
-- ownership transfer and SET-membership removal, non-superuser postgres cannot
-- revoke the new owner's ACL (REVOKE would only warn and leave PUBLIC intact).
revoke all on function media_containment.m5_allow_direct_media_object(text, text)
  from public, anon, authenticated, service_role;
-- Ownership transfer needs SET membership and schema CREATE, only within this
-- transaction (including on Supabase's non-superuser postgres migration role).
grant media_storage_classifier to postgres;
grant create on schema media_containment to media_storage_classifier;
alter function media_containment.m5_allow_direct_media_object(text, text) owner to media_storage_classifier;
revoke create on schema media_containment from media_storage_classifier;
revoke media_storage_classifier from postgres;
-- PostgreSQL's non-superuser CREATEROLE bootstrap may retain an automatic
-- ADMIN-only grant to postgres from the bootstrap superuser. It has neither
-- SET nor INHERIT and is not an application membership. Refuse any other edge.
do $$
begin
  if exists (select 1 from pg_catalog.pg_auth_members
    where member = 'media_storage_classifier'::regrole
      or (roleid = 'media_storage_classifier'::regrole and not (
        member = 'postgres'::regrole and admin_option and not inherit_option and not set_option
      ))) then
    raise exception 'media_storage_classifier_membership_conflict';
  end if;
end;
$$;
-- Do not silently accept an ineffective GRANT/REVOKE on another owner's object.
do $$
begin
  if exists (
    select 1 from pg_catalog.pg_proc p,
      lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    where p.oid = 'media_containment.m5_allow_direct_media_object(text,text)'::regprocedure
      and a.grantee = 0
  ) or exists (
    select 1 from pg_catalog.pg_roles r
    where r.rolname in ('anon', 'authenticated', 'service_role')
      and (pg_catalog.has_function_privilege(r.oid,
        'media_containment.m5_allow_direct_media_object(text,text)', 'EXECUTE')
        or pg_catalog.has_schema_privilege(r.oid, 'media_containment', 'USAGE'))
  ) then
    raise exception 'media_storage_classifier_acl_not_closed';
  end if;
end;
$$;

commit;
