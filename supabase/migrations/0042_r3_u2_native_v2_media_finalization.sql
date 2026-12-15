-- R3-U2, default OFF in the server. No login, credential or Hosted activation.
begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname='media_upload_server') then
    create role media_upload_server nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  elsif exists (select 1 from pg_roles where rolname='media_upload_server' and
    (rolcanlogin or rolinherit or rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls))
    or exists (select 1 from pg_auth_members where roleid='media_upload_server'::regrole or member='media_upload_server'::regrole) then
    raise exception 'media_upload_server_role_conflict';
  end if;
end;
$$;
grant usage on schema private to media_upload_server;

create table private.media_upload_receipts (
  id uuid primary key default gen_random_uuid(),
  reservation_id uuid not null unique references private.media_upload_reservations(id) on delete restrict,
  operation_id uuid not null unique,
  media_asset_id uuid not null unique references public.media_assets(id) on delete restrict,
  protected_object_id uuid not null unique references private.protected_media_objects(id) on delete restrict,
  protected_key_id uuid not null unique references private.protected_media_object_keys(id) on delete restrict,
  verified_size_bytes bigint not null check (verified_size_bytes between 1 and 47185920),
  verified_mime_type text not null,
  verified_sha256 text not null check (verified_sha256 ~ '^[0-9a-f]{64}$'),
  finalized_at timestamptz not null default clock_timestamp()
);
alter table private.media_upload_receipts enable row level security;
revoke all on private.media_upload_receipts from public, anon, authenticated, service_role, media_upload_server;
create trigger media_upload_receipts_immutable before update or delete on private.media_upload_receipts
  for each row execute function private.reject_preservation_mutation();
create trigger media_upload_receipts_no_truncate before truncate on private.media_upload_receipts
  for each statement execute function private.reject_preservation_mutation();

-- Unforgeable by application roles: no GUC or role-name based bypass. Consumed
-- within the same finalizer transaction, never retained across Storage I/O.
create table private.media_upload_finalization_gate (
  backend integer not null,
  transaction_id xid8 not null,
  reservation_id uuid not null references private.media_upload_reservations(id) on delete restrict,
  primary key (backend, transaction_id)
);
alter table private.media_upload_finalization_gate enable row level security;
revoke all on private.media_upload_finalization_gate from public, anon, authenticated, service_role, media_upload_server;

-- Survey is the only waiting state lock. NOWAIT below prevents reverse child ->
-- Survey trigger paths from deadlocking. Auth deletion acquires user first.
create function private.lock_native_media_upload(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_observation uuid
) returns table (participant_id uuid, binding_id uuid, binding_epoch bigint,
  membership_generation bigint, survey_id uuid, owner_id uuid)
language plpgsql volatile security invoker set search_path = '' as $$
declare
  s public.surveys%rowtype; o public.observations%rowtype;
  u auth.users%rowtype; b public.participant_auth_bindings%rowtype;
  p public.participants%rowtype; m public.session_memberships%rowtype;
  d public.device_installations%rowtype; st public.sites%rowtype;
  pr public.programs%rowtype; at_time timestamptz; hint uuid;
begin
  if current_setting('transaction_isolation') <> 'read committed'
    or p_subject is null or p_expires is null or not isfinite(p_expires)
    or jsonb_array_length(p_binding) is distinct from 6 then
    raise exception 'native_media_unavailable' using errcode = '42501';
  end if;
  select ob.survey_id into strict hint from public.observations ob where ob.id=p_observation;
  select * into strict s from public.surveys where id=hint for share;
  select * into strict u from auth.users where id=p_subject for share nowait;
  select * into strict b from public.participant_auth_bindings where id=(p_binding->>3)::uuid for share nowait;
  select * into strict p from public.participants where id=b.participant_id for share nowait;
  select * into strict m from public.session_memberships where session_memberships.survey_id=s.id
    and session_memberships.participant_id=p.id for share nowait;
  select * into strict d from public.device_installations where installation_id=(p_binding->>0)::uuid
    and auth_context_id=(p_binding->>1)::uuid for share nowait;
  select * into strict o from public.observations where id=p_observation for share nowait;
  select * into strict st from public.sites where id=s.site_id for share nowait;
  select * into strict pr from public.programs where id=s.program_id for share nowait;
  at_time := clock_timestamp();
  if p_expires <= at_time or u.deleted_at is not null or u.is_anonymous is distinct from false
    or b.auth_subject is distinct from p_subject or b.auth_user_id is distinct from u.id
    or b.revoked_at is not null or b.auth_kind <> 'permanent'
    or p.status <> 'active' or p.current_kind <> 'account'
    or p_binding is distinct from jsonb_build_array(d.installation_id,d.auth_context_id,p.id,b.id,b.binding_epoch,'permanent')
    or d.state <> 'active' or d.participant_id <> p.id or d.binding_id <> b.id
    or d.binding_epoch <> b.binding_epoch or d.auth_kind <> 'permanent'
    or s.authz_version <> 2 or s.ended_at is not null or s.archived_at is not null
    or st.authz_version <> 2 or st.archived_at is not null or pr.state <> 'active'
    or o.survey_id <> s.id or o.archived_at is not null or o.creator_participant_id is distinct from p.id
    or m.status <> 'active' or m.role <> 'contributor' or m.valid_from > at_time
    or (m.valid_until is not null and m.valid_until <= at_time) then
    raise exception 'native_media_unavailable' using errcode = '42501';
  end if;
  return query select p.id,b.id,b.binding_epoch,m.generation,s.id,o.owner_id;
exception when no_data_found or too_many_rows or lock_not_available then
  raise exception 'native_media_unavailable' using errcode = '42501';
end;
$$;

create function private.reserve_native_media_upload(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_observation uuid,
  p_operation uuid, p_size bigint, p_mime text, p_sha256 text
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare r private.media_upload_reservations%rowtype; live record; new_id uuid;
begin
  -- Serialize the operation before any state locks, including simultaneous first issue.
  perform pg_advisory_xact_lock(hashtextextended(p_operation::text, 42102));
  select * into r from private.media_upload_reservations where operation_id=p_operation for update;
  select * into live from private.lock_native_media_upload(p_subject,p_expires,p_binding,p_observation);
  if r.id is not null then
    if r.auth_subject is distinct from p_subject or r.observation_id is distinct from p_observation
      or r.participant_id <> live.participant_id or r.binding_id <> live.binding_id
      or r.binding_epoch <> live.binding_epoch or r.membership_generation <> live.membership_generation
      or r.survey_id <> live.survey_id or r.expected_size_bytes is distinct from p_size
      or r.expected_mime_type is distinct from p_mime or r.expected_sha256 is distinct from p_sha256
      or r.revoked_at is not null or r.state not in ('reserved','uncertain','finalized')
      or (r.state <> 'finalized' and r.expires_at <= clock_timestamp()) then
      raise exception 'native_media_unavailable' using errcode = '42501';
    end if;
  else
    new_id := gen_random_uuid();
    insert into private.media_upload_reservations(id,operation_id,storage_bucket,storage_path,
      observation_id,survey_id,participant_id,auth_subject,binding_id,binding_epoch,membership_generation,
      expected_size_bytes,expected_mime_type,expected_sha256,expires_at)
    values(new_id,p_operation,'v2-media',p_subject::text||'/native-v2/'||new_id::text,
      p_observation,live.survey_id,live.participant_id,p_subject,live.binding_id,live.binding_epoch,
      live.membership_generation,p_size,p_mime,p_sha256,clock_timestamp()+interval '30 minutes') returning * into r;
  end if;
  return to_jsonb(r);
end;
$$;

create function private.inspect_native_media_upload(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_reservation uuid, p_operation uuid
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare r private.media_upload_reservations%rowtype; live record; receipt jsonb;
begin
  select * into strict r from private.media_upload_reservations where id=p_reservation
    and operation_id=p_operation and auth_subject=p_subject for update;
  select * into live from private.lock_native_media_upload(p_subject,p_expires,p_binding,r.observation_id);
  if r.participant_id <> live.participant_id or r.binding_id <> live.binding_id
    or r.binding_epoch <> live.binding_epoch or r.membership_generation <> live.membership_generation
    or r.survey_id <> live.survey_id or r.revoked_at is not null
    or r.state not in ('reserved','uncertain','finalized')
    or (r.state <> 'finalized' and r.expires_at <= clock_timestamp()) then
    raise exception 'native_media_unavailable' using errcode = '42501';
  end if;
  select to_jsonb(x) into receipt from private.media_upload_receipts x where reservation_id=r.id;
  if (r.state = 'finalized') is distinct from (receipt is not null) then
    raise exception 'native_media_unavailable' using errcode = '42501';
  end if;
  return jsonb_build_object('reservation',to_jsonb(r),'receipt',receipt);
exception when no_data_found or too_many_rows then
  raise exception 'native_media_unavailable' using errcode = '42501';
end;
$$;

-- Preserve U1 insertion checks verbatim; only reviewed, gate-backed updates added.
alter function private.guard_media_upload_reservation() rename to guard_media_upload_reservation_u1;
drop trigger media_upload_reservations_guard on private.media_upload_reservations;
create trigger media_upload_reservations_insert_guard before insert or delete
  on private.media_upload_reservations for each row execute function private.guard_media_upload_reservation_u1();
create function private.guard_media_upload_reservation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if (to_jsonb(new)-array['state','revoked_at','state_changed_at']) is distinct from
      (to_jsonb(old)-array['state','revoked_at','state_changed_at']) then
    raise exception 'media_reservation_transition_unavailable' using errcode='42501';
  end if;
  if exists (select 1 from private.media_upload_finalization_gate where backend=pg_backend_pid()
    and transaction_id=pg_current_xact_id() and reservation_id=old.id) then
    if new.revoked_at is distinct from old.revoked_at or not
      ((old.state in ('reserved','uncertain') and new.state in ('reserved','uncertain','upload_observed'))
      or (old.state='upload_observed' and new.state='finalized')) then
      raise exception 'media_reservation_transition_unavailable' using errcode='42501';
    end if;
  elsif old.state <> 'reserved' or new.state not in ('expired','revoked','uncertain')
    or (new.state='expired' and new.expires_at > clock_timestamp()) then
    raise exception 'media_reservation_transition_unavailable' using errcode='42501';
  end if;
  new.state_changed_at := clock_timestamp();
  if new.state='revoked' then new.revoked_at := new.state_changed_at; end if;
  return new;
end;
$$;
create trigger media_upload_reservations_z_update before update on private.media_upload_reservations
  for each row execute function private.guard_media_upload_reservation();

create or replace function private.guard_media_asset_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_survey_id uuid; v_survey public.surveys%rowtype;
begin
  if tg_op='INSERT' and new.storage_bucket='v2-media' and exists (
    select 1 from private.media_upload_finalization_gate g join private.media_upload_reservations r on r.id=g.reservation_id
    join public.observations o on o.id=r.observation_id
    where g.backend=pg_backend_pid() and g.transaction_id=pg_current_xact_id()
      and r.state='upload_observed' and new.observation_id=r.observation_id and new.owner_id=o.owner_id
      and new.storage_path=r.storage_path and new.client_sync_id=r.operation_id
      and new.file_size_bytes=r.expected_size_bytes and new.mime_type=r.expected_mime_type
      and new.checksum_sha256=r.expected_sha256 and new.upload_status='uploaded') then return new; end if;
  select o.survey_id into v_survey_id from public.observations o where o.id=new.observation_id;
  if v_survey_id is null then raise exception 'media_observation_not_found' using errcode='23503'; end if;
  v_survey := private.lock_survey_scope(v_survey_id);
  if v_survey.authz_version <> 1 or not private.current_is_legacy_owner(v_survey.owner_id) then
    raise exception 'v2_media_unavailable_until_pr6' using errcode='42501';
  end if;
  if new.storage_bucket <> 'media' then raise exception 'v1_media_requires_legacy_bucket' using errcode='23514'; end if;
  return new;
end;
$$;

-- Retain owner == parent.owner, while native paths identify the creator's Auth
-- subject rather than the legacy parent owner. The exception requires the exact
-- unexposed finalizer gate; v1 and all ordinary calls keep 0008's checks.
create or replace function public.enforce_media_asset_consistency()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_observation_owner uuid;
  v_source_owner uuid;
  v_source_role public.media_role;
begin
  if tg_op = 'UPDATE' and new.owner_id <> old.owner_id then
    raise exception 'media_assets.owner_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.observation_id is distinct from old.observation_id then
    raise exception 'media_assets.observation_id cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.storage_path <> old.storage_path then
    raise exception 'media_assets.storage_path cannot be changed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and old.captured_at is not null
     and (new.captured_at is distinct from old.captured_at
          or new.captured_at_source is distinct from old.captured_at_source) then
    raise exception 'media_assets.captured_at is an immutable import snapshot; correct observations.observed_at instead'
      using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.media_role <> old.media_role then
    raise exception 'media_assets.media_role cannot be changed' using errcode = 'check_violation';
  end if;

  if new.source_media_asset_id is not null then
    if new.source_media_asset_id = new.id then
      raise exception 'media cannot be its own source' using errcode = 'check_violation';
    end if;
    select owner_id, media_role into v_source_owner, v_source_role
    from public.media_assets where id = new.source_media_asset_id;
    if v_source_owner is null then
      raise exception 'source media % does not exist or is not accessible', new.source_media_asset_id
        using errcode = 'foreign_key_violation';
    end if;
    if v_source_owner <> new.owner_id then
      raise exception 'source media must belong to the same owner' using errcode = 'check_violation';
    end if;
    if v_source_role <> 'original' then
      raise exception 'source media must be an original' using errcode = 'check_violation';
    end if;
  end if;

  -- Missing parent is rejected by the exactly-one-parent CHECK, not here.
  if new.observation_id is null then
    return new;
  end if;

  if split_part(new.storage_path, '/', 1) <> new.owner_id::text then
    -- Nested procedural IF keeps the private gate lookup unreachable for v1,
    -- including invalid v1 paths. Retain all 0008 capture/source invariants.
    if new.storage_bucket = 'v2-media' and tg_op = 'INSERT' then
      perform 1 from private.media_upload_finalization_gate g
        join private.media_upload_reservations r on r.id=g.reservation_id
        where g.backend=pg_backend_pid() and g.transaction_id=pg_current_xact_id()
          and r.state='upload_observed' and r.observation_id=new.observation_id
          and r.storage_bucket=new.storage_bucket and r.storage_path=new.storage_path;
      if not found then
        raise exception 'storage_path must start with the owner id' using errcode = 'check_violation';
      end if;
    else
      raise exception 'storage_path must start with the owner id' using errcode = 'check_violation';
    end if;
  end if;

  select owner_id into v_observation_owner from public.observations where id = new.observation_id;
  if v_observation_owner is null then
    raise exception 'observation % does not exist or is not accessible', new.observation_id
      using errcode = 'foreign_key_violation';
  end if;
  if v_observation_owner <> new.owner_id then
    raise exception 'media owner must own the observation' using errcode = 'check_violation';
  end if;

  return new;
end;
$$;

create function private.finish_native_media_upload(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_reservation uuid, p_operation uuid,
  p_outcome text, p_size bigint, p_mime text, p_sha256 text
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare checked jsonb; r private.media_upload_reservations%rowtype;
  media_id uuid; object_id uuid; key_id uuid; receipt jsonb; parent_owner uuid;
begin
  checked := private.inspect_native_media_upload(p_subject,p_expires,p_binding,p_reservation,p_operation);
  if checked->'receipt' <> 'null'::jsonb then return checked; end if;
  select * into strict r from private.media_upload_reservations where id=p_reservation;
  insert into private.media_upload_finalization_gate values(pg_backend_pid(),pg_current_xact_id(),r.id);
  if p_outcome='missing' and not exists (select 1 from storage.objects where bucket_id=r.storage_bucket and name=r.storage_path) then
    update private.media_upload_reservations set state='reserved' where id=r.id;
  elsif p_outcome='matched' and p_size is not distinct from r.expected_size_bytes
    and p_mime is not distinct from r.expected_mime_type and p_sha256 is not distinct from r.expected_sha256 then
    -- Actual bytes have been read and hashed by the trusted server. Storage
    -- metadata is NOT integrity proof. Lock the row to keep its identity stable.
    perform 1 from storage.objects where bucket_id=r.storage_bucket and name=r.storage_path for share nowait;
    if not found then raise exception 'native_media_unavailable' using errcode='42501'; end if;
    update private.media_upload_reservations set state='upload_observed' where id=r.id;
    select owner_id into strict parent_owner from public.observations where id=r.observation_id;
    insert into public.media_assets(owner_id,observation_id,client_sync_id,media_type,storage_bucket,
      storage_path,mime_type,file_size_bytes,checksum_sha256,upload_status,uploaded_at)
    values(parent_owner,r.observation_id,r.operation_id,
      (case when r.expected_mime_type like 'image/%' then 'image' else 'video' end)::public.media_type,
      r.storage_bucket,r.storage_path,p_mime,p_size,p_sha256,'uploaded',clock_timestamp()) returning id into media_id;
    update private.media_upload_reservations set state='finalized' where id=r.id;
    insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_reservation_id)
      values(media_id,r.participant_id,'native_v2_reservation',r.id);
    insert into private.protected_media_objects(media_asset_id,object_class) values(media_id,'original') returning id into object_id;
    insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
      values(object_id,r.storage_bucket,r.storage_path) returning id into key_id;
    insert into private.media_upload_receipts(reservation_id,operation_id,media_asset_id,protected_object_id,protected_key_id,
      verified_size_bytes,verified_mime_type,verified_sha256)
      values(r.id,r.operation_id,media_id,object_id,key_id,p_size,p_mime,p_sha256) returning to_jsonb(media_upload_receipts) into receipt;
  else
    update private.media_upload_reservations set state='uncertain' where id=r.id;
  end if;
  delete from private.media_upload_finalization_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id();
  perform set_config('synchronous_commit','on',true);
  return private.inspect_native_media_upload(p_subject,p_expires,p_binding,p_reservation,p_operation);
end;
$$;

-- PostgreSQL-owned, empty search_path, no PUBLIC/default service-role EXECUTE.
do $$
declare fn record;
begin
  for fn in select p.oid::regprocedure signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname in ('lock_native_media_upload','reserve_native_media_upload',
      'inspect_native_media_upload','finish_native_media_upload','guard_media_upload_reservation',
      'guard_media_asset_mutation') loop
    execute format('alter function %s owner to postgres',fn.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role,media_upload_server',fn.signature);
  end loop;
end;
$$;
grant execute on function private.reserve_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,bigint,text,text),
  private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid),
  private.finish_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,text,bigint,text,text) to media_upload_server;
comment on table private.media_upload_receipts is 'Immutable verified-byte finalization receipt, not a delivery grant. Only the exact live creator may retrieve it through the dedicated server.';
commit;
