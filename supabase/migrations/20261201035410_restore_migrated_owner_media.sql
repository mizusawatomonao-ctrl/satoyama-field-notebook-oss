begin;

-- Require the previous closed function. Creating it on a drifted database
-- would give it the default function EXECUTE privileges.
do $$
begin
  if to_regprocedure(
    'private.confirm_owner_observation_list(uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean)'
  ) is null then
    raise exception 'owner_observation_list_confirmation_required';
  end if;
end;
$$;

-- Preserve the list response and ACL. Owner detail also recognizes originals
-- registered by legacy cutover and checks their current M4 delivery state.
create or replace function private.confirm_owner_observation_list(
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
  target record;
  targets jsonb;
  decisions jsonb;
  detail boolean := coalesce(p_rows->0->'detail' = 'true'::jsonb, false);
  empty_result jsonb := case when detail then '{"detail":[]}'::jsonb else '[]'::jsonb end;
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
    or p_images is null
    or (detail and (jsonb_array_length(p_rows) <> 1
      or p_rows->0->'media' is distinct from 'null'::jsonb)) then
    raise exception 'observation_list_unavailable' using errcode = '42501';
  end if;
  -- An already-fenced detail can be denied without taking any share locks
  -- needed by the accepted delete job after Storage work. Positive results
  -- still require the existing locked fence checks below.
  if detail and (
    exists (
      select 1 from private.test_delete_jobs j where j.observation_id = (p_rows->0->>'id')::uuid
        and j.target_kind in ('observation_no_media', 't0_observation')
    )
    or exists (
      select 1 from private.test_delete_tombstones t
      where t.id_kind = 'observation' and t.target_id = (p_rows->0->>'id')::uuid
    )
  ) then
    return empty_result;
  end if;
  -- Same Survey-first order as M4. Child state uses NOWAIT, including deletion.
  perform 1 from public.surveys where id = p_survey and authz_version = 2 for share;
  if not found then return empty_result; end if;
  actor := private.test_delete_identity(p_subject, p_expires, p_binding, p_session);
  session_deadline := private.lock_native_media_resume_session(p_subject, p_expires, p_session);
  select * into membership from public.session_memberships
    where survey_id = p_survey and participant_id = actor for share nowait;
  if not found or membership.role <> 'contributor' or membership.status <> 'active'
    or membership.valid_from > clock_timestamp()
    or membership.valid_until <= clock_timestamp() then
    return empty_result;
  end if;

  for asked in
    select * from jsonb_to_recordset(p_rows) as r(id uuid, media uuid[]) order by id
  loop
    perform 1 from public.observations o
      where o.id = asked.id and o.survey_id = p_survey and o.archived_at is null
        and (not detail or (o.observer_id = p_subject and o.creator_participant_id = actor))
      for share nowait;
    if not found then continue; end if;
    begin
      perform private.test_delete_assert_unfenced(asked.id);
    exception when insufficient_privilege then
      continue;
    end;

    entries := '[]';
    targets := '[]';
    decisions := '[]';
    representative := null;
    first_video := null;
    for asset in
      select m.id, m.media_type, m.media_role, m.display_order, m.original_filename,
        a.source_kind = 'legacy_owner_mapping' as migrated
      from public.media_assets m
      join private.media_creator_attributions a on a.media_asset_id = m.id
      where m.observation_id = asked.id and m.archived_at is null and a.participant_id = actor
        and (asked.media is null or m.id = any(asked.media))
        and (not detail or (
          m.media_role = 'original' and m.upload_status = 'uploaded'
          and not exists (
            select 1 from private.test_delete_jobs j where j.media_id = m.id and j.target_kind = 't0_photo'
          )
          and not exists (
            select 1 from private.test_delete_tombstones t where t.id_kind = 'media' and t.target_id = m.id
          )
          and (
            (m.storage_bucket = 'v2-media' and a.source_kind = 'native_v2_reservation' and exists (
              select 1 from private.media_upload_receipts r
              where r.media_asset_id = m.id and r.reservation_id = a.source_reservation_id
                and r.verified_mime_type = m.mime_type and r.verified_size_bytes = m.file_size_bytes
                and r.verified_sha256 = m.checksum_sha256
            ))
            or (p_rows->0->'migrated_media' = 'true'::jsonb
              and m.storage_bucket = 'media' and a.source_kind = 'legacy_owner_mapping'
              and a.source_legacy_owner_id = m.owner_id
              and m.file_size_bytes > 0 and m.checksum_sha256 ~ '^[0-9a-f]{64}$'
              and exists (
                select 1 from private.legacy_survey_cutover_completions c
                join private.m6_selected_seal_receipts s
                  on s.survey_id = c.survey_id and s.readiness_id = c.readiness_id
                where c.survey_id = p_survey
                  and s.byte_evidence->'results' @> jsonb_build_array(jsonb_build_object(
                    'media_id', m.id, 'object_class', 'original', 'media_role', m.media_role,
                    'bucket', m.storage_bucket, 'key', m.storage_path, 'status', 'MATCH',
                    'retrieval_complete', true, 'observed_byte_size', m.file_size_bytes,
                    'observed_sha256', m.checksum_sha256
                  ))
              ))
          )
        ))
      order by array_position(asked.media, m.id), m.display_order, m.created_at, m.id
      for share of m, a nowait
    loop
      begin
        perform private.test_delete_assert_photo_unfenced(asset.id);
        if detail and asset.migrated then
          -- M6 registers the original and its exact key after byte verification.
          -- M4 locks both registrations and rechecks the current creator and parent.
          perform 1 from private.lock_media_delivery_state(
            p_subject, false, asset.id, 'original', null::smallint, p_expires
          ) s where s.observation_id = asked.id and s.survey_id = p_survey
            and s.participant_id = actor and s.storage_bucket = 'media';
          if not found then continue; end if;
        end if;
      exception when insufficient_privilege then
        continue;
      end;
      entries := entries || jsonb_build_array(jsonb_build_object(
        'media_asset_id', asset.id, 'observation_id', asked.id, 'media_type', asset.media_type,
        'media_role', asset.media_role, 'display_order', asset.display_order));
      if detail then
        targets := targets || jsonb_build_array(jsonb_build_object(
          'id', asset.id, 'kind', case when asset.media_type = 'image' then 'thumbnail' else 'poster' end,
          'filename', asset.original_filename, 'migrated', asset.migrated));
      elsif asset.media_type = 'image' then
        representative := coalesce(representative, asset.id);
      else
        first_video := coalesce(first_video, asset.id);
      end if;
    end loop;

    if not detail and coalesce(representative, first_video) is not null then
      targets := jsonb_build_array(jsonb_build_object('id', coalesce(representative, first_video),
        'kind', case when representative is null then 'poster' else 'thumbnail' end));
    end if;

    decision := 'none';
    for target in
      select * from jsonb_to_recordset(targets) as t(id uuid, kind text, filename text, migrated boolean)
    loop
      decision := 'none';
      if p_images then
        decision := 'delivery';
        candidate := p_candidates -> target.id::text;
        -- Without a local candidate and with a registered row, ordinary M4
        -- delivery will validate everything it needs. Missing rows are checked
        -- by the existing generation eligibility/receipt boundary.
        if target.migrated then
          -- Legacy derivatives come from the cutover registry. M4 authorizes
          -- each read. Never ask the native generator or use its cache proof.
          if target.kind = 'thumbnail' and not exists (
            select 1 from public.media_derivatives
            where media_asset_id = target.id and kind = 'thumbnail' and profile_version = 1
          ) and exists (
            select 1 from public.media_derivatives
            where media_asset_id = target.id and kind = 'preview' and profile_version = 1
          ) then
            decision := 'preview';
          end if;
        elsif candidate is not null or not exists (
          select 1 from public.media_derivatives
          where media_asset_id = target.id and kind::text = target.kind
            and profile_version = 1
        ) then
          begin
            source := private.native_v2_thumbnail_source(
              p_subject, p_expires, p_binding, p_session, target.id);
            if (source->>'ready')::boolean then
              if candidate is not null then
                select * into strict live from private.lock_media_delivery_state(
                  p_subject, false, target.id, target.kind, 1::smallint, p_expires);
                -- The trusted generator writes without upsert, verifies bytes,
                -- and checks this SHA on the Storage row when registering.
                -- Match that row against the exact locked M4 registration.
                perform 1 from storage.objects s join public.media_derivatives d
                  on d.media_asset_id = target.id and d.kind::text = target.kind
                    and d.profile_version = 1 and d.storage_path = s.name
                where live.survey_id = p_survey and live.observation_id = asked.id
                  and live.storage_bucket = 'v2-media' and s.bucket_id = live.storage_bucket
                  and s.name = live.storage_path and s.name = source->>'thumbnailPath'
                  and d.mime_type = 'image/webp' and candidate->>'mime' = d.mime_type
                  and s.metadata->>'mimetype' = d.mime_type
                  and s.metadata->>'size' = d.byte_size::text
                  and candidate->>'size' = d.byte_size::text
                  and candidate->>'observation' = asked.id::text
                  and candidate->>'kind' = target.kind and candidate->>'version' = '1'
                  and candidate->>'sha256' ~ '^[0-9a-f]{64}$'
                  and candidate->>'sha256' = s.user_metadata->>'sha256'
                for share of s nowait;
                if found then decision := 'match'; end if;
              end if;
            elsif not exists (
              select 1 from private.protected_media_objects
              where media_asset_id = target.id and object_class = 'derivative'
                and derivative_kind::text = target.kind and profile_version = 1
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
      if detail then
        decisions := decisions || jsonb_build_array(jsonb_build_object(
          'id', target.id, 'decision', decision, 'filename', target.filename)
          || case when target.migrated then '{"migrated":true}'::jsonb else '{}'::jsonb end);
      end if;
    end loop;
    if detail then
      rows := rows || jsonb_build_array(jsonb_build_object(
        'id', asked.id, 'entries', entries, 'derivatives', decisions));
      continue;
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
  if membership.valid_until <= checked_at then return empty_result; end if;
  perform set_config('synchronous_commit', 'on', true);
  return case when detail then jsonb_build_object('detail', rows) else rows end;
end;
$$;

commit;
