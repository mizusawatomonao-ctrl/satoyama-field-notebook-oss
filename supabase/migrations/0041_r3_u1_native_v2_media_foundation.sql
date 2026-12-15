-- R3-U1: inactive A-S foundation. No reservation/finalization RPC or client.
-- A new bucket must be absent: never adopt an existing bucket/capability.
begin;

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('v2-media', 'v2-media', false, 47185920,
  array['image/jpeg','image/png','image/webp','image/heic','image/heif','video/mp4','video/webm']);

create table private.media_upload_reservations (
  id uuid primary key,
  operation_id uuid not null unique,
  storage_bucket text not null check (storage_bucket = 'v2-media'),
  storage_path text not null,
  observation_id uuid not null references public.observations(id) on delete restrict,
  survey_id uuid not null references public.surveys(id) on delete restrict,
  participant_id uuid not null references public.participants(id) on delete restrict,
  auth_subject uuid not null,
  binding_id uuid not null references public.participant_auth_bindings(id) on delete restrict,
  binding_epoch bigint not null check (binding_epoch > 0),
  membership_generation bigint not null check (membership_generation > 0),
  expected_size_bytes bigint not null check (expected_size_bytes between 1 and 47185920),
  expected_mime_type text not null check (expected_mime_type in
    ('image/jpeg','image/png','image/webp','image/heic','image/heif','video/mp4','video/webm')),
  expected_sha256 text not null check (expected_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default clock_timestamp() check (isfinite(created_at)),
  expires_at timestamptz not null check (isfinite(expires_at)),
  state text not null default 'reserved' check (state in
    ('reserved','upload_observed','finalized','expired','revoked','uncertain')),
  revoked_at timestamptz,
  state_changed_at timestamptz not null default clock_timestamp() check (isfinite(state_changed_at)),
  constraint media_upload_reservations_key unique (storage_bucket, storage_path),
  constraint media_upload_reservations_generated_key check
    (storage_path = auth_subject::text || '/native-v2/' || id::text),
  constraint media_upload_reservations_interval check (expires_at > created_at),
  constraint media_upload_reservations_revocation check
    ((state = 'revoked') = (revoked_at is not null) and (revoked_at is null or isfinite(revoked_at)))
);
comment on table private.media_upload_reservations is
  'U1 empty private ledger. Expected digest is intent, not verified bytes or a receipt. No public issuer/finalizer. U2 must add reviewed observed/finalized transitions, verification and atomic receipts.';
alter table private.media_upload_reservations owner to postgres;
alter table private.media_upload_reservations enable row level security;
revoke all on private.media_upload_reservations from public, anon, authenticated, service_role;

create function private.guard_media_upload_reservation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'DELETE' or tg_op = 'TRUNCATE' then
    raise exception 'media_reservation_is_retained' using errcode = '42501';
  elsif tg_op = 'UPDATE' then
    -- No re-key, rebinding, renewal, reuse or success transition in U1.
    if (to_jsonb(new) - array['state','revoked_at','state_changed_at']) is distinct from
       (to_jsonb(old) - array['state','revoked_at','state_changed_at'])
       or old.state <> 'reserved' or new.state not in ('expired','revoked','uncertain')
       or (new.state = 'expired' and new.expires_at > clock_timestamp()) then
      raise exception 'media_reservation_transition_unavailable' using errcode = '42501';
    end if;
    new.state_changed_at := clock_timestamp();
    if new.state = 'revoked' then new.revoked_at := new.state_changed_at; end if;
    return new;
  end if;
  if new.state <> 'reserved' or new.revoked_at is not null or new.expires_at <= clock_timestamp() then
    raise exception 'media_reservation_initial_state_required' using errcode = '23514';
  end if;
  -- Trusted SQL must still supply genuine live evidence. IDs are never authority.
  perform 1 from public.participant_auth_bindings b
    join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
    join public.participants p on p.id = b.participant_id
    join public.observations o on o.id = new.observation_id
    join public.surveys s on s.id = o.survey_id
    join public.sites st on st.id = s.site_id
    join public.programs pr on pr.id = s.program_id
    join public.session_memberships m on m.survey_id = s.id and m.participant_id = p.id
    where b.id = new.binding_id and b.binding_epoch = new.binding_epoch
      and b.auth_subject = new.auth_subject and p.id = new.participant_id
      and b.revoked_at is null and b.auth_kind = 'permanent'
      and u.deleted_at is null and not u.is_anonymous
      and p.status = 'active' and p.current_kind = 'account'
      and o.survey_id = new.survey_id and o.creator_participant_id = p.id
      and o.archived_at is null and s.authz_version = 2
      and s.ended_at is null and s.archived_at is null
      and st.authz_version = 2 and st.archived_at is null and pr.state = 'active'
      and m.status = 'active' and m.role = 'contributor'
      and m.generation = new.membership_generation
      and m.valid_from <= clock_timestamp()
      and (m.valid_until is null or clock_timestamp() < m.valid_until)
    for share of b,u,p,o,s,st,pr,m;
  if not found then
    raise exception 'media_reservation_evidence_unavailable' using errcode = '23514';
  end if;
  return new;
end;
$$;
alter function private.guard_media_upload_reservation() owner to postgres;
revoke all on function private.guard_media_upload_reservation() from public, anon, authenticated, service_role;
create trigger media_upload_reservations_guard before insert or update or delete
  on private.media_upload_reservations for each row
  execute function private.guard_media_upload_reservation();
create trigger media_upload_reservations_no_truncate before truncate
  on private.media_upload_reservations for each statement
  execute function private.guard_media_upload_reservation();

-- Isolated policy executor: no login, bypass, writes, role memberships or API.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'media_upload_policy_reader') then
    create role media_upload_policy_reader nologin noinherit nosuperuser nocreatedb
      nocreaterole noreplication nobypassrls;
  elsif exists (select 1 from pg_roles where rolname = 'media_upload_policy_reader'
    and (rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls))
    or exists (select 1 from pg_auth_members
      where member = 'media_upload_policy_reader'::regrole
        or (roleid = 'media_upload_policy_reader'::regrole and not (
          member = 'postgres'::regrole and admin_option and not inherit_option and not set_option
        ))) then
    raise exception 'media_upload_policy_reader_role_conflict';
  end if;
end;
$$;
create schema media_upload authorization postgres;
revoke all on schema media_upload from public, anon, authenticated, service_role;
grant usage on schema media_upload, private, public, storage to media_upload_policy_reader;
grant execute on function private.current_identity(),
  storage.allow_only_operation(text) to media_upload_policy_reader;
grant select on private.media_upload_reservations to media_upload_policy_reader;
grant select(id,survey_id,creator_participant_id,archived_at) on public.observations to media_upload_policy_reader;
grant select(id,site_id,program_id,authz_version,ended_at,archived_at) on public.surveys to media_upload_policy_reader;
grant select(id,authz_version,archived_at) on public.sites to media_upload_policy_reader;
grant select(id,state) on public.programs to media_upload_policy_reader;
grant select(survey_id,participant_id,role,status,generation,valid_from,valid_until)
  on public.session_memberships to media_upload_policy_reader;
do $$
declare v_table text;
begin
  foreach v_table in array array['private.media_upload_reservations','public.observations',
    'public.surveys','public.sites','public.programs','public.session_memberships'] loop
    execute format('create policy media_upload_policy_read on %s for select to media_upload_policy_reader using (true)', v_table);
  end loop;
end;
$$;

create function media_upload.may_insert_reserved_object(p_bucket text, p_key text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare v_identity record; v_at timestamptz := clock_timestamp(); v_subject uuid;
begin
  -- Exact auth.uid() request-GUC precedence, as in 0040. Migration postgres
  -- cannot grant USAGE on the managed auth schema. The canonical resolver
  -- still validates Auth and complete live binding under its existing owner.
  v_subject := coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),
    nullif(current_setting('request.jwt.claims',true),'')::jsonb ->> 'sub')::uuid;
  -- Anti-oracle gate before private lookups. No subject/participant arguments.
  if p_bucket is distinct from 'v2-media' or p_key is null or v_subject is null
    or split_part(p_key,'/',1) is distinct from v_subject::text
    or not storage.allow_only_operation('storage.object.upload') then return false; end if;
  select * into strict v_identity from private.current_identity();
  if v_identity.auth_kind <> 'permanent' then return false; end if;
  return exists (
    select 1 from private.media_upload_reservations r
    join public.observations o on o.id = r.observation_id and o.survey_id = r.survey_id
    join public.surveys s on s.id = o.survey_id
    join public.sites st on st.id = s.site_id
    join public.programs pr on pr.id = s.program_id
    join public.session_memberships m on m.survey_id = s.id and m.participant_id = r.participant_id
    where r.storage_bucket = p_bucket and r.storage_path = p_key
      and r.auth_subject = v_subject and r.participant_id = v_identity.participant_id
      and r.binding_id = v_identity.binding_id and r.binding_epoch = v_identity.binding_epoch
      and r.state = 'reserved' and r.revoked_at is null and r.expires_at > v_at
      and o.creator_participant_id = r.participant_id and o.archived_at is null
      and s.authz_version = 2 and s.ended_at is null and s.archived_at is null
      and st.authz_version = 2 and st.archived_at is null and pr.state = 'active'
      and m.status = 'active' and m.role = 'contributor' and m.generation = r.membership_generation
      and m.valid_from <= v_at and (m.valid_until is null or v_at < m.valid_until)
  );
exception when others then return false;
end;
$$;
revoke all on function media_upload.may_insert_reserved_object(text,text) from public, anon, authenticated, service_role;
-- Stored policy expressions can execute without caller schema USAGE. Direct
-- calls and PostgREST RPC discovery remain closed; EXECUTE alone is not an API.
grant execute on function media_upload.may_insert_reserved_object(text,text) to authenticated;
-- Same bounded ownership transfer as 0040: Hosted postgres is not superuser.
grant media_upload_policy_reader to postgres;
grant create on schema media_upload to media_upload_policy_reader;
alter function media_upload.may_insert_reserved_object(text,text) owner to media_upload_policy_reader;
revoke create on schema media_upload from media_upload_policy_reader;
revoke media_upload_policy_reader from postgres;
do $$
begin
  if exists (select 1 from pg_auth_members
    where member = 'media_upload_policy_reader'::regrole
      or (roleid = 'media_upload_policy_reader'::regrole and not (
        member = 'postgres'::regrole and admin_option and not inherit_option and not set_option
      ))) or has_schema_privilege('authenticated','media_upload','USAGE')
    or has_function_privilege('anon','media_upload.may_insert_reserved_object(text,text)','EXECUTE')
    or has_function_privilege('service_role','media_upload.may_insert_reserved_object(text,text)','EXECUTE')
    or not has_function_privilege('authenticated','media_upload.may_insert_reserved_object(text,text)','EXECUTE') then
    raise exception 'media_upload_policy_executor_not_closed';
  end if;
end;
$$;
create policy v2_media_reserved_standard_upload on storage.objects
  for insert to authenticated with check (
    bucket_id = 'v2-media' and media_upload.may_insert_reserved_object(bucket_id,name)
  );

-- Permit the future native metadata shape without opening the v2 write guard.
alter table public.media_assets drop constraint media_assets_storage_bucket_check;
alter table public.media_assets add constraint media_assets_storage_bucket_check
  check (storage_bucket in ('media','v2-media'));
create or replace function private.guard_media_asset_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_survey_id uuid; v_survey public.surveys%rowtype;
begin
  select o.survey_id into v_survey_id from public.observations o where o.id = new.observation_id;
  if v_survey_id is null then
    raise exception 'media_observation_not_found' using errcode = 'foreign_key_violation';
  end if;
  v_survey := private.lock_survey_scope(v_survey_id);
  if v_survey.authz_version <> 1 or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'v2_media_unavailable_until_pr6' using errcode = '42501';
  end if;
  if new.storage_bucket <> 'media' then
    raise exception 'v1_media_requires_legacy_bucket' using errcode = '23514';
  end if;
  return new;
end;
$$;
alter function private.guard_media_asset_mutation() owner to postgres;
revoke all on function private.guard_media_asset_mutation() from public, anon, authenticated;

alter table private.media_creator_attributions
  drop constraint media_creator_attributions_source_kind_check,
  alter column source_legacy_owner_id drop not null,
  add column source_reservation_id uuid unique
    references private.media_upload_reservations(id) on delete restrict,
  add constraint media_creator_attributions_source_shape check (
    (source_kind = 'legacy_owner_mapping' and source_legacy_owner_id is not null and source_reservation_id is null)
    or (source_kind = 'native_v2_reservation' and source_legacy_owner_id is null and source_reservation_id is not null)
  );
create or replace function private.validate_media_creator_attribution()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.source_kind = 'legacy_owner_mapping' then
    -- Preserve 0032's existing mapping, including converted v2 legacy rows.
    -- The new bucket cannot claim legacy provenance even with a real owner ID.
    perform 1 from public.media_assets ma join public.participants p
      on p.legacy_profile_id = ma.owner_id
      where ma.id = new.media_asset_id and p.id = new.participant_id
        and ma.owner_id = new.source_legacy_owner_id
        and ma.storage_bucket = 'media' for share of ma,p;
    if not found then
      raise exception 'media_creator_legacy_mapping_mismatch' using errcode = '23514';
    end if;
  elsif new.source_kind = 'native_v2_reservation' then
    -- Finalized is deliberately unreachable through U1's live transitions.
    -- U2 must atomically verify bytes, finalize, register protection and receipt.
    perform 1 from private.media_upload_reservations r
      join public.media_assets ma on ma.observation_id = r.observation_id
        and ma.storage_bucket = r.storage_bucket and ma.storage_path = r.storage_path
      join public.observations o on o.id = r.observation_id and o.survey_id = r.survey_id
      join public.surveys s on s.id = o.survey_id
      join public.participant_auth_bindings b on b.id = r.binding_id
        and b.participant_id = r.participant_id and b.binding_epoch = r.binding_epoch
        and b.auth_subject = r.auth_subject
      where r.id = new.source_reservation_id and r.participant_id = new.participant_id
        and ma.id = new.media_asset_id and s.authz_version = 2
        and o.creator_participant_id = r.participant_id and r.state = 'finalized'
        and ma.upload_status = 'uploaded' and ma.file_size_bytes = r.expected_size_bytes
        and ma.mime_type = r.expected_mime_type and ma.checksum_sha256 = r.expected_sha256
      for share of r,ma,o,s,b;
    if not found then
      raise exception 'media_creator_native_reservation_mismatch' using errcode = '23514';
    end if;
  else
    raise exception 'media_creator_source_unavailable' using errcode = '23514';
  end if;
  return new;
end;
$$;
alter function private.validate_media_creator_attribution() owner to postgres;
revoke all on function private.validate_media_creator_attribution() from public, anon, authenticated;
comment on column private.media_creator_attributions.source_reservation_id is
  'Native v2 immutable participant/binding/official Session intent evidence. Never a legacy Auth owner placeholder; not itself a release or Storage integrity proof.';

commit;
