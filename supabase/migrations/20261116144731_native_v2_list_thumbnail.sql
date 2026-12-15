-- Creator-only generation from an immutable native v2 image receipt.
-- The trusted R3 caller receives only a server-derived original and thumbnail key.
begin;

-- The legacy child INSERT trigger rejects every v2 row. Allow the exact
-- thumbnail INSERT only while its verified registration transaction holds this gate.
create table private.native_v2_thumbnail_insert_gate (
  transaction_id xid8 not null,
  backend integer not null,
  media_id uuid not null,
  path text not null,
  width integer not null,
  height integer not null,
  byte_size bigint not null,
  primary key(transaction_id,backend,media_id)
);
alter table private.native_v2_thumbnail_insert_gate enable row level security;
revoke all on private.native_v2_thumbnail_insert_gate
  from public,anon,authenticated,service_role,media_upload_server,media_delivery_server;

create or replace function private.guard_media_child_insert()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  parent_survey_id uuid;
  survey public.surveys%rowtype;
begin
  if tg_table_name='media_derivatives' then
    if new.kind='thumbnail' and new.profile_version=1 and new.mime_type='image/webp'
      and new.source_time_ms is null and exists(
        select 1 from private.native_v2_thumbnail_insert_gate g
          where g.transaction_id=pg_current_xact_id() and g.backend=pg_backend_pid()
            and g.media_id=new.media_asset_id and g.path=new.storage_path
            and g.width=new.width and g.height=new.height and g.byte_size=new.byte_size
      ) then
      return new;
    end if;
  end if;
  select o.survey_id into parent_survey_id from public.media_assets ma
    join public.observations o on o.id=ma.observation_id where ma.id=new.media_asset_id;
  if parent_survey_id is null then
    raise exception 'media_parent_not_found' using errcode='23503';
  end if;
  survey := private.lock_survey_scope(parent_survey_id);
  if survey.authz_version<>1 or not private.current_is_legacy_owner(survey.owner_id) then
    raise exception 'v2_media_unavailable_until_pr6' using errcode='42501';
  end if;
  return new;
end;
$$;

create function private.native_v2_thumbnail_source(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid, p_media uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  live record;
  device public.device_installations%rowtype;
  media public.media_assets%rowtype;
  receipt private.media_upload_receipts%rowtype;
  reservation private.media_upload_reservations%rowtype;
  target text;
  ready boolean;
begin
  -- Reuse the current M4 creator/membership and deletion-fence boundary.
  select * into strict live from private.lock_media_delivery_state(
    p_subject,false,p_media,'original',null,p_expires);
  select * into strict device from public.device_installations d
    where d.installation_id=(p_binding->>0)::uuid and d.auth_context_id=(p_binding->>1)::uuid
    for share nowait;
  perform private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  if p_binding is distinct from jsonb_build_array(device.installation_id,device.auth_context_id,
      live.participant_id,live.binding_id,live.binding_epoch,'permanent')
    or device.state is distinct from 'active'
    or device.participant_id is distinct from live.participant_id
    or device.binding_id is distinct from live.binding_id
    or device.binding_epoch is distinct from live.binding_epoch
    or device.auth_kind is distinct from 'permanent'
    or exists(select 1 from private.media_storage_seals s where s.survey_id=live.survey_id)
    or exists(select 1 from private.legacy_survey_cutover_completions c where c.survey_id=live.survey_id) then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;
  select * into strict media from public.media_assets a where a.id=p_media;
  select * into strict receipt from private.media_upload_receipts x where x.media_asset_id=p_media;
  select * into strict reservation from private.media_upload_reservations r
    where r.id=receipt.reservation_id for share nowait;
  if media.media_type is distinct from 'image' or media.upload_status is distinct from 'uploaded'
    or media.media_role is distinct from 'original' or live.storage_bucket is distinct from 'v2-media'
    or receipt.verified_mime_type not in ('image/jpeg','image/png','image/webp','image/heic','image/heif')
    or reservation.state is distinct from 'finalized'
    or reservation.operation_id is distinct from receipt.operation_id
    or reservation.observation_id is distinct from live.observation_id
    or reservation.participant_id is distinct from live.participant_id
    or reservation.storage_bucket is distinct from live.storage_bucket
    or reservation.storage_path is distinct from live.storage_path
    or reservation.expected_size_bytes is distinct from receipt.verified_size_bytes
    or reservation.expected_mime_type is distinct from receipt.verified_mime_type
    or reservation.expected_sha256 is distinct from receipt.verified_sha256
    or receipt.protected_object_id is distinct from live.protected_object_id
    or receipt.protected_key_id is distinct from live.protected_key_id
    or media.file_size_bytes is distinct from receipt.verified_size_bytes
    or media.mime_type is distinct from receipt.verified_mime_type
    or media.checksum_sha256 is distinct from receipt.verified_sha256
    or not exists(select 1 from private.media_creator_attributions a
       where a.media_asset_id=p_media and a.participant_id=live.participant_id
         and a.source_kind='native_v2_reservation' and a.source_reservation_id=reservation.id) then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;

  target := media.owner_id::text||'/observations/'||live.observation_id::text
    ||'/derived/'||p_media::text||'/v1/thumbnail.webp';
  select exists(
    select 1 from public.media_derivatives d
    join private.protected_media_objects o on o.media_asset_id=d.media_asset_id
      and o.object_class='derivative' and o.derivative_kind=d.kind and o.profile_version=d.profile_version
    join private.protected_media_object_keys k on k.protected_media_object_id=o.id
      and k.storage_bucket='v2-media' and k.storage_path=target
    where d.media_asset_id=p_media and d.kind='thumbnail' and d.profile_version=1
      and d.storage_path=target
  ) into ready;
  if not ready and exists(select 1 from public.media_derivatives d
      where d.media_asset_id=p_media and d.kind='thumbnail' and d.profile_version=1) then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('originalPath',live.storage_path,'thumbnailPath',target,
    'originalSize',receipt.verified_size_bytes,'originalMime',receipt.verified_mime_type,
    'originalSha',receipt.verified_sha256,'ready',ready);
end;
$$;

create function private.register_native_v2_thumbnail(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid, p_media uuid,
  p_path text, p_width integer, p_height integer, p_size bigint, p_sha text
) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare
  state jsonb;
  object_id uuid;
  existing public.media_derivatives%rowtype;
begin
  -- The G0 child guard takes a Survey UPDATE lock on INSERT. Acquire it first
  -- to avoid upgrading concurrent M4 SHARE locks at that trigger.
  perform 1 from public.media_assets a
    join public.observations o on o.id=a.observation_id
    join public.surveys s on s.id=o.survey_id
    where a.id=p_media for update of s nowait;
  if not found then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;
  state := private.native_v2_thumbnail_source(p_subject,p_expires,p_binding,p_session,p_media);
  if p_path is distinct from state->>'thumbnailPath' or p_width is null or p_height is null
    or p_width not between 1 and 480 or p_height not between 1 and 480
    or p_size is null or p_size not between 1 and 2097152
    or p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;
  -- Verify the live, exact Storage metadata independently of claimed bytes.
  perform 1 from storage.objects s where s.bucket_id='v2-media' and s.name=p_path
    and s.metadata->>'mimetype'='image/webp' and s.metadata->>'size'=p_size::text
    and s.user_metadata->>'sha256'=p_sha for share nowait;
  if not found then
    raise exception 'native_v2_thumbnail_unavailable' using errcode='42501';
  end if;
  if (state->>'ready')::boolean then
    select * into strict existing from public.media_derivatives d
      where d.media_asset_id=p_media and d.kind='thumbnail' and d.profile_version=1;
    return existing.width=p_width and existing.height=p_height and existing.byte_size=p_size;
  end if;
  insert into private.native_v2_thumbnail_insert_gate
    values(pg_current_xact_id(),pg_backend_pid(),p_media,p_path,p_width,p_height,p_size);
  insert into public.media_derivatives(media_asset_id,kind,profile_version,storage_path,
    mime_type,width,height,byte_size)
    values(p_media,'thumbnail',1,p_path,'image/webp',p_width,p_height,p_size);
  delete from private.native_v2_thumbnail_insert_gate
    where transaction_id=pg_current_xact_id() and backend=pg_backend_pid() and media_id=p_media;
  insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
    values(p_media,'derivative','thumbnail',1) returning id into object_id;
  insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
    values(object_id,'v2-media',p_path);
  perform set_config('synchronous_commit','on',true);
  return true;
end;
$$;

revoke all on function private.native_v2_thumbnail_source(uuid,timestamptz,jsonb,uuid,uuid),
  private.register_native_v2_thumbnail(uuid,timestamptz,jsonb,uuid,uuid,text,integer,integer,bigint,text)
  from public,anon,authenticated,service_role,media_delivery_server;
grant execute on function private.native_v2_thumbnail_source(uuid,timestamptz,jsonb,uuid,uuid),
  private.register_native_v2_thumbnail(uuid,timestamptz,jsonb,uuid,uuid,text,integer,integer,bigint,text)
  to media_upload_server;
commit;
