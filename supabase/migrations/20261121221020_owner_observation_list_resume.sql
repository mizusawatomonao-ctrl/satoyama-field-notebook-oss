begin;

-- List-only authorization. The caller supplies already verified Auth claims.
-- Only known observations can appear in the result. A null media list discovers
-- representatives on first load; an array restricts subsequent checks to known IDs.
create function private.confirm_owner_observation_list(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid,
  p_survey uuid, p_rows jsonb, p_candidates jsonb, p_images boolean
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  actor uuid;
  session_deadline timestamptz;
  membership public.session_memberships%rowtype;
  asked record;
  asset record;
  representative uuid;
  first_video uuid;
  representative_kind text;
  entries jsonb;
  rows jsonb := '[]';
  decision text;
  source jsonb;
  live record;
  candidate jsonb;
  checked_at timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed'
    or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 1000
    or jsonb_typeof(p_candidates) is distinct from 'object'
    or p_images is null then
    raise exception 'observation_list_unavailable' using errcode = '42501';
  end if;
  -- Same Survey-first order as M4. Child state uses NOWAIT, including deletion.
  perform 1 from public.surveys where id = p_survey and authz_version = 2 for share;
  if not found then return '[]'; end if;
  actor := private.test_delete_identity(p_subject, p_expires, p_binding, p_session);
  session_deadline := private.lock_native_media_resume_session(p_subject, p_expires, p_session);
  select * into membership from public.session_memberships
    where survey_id = p_survey and participant_id = actor for share nowait;
  if not found or membership.role <> 'contributor' or membership.status <> 'active'
    or membership.valid_from > clock_timestamp()
    or membership.valid_until <= clock_timestamp() then
    return '[]';
  end if;

  for asked in
    select * from jsonb_to_recordset(p_rows) as r(id uuid, media uuid[]) order by id
  loop
    perform 1 from public.observations
      where id = asked.id and survey_id = p_survey and archived_at is null for share nowait;
    if not found then continue; end if;
    begin
      perform private.test_delete_assert_unfenced(asked.id);
    exception when insufficient_privilege then
      continue;
    end;

    entries := '[]';
    representative := null;
    first_video := null;
    for asset in
      select m.id, m.media_type, m.media_role, m.display_order
      from public.media_assets m
      join private.media_creator_attributions a on a.media_asset_id = m.id
      where m.observation_id = asked.id and m.archived_at is null and a.participant_id = actor
        and (asked.media is null or m.id = any(asked.media))
      order by array_position(asked.media, m.id), m.display_order, m.created_at, m.id
      for share of m, a nowait
    loop
      begin
        perform private.test_delete_assert_photo_unfenced(asset.id);
      exception when insufficient_privilege then
        continue;
      end;
      entries := entries || jsonb_build_array(jsonb_build_object(
        'media_asset_id', asset.id, 'observation_id', asked.id, 'media_type', asset.media_type,
        'media_role', asset.media_role, 'display_order', asset.display_order));
      if asset.media_type = 'image' then
        representative := coalesce(representative, asset.id);
      else
        first_video := coalesce(first_video, asset.id);
      end if;
    end loop;

    representative_kind := case when representative is null then 'poster' else 'thumbnail' end;
    representative := coalesce(representative, first_video);
    decision := 'none';
    if p_images and representative is not null then
      decision := 'delivery';
      candidate := p_candidates -> representative::text;
      -- Without a local candidate and with a registered row, ordinary M4
      -- delivery will validate everything it needs. Missing rows are checked
      -- by the existing generation eligibility/receipt boundary.
      if candidate is not null or not exists (
        select 1 from public.media_derivatives
        where media_asset_id = representative and kind::text = representative_kind
          and profile_version = 1
      ) then
        begin
          source := private.native_v2_thumbnail_source(
            p_subject, p_expires, p_binding, p_session, representative);
          if (source->>'ready')::boolean then
            if candidate is not null then
              select * into strict live from private.lock_media_delivery_state(
                p_subject, false, representative, representative_kind, 1::smallint, p_expires);
              -- The trusted generator writes without upsert, verifies bytes,
              -- and checks this SHA on the Storage row when registering.
              -- Match that row against the exact locked M4 registration.
              perform 1 from storage.objects s join public.media_derivatives d
                on d.media_asset_id = representative and d.kind::text = representative_kind
                  and d.profile_version = 1 and d.storage_path = s.name
              where live.survey_id = p_survey and live.observation_id = asked.id
                and live.storage_bucket = 'v2-media' and s.bucket_id = live.storage_bucket
                and s.name = live.storage_path and s.name = source->>'thumbnailPath'
                and d.mime_type = 'image/webp' and candidate->>'mime' = d.mime_type
                and s.metadata->>'mimetype' = d.mime_type
                and s.metadata->>'size' = d.byte_size::text
                and candidate->>'size' = d.byte_size::text
                and candidate->>'observation' = asked.id::text
                and candidate->>'kind' = representative_kind and candidate->>'version' = '1'
                and candidate->>'sha256' ~ '^[0-9a-f]{64}$'
                and candidate->>'sha256' = s.user_metadata->>'sha256'
              for share of s nowait;
              if found then decision := 'match'; end if;
            end if;
          elsif not exists (
            select 1 from private.protected_media_objects
            where media_asset_id = representative and object_class = 'derivative'
              and derivative_kind::text = representative_kind and profile_version = 1
          ) then
            decision := 'missing';
          end if;
        exception when no_data_found or insufficient_privilege then
          -- This target has no usable list proof. Existing M4 independently
          -- checks it; a failed source check never requests generation.
          decision := 'delivery';
        end;
      end if;
    end if;
    rows := rows || jsonb_build_array(jsonb_build_object(
      'id', asked.id, 'entries', entries, 'decision', decision));
  end loop;

  checked_at := clock_timestamp();
  if checked_at >= session_deadline or exists (
    select 1 from auth.users where id = p_subject and banned_until > checked_at
  ) then
    raise exception 'observation_list_unavailable' using errcode = '42501';
  end if;
  if membership.valid_until <= checked_at then return '[]'; end if;
  perform set_config('synchronous_commit', 'on', true);
  return rows;
end;
$$;

alter function private.confirm_owner_observation_list(
  uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean
) owner to postgres;
revoke all on function private.confirm_owner_observation_list(
  uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean
) from public, anon, authenticated, service_role, media_upload_server, test_delete_server;
grant execute on function private.confirm_owner_observation_list(
  uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean
) to media_delivery_server;

commit;
