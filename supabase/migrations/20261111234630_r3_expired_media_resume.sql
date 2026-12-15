-- Explicit same-reservation/key recovery only. No permits exist at deployment.
-- Issuer API is separately default OFF. No change to original expiry or bytes.
begin;

create table private.media_upload_resume_permits (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  reservation_id uuid not null references private.media_upload_reservations(id) on delete restrict,
  auth_subject uuid not null,
  auth_session_id uuid not null,
  full_binding jsonb not null check (jsonb_typeof(full_binding)='array' and jsonb_array_length(full_binding)=6),
  issued_at timestamptz not null default clock_timestamp() check (isfinite(issued_at)),
  expires_at timestamptz not null check (isfinite(expires_at)),
  verified_auth_expires_at timestamptz not null check (isfinite(verified_auth_expires_at)),
  check (expires_at > issued_at and expires_at <= issued_at + interval '15 minutes'
    and expires_at <= verified_auth_expires_at)
);
alter table private.media_upload_resume_permits owner to postgres;
alter table private.media_upload_resume_permits enable row level security;
revoke all on private.media_upload_resume_permits from public,anon,authenticated,service_role,media_upload_server;
create index media_upload_resume_permits_reservation_window
  on private.media_upload_resume_permits(reservation_id,expires_at);
create trigger media_upload_resume_permits_immutable before update or delete
  on private.media_upload_resume_permits for each row execute function private.reject_preservation_mutation();
create trigger media_upload_resume_permits_no_truncate before truncate
  on private.media_upload_resume_permits for each statement execute function private.reject_preservation_mutation();

create table private.media_upload_resume_context_gate (
  backend integer not null,
  transaction_id xid8 not null,
  reservation_id uuid not null references private.media_upload_reservations(id),
  auth_session_id uuid not null,
  primary key(backend,transaction_id,reservation_id)
);
alter table private.media_upload_resume_context_gate owner to postgres;
alter table private.media_upload_resume_context_gate enable row level security;
revoke all on private.media_upload_resume_context_gate from public,anon,authenticated,service_role,media_upload_server,media_upload_policy_reader;

-- Called only inside postgres-owned entry points. Lock order: reservation,
-- existing live scope locks, then Auth session. No client/session GUC authority.
create function private.lock_native_media_resume_session(p_subject uuid,p_expires timestamptz,p_session uuid)
returns timestamptz language plpgsql volatile security invoker set search_path='' as $$
declare s auth.sessions%rowtype;
begin
  select * into strict s from auth.sessions where id=p_session and user_id=p_subject for share nowait;
  if p_expires is null or not isfinite(p_expires) or p_expires <= clock_timestamp()
    or (s.not_after is not null and s.not_after <= clock_timestamp()) then
    raise exception 'native_media_unavailable' using errcode='42501';
  end if;
  return least(p_expires,coalesce(s.not_after,p_expires));
exception when no_data_found or too_many_rows or lock_not_available then
  raise exception 'native_media_unavailable' using errcode='42501';
end;
$$;

-- Old API signatures cannot bypass the live Auth-session gate after any resume.
alter function private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid) rename to inspect_native_media_upload_pre_resume;
revoke all on function private.inspect_native_media_upload_pre_resume(uuid,timestamptz,jsonb,uuid,uuid)
  from public,anon,authenticated,service_role,media_upload_server,media_upload_policy_reader;
create function private.inspect_native_media_upload(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare checked jsonb;
begin
  checked:=private.inspect_native_media_upload_pre_resume(p_subject,p_expires,p_binding,p_reservation,p_operation);
  if exists(select 1 from private.media_upload_resume_permits where reservation_id=p_reservation)
    and not exists(select 1 from private.media_upload_resume_context_gate where backend=pg_backend_pid()
      and transaction_id=pg_current_xact_id() and reservation_id=p_reservation) then
    raise exception 'native_media_unavailable' using errcode='42501';
  end if;
  return checked;
end;
$$;
revoke all on function private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function private.inspect_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid) to media_upload_server;

create function private.begin_native_media_resume_context(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid,p_session uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare checked jsonb;
begin
  checked:=private.inspect_native_media_upload_pre_resume(p_subject,p_expires,p_binding,p_reservation,p_operation);
  if exists(select 1 from private.media_upload_resume_permits where reservation_id=p_reservation) then
    perform private.lock_native_media_resume_session(p_subject,p_expires,p_session);
    insert into private.media_upload_resume_context_gate values(pg_backend_pid(),pg_current_xact_id(),p_reservation,p_session);
  end if;
  return checked;
end;
$$;

create function private.inspect_native_media_upload_bound(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid,p_session uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare checked jsonb;
begin
  checked:=private.begin_native_media_resume_context(p_subject,p_expires,p_binding,p_reservation,p_operation,p_session);
  delete from private.media_upload_resume_context_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id() and reservation_id=p_reservation;
  return checked;
end;
$$;

create function private.finish_native_media_upload_bound(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid,
  p_outcome text,p_size bigint,p_mime text,p_sha256 text,p_session uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare checked jsonb;
begin
  perform private.begin_native_media_resume_context(p_subject,p_expires,p_binding,p_reservation,p_operation,p_session);
  checked:=private.finish_native_media_upload(p_subject,p_expires,p_binding,p_reservation,p_operation,p_outcome,p_size,p_mime,p_sha256);
  delete from private.media_upload_resume_context_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id() and reservation_id=p_reservation;
  return checked;
end;
$$;

create function private.resume_native_media_upload(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_reservation uuid,p_operation uuid,p_request uuid,p_session uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare checked jsonb; r private.media_upload_reservations%rowtype;
  permit private.media_upload_resume_permits%rowtype; auth_until timestamptz; at_time timestamptz;
begin
  -- inspect takes the reservation UPDATE lock and all current authorization locks.
  checked:=private.inspect_native_media_upload_pre_resume(p_subject,p_expires,p_binding,p_reservation,p_operation);
  auth_until:=private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  if checked->'receipt' <> 'null'::jsonb then return checked; end if;
  select * into strict r from private.media_upload_reservations where id=p_reservation;
  if r.expires_at > clock_timestamp() or p_request is null then
    raise exception 'native_media_unavailable' using errcode='42501';
  end if;
  select * into permit from private.media_upload_resume_permits where request_id=p_request;
  if permit.id is not null and (permit.reservation_id<>r.id or permit.auth_subject<>p_subject
    or permit.full_binding is distinct from p_binding or permit.auth_session_id<>p_session) then
    raise exception 'native_media_unavailable' using errcode='42501';
  end if;
  -- The server already obtained an exact Storage-specific 404. Recheck DB
  -- absence under locks; an uncommitted late INSERT may still arrive afterwards.
  -- That is safe ONLY because every attempt uses this same immutable exact key.
  if exists(select 1 from storage.objects where bucket_id=r.storage_bucket and name=r.storage_path) then
    return checked;
  end if;
  if permit.id is null then
    if exists(select 1 from private.media_upload_resume_permits
      where reservation_id=r.id and expires_at>clock_timestamp()) then return checked; end if;
    at_time:=clock_timestamp();
    insert into private.media_upload_resume_permits(request_id,reservation_id,auth_subject,auth_session_id,
      full_binding,issued_at,expires_at,verified_auth_expires_at)
    values(p_request,r.id,p_subject,p_session,p_binding,at_time,least(at_time+interval '15 minutes',auth_until),p_expires)
    returning * into permit;
  end if;
  -- Expired request IDs return their unchanged permit; never renew implicitly.
  perform set_config('synchronous_commit','on',true);
  return checked || jsonb_build_object('resume_permit',to_jsonb(permit));
end;
$$;

-- A boolean-only policy helper. No new raw SELECT permission on Auth, devices,
-- or even the permit ledger is granted to the policy reader or API caller.
create function private.native_media_resume_insert_live(p_reservation uuid,p_session uuid,p_expires timestamptz)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare r private.media_upload_reservations%rowtype; permit private.media_upload_resume_permits%rowtype; live record;
begin
  select * into strict r from private.media_upload_reservations where id=p_reservation for share nowait;
  select * into strict permit from private.media_upload_resume_permits
    where reservation_id=r.id and auth_session_id=p_session and expires_at>clock_timestamp();
  select * into live from private.lock_native_media_upload(r.auth_subject,p_expires,permit.full_binding,r.observation_id);
  perform private.lock_native_media_resume_session(r.auth_subject,p_expires,p_session);
  return r.revoked_at is null and r.state in ('reserved','uncertain') and r.expires_at<=clock_timestamp()
    and permit.auth_subject=r.auth_subject and permit.expires_at>clock_timestamp()
    and r.participant_id=live.participant_id and r.binding_id=live.binding_id
    and r.binding_epoch=live.binding_epoch and r.membership_generation=live.membership_generation
    and r.survey_id=live.survey_id;
exception when others then return false;
end;
$$;

do $$
declare f record;
begin
  for f in select p.oid::regprocedure signature from pg_proc p where p.pronamespace='private'::regnamespace
    and p.proname in ('lock_native_media_resume_session','begin_native_media_resume_context','inspect_native_media_upload_bound',
      'finish_native_media_upload_bound','resume_native_media_upload','native_media_resume_insert_live') loop
    execute format('alter function %s owner to postgres',f.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role,media_upload_server,media_upload_policy_reader',f.signature);
  end loop;
end;
$$;
grant execute on function private.inspect_native_media_upload_bound(uuid,timestamptz,jsonb,uuid,uuid,uuid),
  private.finish_native_media_upload_bound(uuid,timestamptz,jsonb,uuid,uuid,text,bigint,text,text,uuid),
  private.resume_native_media_upload(uuid,timestamptz,jsonb,uuid,uuid,uuid,uuid) to media_upload_server;
grant execute on function private.native_media_resume_insert_live(uuid,uuid,timestamptz) to media_upload_policy_reader;

-- Replace only the original helper's expiry branch. Existing policy, owner and
-- operation/exact-key/creator/contributor conditions remain unchanged.
grant media_upload_policy_reader to postgres;
grant create on schema media_upload to media_upload_policy_reader;
set local role media_upload_policy_reader;
create or replace function media_upload.may_insert_reserved_object(p_bucket text,p_key text)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_identity record; v_at timestamptz:=clock_timestamp(); v_subject uuid; claims jsonb;
begin
  claims:=nullif(current_setting('request.jwt.claims',true),'')::jsonb;
  v_subject:=coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),claims->>'sub')::uuid;
  if p_bucket is distinct from 'v2-media' or p_key is null or v_subject is null
    or split_part(p_key,'/',1) is distinct from v_subject::text
    or not storage.allow_only_operation('storage.object.upload') then return false; end if;
  select * into strict v_identity from private.current_identity();
  if v_identity.auth_kind<>'permanent' then return false; end if;
  return exists(
    select 1 from private.media_upload_reservations r
    join public.observations o on o.id=r.observation_id and o.survey_id=r.survey_id
    join public.surveys s on s.id=o.survey_id
    join public.sites st on st.id=s.site_id
    join public.programs pr on pr.id=s.program_id
    join public.session_memberships m on m.survey_id=s.id and m.participant_id=r.participant_id
    where r.storage_bucket=p_bucket and r.storage_path=p_key
      and r.auth_subject=v_subject and r.participant_id=v_identity.participant_id
      and r.binding_id=v_identity.binding_id and r.binding_epoch=v_identity.binding_epoch
      and r.revoked_at is null
      and ((r.state='reserved' and r.expires_at>v_at)
        or (r.state in ('reserved','uncertain') and r.expires_at<=v_at
          and private.native_media_resume_insert_live(r.id,(claims->>'session_id')::uuid,to_timestamp((claims->>'exp')::double precision))))
      and o.creator_participant_id=r.participant_id and o.archived_at is null
      and s.authz_version=2 and s.ended_at is null and s.archived_at is null
      and st.authz_version=2 and st.archived_at is null and pr.state='active'
      and m.status='active' and m.role='contributor' and m.generation=r.membership_generation
      and m.valid_from<=v_at and (m.valid_until is null or v_at<m.valid_until)
  );
exception when others then return false;
end;
$$;
reset role;
revoke create on schema media_upload from media_upload_policy_reader;
revoke media_upload_policy_reader from postgres;
comment on table private.media_upload_resume_permits is
  'Append-only explicit <=15-minute same-key resume admission; not a receipt or delivery grant. API default OFF.';
commit;
