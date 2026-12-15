-- v0.6 T0 photo target resolution. This function only produces a server-side
-- preview. Admission must recompute it under the target's write boundary.
begin;

create function private.test_delete_photo_target(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid, p_media uuid
) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  participant uuid;
  m public.media_assets%rowtype;
  o public.observations%rowtype;
  s private.test_delete_scopes%rowtype;
  r private.media_upload_reservations%rowtype;
  receipt private.media_upload_receipts%rowtype;
  thumbnail_path text;
begin
  perform private.test_delete_assert_caller();
  participant := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict m from public.media_assets where id=p_media;
  select * into strict o from public.observations where id=m.observation_id;
  select * into strict s from private.test_delete_scopes
    where auth_subject=p_subject and participant_id=participant and survey_id=o.survey_id;
  if s.stage<>'T0'
    or not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id)
    or o.creator_participant_id is distinct from participant
    or o.observer_id is distinct from p_subject
    or o.observation_visibility is distinct from 'private'
    or o.created_at<s.created_from or o.created_at>=s.created_until
    or (s.lineage='official_operation' and not exists(
      select 1 from private.official_survey_create_operations op
        where op.survey_id=o.survey_id and op.created_at<=o.created_at))
    or m.owner_id is distinct from p_subject
    or m.media_type is distinct from 'image'
    or m.media_role is distinct from 'original'
    or m.upload_status is distinct from 'uploaded'
    or m.storage_bucket is distinct from 'v2-media'
    or m.source_media_asset_id is not null
    or exists(select 1 from private.test_delete_jobs j where j.observation_id=o.id)
    or exists(select 1 from public.media_assets a where a.source_media_asset_id=m.id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  select * into strict receipt from private.media_upload_receipts where media_asset_id=m.id;
  select * into strict r from private.media_upload_reservations where id=receipt.reservation_id;
  if r.state is distinct from 'finalized'
    or r.auth_subject is distinct from p_subject
    or r.participant_id is distinct from participant
    or r.observation_id is distinct from o.id or r.survey_id is distinct from o.survey_id
    or r.operation_id is distinct from receipt.operation_id
    or m.client_sync_id is distinct from r.operation_id
    or r.storage_bucket is distinct from m.storage_bucket
    or r.storage_path is distinct from m.storage_path
    or r.expected_size_bytes is distinct from receipt.verified_size_bytes
    or r.expected_mime_type is distinct from receipt.verified_mime_type
    or r.expected_sha256 is distinct from receipt.verified_sha256
    or m.file_size_bytes is distinct from receipt.verified_size_bytes
    or m.mime_type is distinct from receipt.verified_mime_type
    or m.checksum_sha256 is distinct from receipt.verified_sha256
    or not exists(select 1 from private.media_creator_attributions a
      where a.media_asset_id=m.id and a.participant_id=participant
        and a.source_kind='native_v2_reservation' and a.source_reservation_id=r.id)
    or not exists(select 1 from private.protected_media_objects a
      join private.protected_media_object_keys k on k.protected_media_object_id=a.id
      where a.id=receipt.protected_object_id and a.media_asset_id=m.id
        and a.object_class='original' and k.id=receipt.protected_key_id
        and k.storage_bucket=m.storage_bucket and k.storage_path=m.storage_path) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  -- Keep the deterministic path in the preview even before the representative
  -- thumbnail has registered a row. A write may already be underway at that key.
  thumbnail_path := m.owner_id::text||'/observations/'||o.id::text
    ||'/derived/'||m.id::text||'/v1/thumbnail.webp';
  if exists(select 1 from public.media_derivatives d where d.media_asset_id=m.id
    and (d.kind<>'thumbnail' or d.profile_version<>1 or d.storage_path<>thumbnail_path))
    or exists(select 1 from public.media_derivatives d
      where d.storage_path=thumbnail_path and d.media_asset_id<>m.id)
    or exists(select 1 from public.media_assets a where a.id<>m.id
      and a.storage_bucket='v2-media' and a.storage_path in (m.storage_path,thumbnail_path))
    or exists(select 1 from private.protected_media_object_keys k
      join private.protected_media_objects a on a.id=k.protected_media_object_id
      where (a.media_asset_id=m.id and not (
        k.id=receipt.protected_key_id or
        (a.object_class='derivative' and a.derivative_kind='thumbnail' and a.profile_version=1
          and k.storage_bucket='v2-media' and k.storage_path=thumbnail_path)))
        or (a.media_asset_id<>m.id and k.storage_bucket='v2-media'
          and k.storage_path in (m.storage_path,thumbnail_path))) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;

  return jsonb_build_object(
    'kind','t0_photo','scope_id',s.id,'observation_id',o.id,'survey_id',o.survey_id,
    'media_id',m.id,'reservation_id',r.id,'operation_id',r.operation_id,'receipt_id',receipt.id,
    'original',jsonb_build_object('bucket',m.storage_bucket,'path',m.storage_path,
      'size',receipt.verified_size_bytes,'mime',receipt.verified_mime_type,'sha256',receipt.verified_sha256),
    'thumbnail',jsonb_build_object('bucket','v2-media','path',thumbnail_path));
exception when no_data_found or too_many_rows then
  raise exception 'test_delete_unavailable' using errcode='42501';
end;
$$;

revoke all on function private.test_delete_photo_target(uuid,timestamptz,jsonb,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function private.test_delete_photo_target(uuid,timestamptz,jsonb,uuid,uuid)
  to test_delete_server;

commit;
