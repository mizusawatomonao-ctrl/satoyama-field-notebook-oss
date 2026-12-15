begin;

-- Owner-only read through the existing M4 login. The client sees no Storage
-- locator, private receipt, raw extraction row, or retirement authorization.
create function private.owner_original_custody_inventory(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid,
  p_survey uuid, p_after uuid
) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  actor uuid;
  deadline timestamptz;
  membership public.session_memberships%rowtype;
  row record;
  m public.media_assets%rowtype;
  a private.media_creator_attributions%rowtype;
  live record;
  lineage text;
  availability text;
  sha text;
  derivatives jsonb;
  extraction jsonb;
  holds text[];
  inventory jsonb := '[]';
  next_id uuid;
  scanned integer := 0;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'custody_unavailable' using errcode='42501';
  end if;
  perform 1 from public.surveys where id=p_survey and authz_version=2 for share;
  if not found then return null; end if;
  actor := private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  deadline := private.lock_native_media_resume_session(p_subject,p_expires,p_session);
  select * into membership from public.session_memberships
    where survey_id=p_survey and participant_id=actor for share nowait;
  if not found or membership.role<>'contributor' or membership.status<>'active'
    or membership.valid_from>clock_timestamp() or membership.valid_until<=clock_timestamp()
    then return null; end if;

  for row in
    select item.id,item.kind,o.id observation,o.current_vernacular_name label,
           o.observation_visibility visibility,o.observed_at
    from public.observations o
    cross join lateral (
      select ma.id,'asset'::text kind
        from public.media_assets ma join private.media_creator_attributions ca on ca.media_asset_id=ma.id
        where ma.observation_id=o.id and ma.owner_id=p_subject and ca.participant_id=actor
          and ma.media_role='original' and ma.archived_at is null
      union all
      select ps.media_id,'preview'
        from private.owner_preview_sources ps where ps.observation_id=o.id and ps.survey_id=p_survey
          and ps.subject=p_subject and ps.creator_id=actor and ps.full_binding=p_binding
          and ps.membership_generation=membership.generation
          and not exists(select 1 from public.media_assets ma where ma.id=ps.media_id)
      union all
      select r.id,'operation'
        from private.media_upload_reservations r where r.observation_id=o.id and r.survey_id=p_survey
          and r.auth_subject=p_subject and r.participant_id=actor
          and r.binding_id=(p_binding->>3)::uuid and r.binding_epoch=(p_binding->>4)::bigint
          and r.membership_generation=membership.generation and r.state in ('reserved','upload_observed','uncertain','expired')
          and not exists(select 1 from public.media_assets ma where ma.id=r.id)
    ) item
    where o.survey_id=p_survey and o.observer_id=p_subject and o.creator_participant_id=actor
      and o.archived_at is null and (p_after is null or item.id>p_after)
    order by item.id
    limit 41
    for share of o nowait
  loop
    scanned := scanned + 1;
    if scanned > 40 then exit; end if;
    next_id := row.id;
    begin
      perform private.test_delete_assert_unfenced(row.observation);
      if row.kind='asset' then perform private.test_delete_assert_photo_unfenced(row.id); end if;
    exception when insufficient_privilege then
      continue;
    end;
    if row.kind <> 'asset' then
      inventory := inventory || jsonb_build_array(jsonb_build_object(
        'id',row.id,'survey',p_survey,'observation',row.observation,'label',row.label,
        'observedAt',row.observed_at,'lineage',case row.kind when 'preview' then 'preview_only' else 'unresolved' end,
        'availability','not_received','name',null,'mime',null,'size',null,'sha256',null,
        'metadata',null,'derivatives','[]'::jsonb,'holds',jsonb_build_array('unavailable')
      ));
      continue;
    end if;

    select * into strict m from public.media_assets where id=row.id and observation_id=row.observation
      and owner_id=p_subject and media_role='original' and archived_at is null for share nowait;
    select * into strict a from private.media_creator_attributions where media_asset_id=m.id
      and participant_id=actor for share nowait;
    lineage := case
      when m.storage_bucket='media' and a.source_kind='legacy_owner_mapping' then 'legacy'
      when m.storage_bucket='v2-media' and a.source_kind='native_v2_reservation' then 'native'
      else 'unresolved' end;
    availability := 'unverified';
    sha := null;
    extraction := null;
    derivatives := '[]';
    holds := '{}';

    begin
      select * into strict live from private.lock_media_delivery_state(
        p_subject,false,m.id,'original',null::smallint,p_expires
      ) s where s.observation_id=row.observation and s.survey_id=p_survey and s.participant_id=actor;
      if m.upload_status='uploaded' and m.file_size_bytes>0
        and m.checksum_sha256 ~ '^[0-9a-f]{64}$' then
        if lineage='legacy' and a.source_legacy_owner_id=m.owner_id and exists (
          select 1 from private.legacy_survey_cutover_completions c
          join private.m6_selected_seal_receipts s on s.survey_id=c.survey_id and s.readiness_id=c.readiness_id
          where c.survey_id=p_survey and s.byte_evidence->'results' @> jsonb_build_array(jsonb_build_object(
            'media_id',m.id,'object_class','original','media_role','original','bucket',live.storage_bucket,
            'key',live.storage_path,'status','MATCH','retrieval_complete',true,
            'observed_byte_size',m.file_size_bytes,'observed_sha256',m.checksum_sha256))
        ) then sha := m.checksum_sha256;
        elsif lineage='native' and exists (
          select 1 from private.media_upload_receipts r join private.media_upload_reservations i on i.id=r.reservation_id
          where r.media_asset_id=m.id and r.reservation_id=a.source_reservation_id
            and i.participant_id=actor and i.auth_subject=p_subject and i.observation_id=row.observation
            and i.state='finalized' and i.operation_id=r.operation_id and m.client_sync_id=i.operation_id
            and (i.storage_bucket,i.storage_path)=(live.storage_bucket,live.storage_path)
            and (r.protected_object_id,r.protected_key_id)=(live.protected_object_id,live.protected_key_id)
            and (r.verified_mime_type,r.verified_size_bytes,r.verified_sha256)=(m.mime_type,m.file_size_bytes,m.checksum_sha256)
        ) then sha := m.checksum_sha256;
        end if;
      end if;

      if sha is not null then
        availability := case
          when live.storage_path !~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
            or live.storage_path ~ '(^|/)\.{1,2}(/|$)' then 'unverified'
          when not exists(select 1 from storage.objects where bucket_id=live.storage_bucket and name=live.storage_path)
            then 'absent'
          when exists(select 1 from storage.objects where bucket_id=live.storage_bucket and name=live.storage_path
            and metadata->>'size'=m.file_size_bytes::text and metadata->>'mimetype'=m.mime_type)
            then 'catalog_present'
          else 'unverified' end;

        select coalesce(jsonb_agg(d.kind::text order by d.kind::text),'[]') into derivatives
          from public.media_derivatives d
          join private.protected_media_objects po on po.media_asset_id=d.media_asset_id and po.object_class='derivative'
            and po.derivative_kind=d.kind and po.profile_version=d.profile_version
          join private.protected_media_object_keys k on k.protected_media_object_id=po.id
            and k.storage_bucket=live.storage_bucket and k.storage_path=d.storage_path
          where d.media_asset_id=m.id and d.profile_version=1
            and ((m.media_type='image' and d.kind in ('preview','thumbnail')) or (m.media_type='video' and d.kind='poster'));

        select jsonb_build_object(
          'source','stored','extractor',e.extractor,'version',e.extractor_version,'recordedAt',e.extracted_at,
          'datetime',e.datetime_original_raw,'offset',e.offset_time_original_raw,'subsec',e.subsec_time_original_raw,
          'latitude',e.gps_latitude,'longitude',e.gps_longitude,'altitude',e.gps_altitude_m,
          'make',e.make,'model',e.model,'lens',left(e.raw_tags->>'LensModel',100),
          'width',e.exif_width,'height',e.exif_height,'orientation',e.orientation
        ) into extraction from public.media_metadata_extractions e
        where e.media_asset_id=m.id and e.owner_id=p_subject and e.checksum_sha256=sha
        order by e.extracted_at desc,e.id desc limit 1;
      end if;
    exception when insufficient_privilege or no_data_found then
      availability := 'unverified';
      sha := null;
    end;

    if row.visibility is distinct from 'private'
      or exists(select 1 from public.media_assets ma where ma.source_media_asset_id=m.id)
      or exists(select 1 from public.media_derivatives d where d.storage_path=m.storage_path) then
      holds := array_append(holds,'reference');
    end if;
    if exists(select 1 from private.media_upload_reservations r where r.observation_id=row.observation
      and r.state in ('reserved','upload_observed','uncertain','expired')) then
      holds := array_append(holds,'operation');
    end if;
    if m.checksum_sha256 is null then holds := array_append(holds,'sha_missing');
    elsif sha is null then holds := array_append(holds,'provenance'); end if;
    if availability <> 'catalog_present' then holds := array_append(holds,'unavailable'); end if;

    inventory := inventory || jsonb_build_array(jsonb_build_object(
      'id',m.id,'survey',p_survey,'observation',row.observation,'label',row.label,'observedAt',row.observed_at,
      'lineage',lineage,'availability',availability,'name',m.original_filename,'mime',m.mime_type,
      'size',m.file_size_bytes,'sha256',sha,'metadata',extraction,'derivatives',derivatives,'holds',holds,
      'capturedAt',m.captured_at,'captureSource',m.captured_at_source,
      'width',m.width,'height',m.height,'durationMs',m.duration_ms
    ));
  end loop;

  if clock_timestamp()>=deadline or membership.valid_until<=clock_timestamp()
    or exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()) then
    return null;
  end if;
  perform set_config('synchronous_commit','on',true);
  return jsonb_build_object('rows',inventory,'next',case when scanned>40 then next_id else null end);
end;
$$;

alter function private.owner_original_custody_inventory(uuid,timestamptz,jsonb,uuid,uuid,uuid) owner to postgres;
revoke all on function private.owner_original_custody_inventory(uuid,timestamptz,jsonb,uuid,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function private.owner_original_custody_inventory(uuid,timestamptz,jsonb,uuid,uuid,uuid)
  to media_delivery_server;

commit;
