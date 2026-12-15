-- Expiration closes Storage INSERT, not authenticated verification of existing bytes.
-- Preserve all identity, lifecycle, binding/generation and immutable ledger checks.
-- No ACL, RLS, Storage helper, expiry, path or existing receipt changes.
begin;

create or replace function private.reserve_native_media_upload(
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
      or r.revoked_at is not null or r.state not in ('reserved','uncertain','finalized') then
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

create or replace function private.inspect_native_media_upload(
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
    or r.state not in ('reserved','uncertain','finalized') then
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

create or replace function private.finish_native_media_upload(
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
  if p_outcome='missing' and r.expires_at > clock_timestamp() and not exists (select 1 from storage.objects where bucket_id=r.storage_bucket and name=r.storage_path) then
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

commit;
