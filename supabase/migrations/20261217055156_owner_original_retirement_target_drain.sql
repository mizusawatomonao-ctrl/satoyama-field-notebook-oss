begin;

-- Replace only the existing C entry point. CREATE OR REPLACE preserves its
-- owner and EXECUTE ACL. The isolated caller and empty search path stay in force.
-- A drain receipt attests to reviewed evidence for this identity and attempt,
-- including actual issued capabilities and known outstanding Storage work.
-- Expiration alone cannot resolve a known contradictory or unfinished operation.
create or replace function private.retire_original(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_action text,
  p_survey uuid,p_media uuid,p_id uuid,p_input jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  owner_window private.original_retirement_control%rowtype;
  op private.original_retirements%rowtype;
  drain private.original_retirement_drain_receipts%rowtype;
  m public.media_assets%rowtype;
  original record;
  display record;
  derived record;
  catalogue jsonb;
  current_display jsonb;
  displays jsonb := '[]';
  b jsonb;
  snapshot jsonb;
  fingerprint text;
  proof jsonb := p_input->'proof';
  response jsonb;
  prior_claim private.original_retirement_events%rowtype;
  committed_display_hashes jsonb;
  claim_sha256 text;
  now_at timestamptz;
  authorization_until timestamptz;
  delete_until timestamptz;
  actor uuid;
  delivery_until timestamptz;
  detail text;
  reason text;
  durable_state text;
  proof_valid boolean;
begin
  perform private.test_delete_assert_caller();
  if p_action is null or p_action not in ('plan','start','read','claim','recover','finish','uncertain','reappeared') then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  select * into owner_window from private.original_retirement_control where singleton for share;
  if p_subject is distinct from owner_window.subject or p_subject is null then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  -- Use the same authoritative current session, device, binding, membership,
  -- attribution and v2 checks used by B/M4. Lock the exact target for admission.
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='start' then
    perform 1 from public.observations o join public.media_assets a on a.observation_id=o.id
      where a.id=p_media and o.survey_id=p_survey for update of o nowait;
    perform 1 from public.media_assets a where a.id=p_media for update nowait;
  end if;
  select * into strict original from private.lock_media_delivery_provenance(
    p_subject,false,p_media,'original',null::smallint,p_expires)
  where survey_id=p_survey and participant_id=actor and binding_id=(p_binding->>3)::uuid
    and binding_epoch=(p_binding->>4)::bigint;

  select * into op from private.original_retirements where media_id=p_media for update nowait;
  if op.id is not null and (op.id is distinct from p_id or op.subject<>p_subject
    or op.participant_id<>actor or op.binding is distinct from p_binding
    or op.membership_generation<>original.membership_generation) then
    return jsonb_build_object('reason','existing_operation_or_binding_changed',
      'detail',case when op.id is distinct from p_id then 'existing_retirement_operation'
        else 'authorization_not_current' end);
  end if;
  if op.id is null and p_action not in ('plan','start') then
    return jsonb_build_object('reason','no_operation');
  end if;
  select * into prior_claim from private.original_retirement_events
    where operation_id=op.id and event='delete_started' order by attempt desc limit 1;
  committed_display_hashes:=prior_claim.evidence->'displays';
  if p_action in ('plan','start') and op.id is not null then
    return jsonb_build_object('reason','existing_operation','state',op.state);
  end if;
  if p_action='read' and p_input ? 'approval'
    and op.approval_sha256 is distinct from p_input->>'approval' then
    return jsonb_build_object('reason','plan_changed','state',op.state);
  end if;
  if p_action='start' and (owner_window.admit_until is null or clock_timestamp()>=owner_window.admit_until) then
    return jsonb_build_object('reason','admission_closed');
  end if;
  if p_action in ('claim','recover') and
    (owner_window.delete_until is null or clock_timestamp()>=owner_window.delete_until) then
    return jsonb_build_object('reason','delete_window_closed','state',op.state);
  end if;

  select * into strict m from public.media_assets where id=p_media;
  b:=private.owner_original_custody_inventory_rows(p_subject,p_expires,p_binding,p_session,p_survey,null,p_media)
    ->'rows'->0;
  if b is null or b->>'sha256' is null or b->>'lineage' not in ('native','legacy')
    or m.owner_id<>p_subject or m.media_role<>'original'
    or m.storage_bucket<>original.storage_bucket or m.storage_path<>original.storage_path then
    return jsonb_build_object('reason','provenance','state',op.state,'row',b);
  end if;
  if b->'holds' ? 'reference' then
    return jsonb_build_object('reason','protected_or_referenced',
      'detail','scientific_protection_or_independent_reference','state',op.state,'row',b);
  end if;
  if (b->>'lineage'='native' and exists(select 1 from private.media_storage_seals where survey_id=p_survey))
    or exists(select 1 from public.observation_survey_change_events h
      join private.media_storage_seals s on s.survey_id in (h.old_survey_id,h.new_survey_id)
      where h.observation_id=m.observation_id and s.survey_id<>p_survey)
    or exists(select 1 from private.test_delete_jobs where observation_id=m.observation_id
      and (state<>'done' or media_id=m.id or target_kind<>'t0_photo'))
    or exists(select 1 from private.media_original_release_events where media_asset_id=p_media
      and (observation_id<>m.observation_id or survey_id<>p_survey or creator_participant_id<>actor)) then
    return jsonb_build_object('reason','protected_or_referenced',
      'detail','history_or_protection_constraint','state',op.state,'row',b);
  end if;
  if exists(select 1 from private.media_upload_reservations r
      where (r.storage_bucket,r.storage_path)=(m.storage_bucket,m.storage_path)
        and (b->>'lineage'<>'native' or r.survey_id<>p_survey
          or r.state<>'finalized' or r.expires_at>clock_timestamp()))
    or exists(select 1 from private.media_upload_resume_permits permit
      join private.media_upload_reservations r on r.id=permit.reservation_id
      where (r.storage_bucket,r.storage_path)=(m.storage_bucket,m.storage_path) and permit.expires_at>clock_timestamp())
    then return jsonb_build_object('reason','upload_operation','state',op.state,'row',b);
  end if;
  if m.storage_path !~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
    or m.storage_path ~ '(^|/)\.{1,2}(/|$)'
    or split_part(m.storage_path,'/',1)<>p_subject::text
    or (b->>'lineage'='native' and not exists (
      select 1 from private.media_creator_attributions a join private.media_upload_reservations r on r.id=a.source_reservation_id
      where a.media_asset_id=m.id and m.storage_path=p_subject::text||'/native-v2/'||r.id::text))
    or exists(select 1 from private.protected_media_object_keys where
      protected_media_object_id=original.protected_object_id and id<>original.protected_key_id)
    or exists(select 1 from public.media_assets a where a.storage_path=m.storage_path and a.id<>m.id)
    then return jsonb_build_object('reason','alias_or_shared_key','state',op.state,'row',b);
  end if;

  for derived in select d.* from public.media_derivatives d where d.media_asset_id=m.id
    and d.profile_version=1 and (m.media_type='image' and d.kind in ('preview','thumbnail')
      or m.media_type='video' and d.kind='poster') order by d.kind
  loop
    begin
      select * into strict display from private.lock_media_delivery_state(
        p_subject,false,m.id,derived.kind::text,1::smallint,p_expires)
      where observation_id=m.observation_id and survey_id=p_survey and participant_id=actor;
    exception when no_data_found then
      return jsonb_build_object('reason','display_unverified','state',op.state,'row',b);
    end;
    current_display:=private.original_retirement_catalog_identity(display.storage_bucket,display.storage_path);
    if (display.storage_bucket,display.storage_path)=(m.storage_bucket,m.storage_path)
      or current_display is null or current_display->>'mime'<>'image/webp'
      or current_display->>'size' is distinct from derived.byte_size::text
      or derived.mime_type<>'image/webp' or derived.byte_size not between 1 and 2097152
      or derived.width<1 or derived.height<1 then
      return jsonb_build_object('reason','display_unverified','state',op.state,'row',b);
    end if;
    displays:=displays||jsonb_build_array(jsonb_build_object(
      'bucket',display.storage_bucket,'path',display.storage_path,'kind',derived.kind,
      'size',derived.byte_size,'width',derived.width,'height',derived.height,
      'identity',current_display,'key',display.protected_key_id));
  end loop;
  if jsonb_array_length(displays)=0 or (m.media_type='image' and b->>'lineage'='native'
    and not displays @> '[{"kind":"thumbnail"}]'::jsonb) then
    return jsonb_build_object('reason','display_missing','state',op.state,'row',b);
  end if;

  if m.media_type='video' and (coalesce(m.width,0)<=0 or coalesce(m.height,0)<=0
      or m.duration_ms is null or m.duration_ms<0) then
    return jsonb_build_object('reason','metadata_missing','state',op.state,'row',b);
  end if;

  snapshot:=jsonb_build_object(
    'media',m.id,'observation',m.observation_id,'survey',p_survey,'lineage',b->>'lineage',
    'sha256',m.checksum_sha256,'size',m.file_size_bytes,'mime',m.mime_type,
    'type',m.media_type,'bucket',m.storage_bucket,'path',m.storage_path,'key',original.protected_key_id,
    'displays',displays,'metadata',b->'metadata','filename',m.original_filename,
    'capturedAt',m.captured_at,'captureSource',m.captured_at_source,'width',m.width,'height',m.height,
    'durationMs',m.duration_ms);
  catalogue:=private.original_retirement_catalog_identity(m.storage_bucket,m.storage_path);
  fingerprint:=encode(extensions.digest(convert_to(
    jsonb_build_array(snapshot,coalesce(op.storage_identity,catalogue))::text,'UTF8'),'sha256'),'hex');
  if op.id is not null and snapshot is distinct from op.manifest then
    return jsonb_build_object('reason','manifest_changed','state',op.state,'row',b);
  end if;
  if op.id is not null and (p_action='reappeared' and catalogue is not null
    or op.state='server_original_retired' and catalogue is not null) then
    p_action:='reappeared';
  end if;

  -- Recheck time after locks. The proof about the physical Storage backend
  -- is valid only for the lifetime and catalogue identity that were reviewed.
  now_at:=clock_timestamp();
  select least(private.lock_native_media_resume_session(p_subject,p_expires,p_session),valid_until)
    into strict authorization_until from public.session_memberships
    where survey_id=p_survey and participant_id=actor;
  if now_at>=authorization_until or exists(select 1 from auth.users
    where id=p_subject and banned_until>now_at) then
    raise exception 'original_retirement_unavailable' using errcode='42501';
  end if;
  if p_action in ('start','claim','recover') then
    proof_valid:=proof->>'sha256'=m.checksum_sha256
      and proof->>'size'=m.file_size_bytes::text
      and jsonb_typeof(proof->'displays')='object'
      and not exists(select 1 from jsonb_array_elements(displays) item
        where coalesce(proof->'displays'->>(item->>'kind'),'') !~ '^[0-9a-f]{64}$')
      and (proof->>'checkedAt')::timestamptz between now_at-interval '2 minutes' and now_at
      and (m.media_type<>'image' or (
        proof->>'metadataState' in ('stored','extracted','no_exif')
        and proof->'metadata'->>'extractor'='client/exifreader'
        and proof->'metadata'->>'version' ~ '^\d+\.\d+\.\d+'
        and jsonb_typeof(proof->'metadata'->'width')='number'
        and jsonb_typeof(proof->'metadata'->'height')='number'
        and proof->'metadata'->>'source' in ('stored','external_readback')
        and pg_column_size(proof->'metadata')<=4096));
  end if;
  if p_input->>'claim' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
    claim_sha256:=encode(extensions.digest(convert_to(p_input->>'claim','UTF8'),'sha256'),'hex');
  end if;
  if p_action in ('read','claim','recover') then
    select * into drain from private.original_retirement_drain_receipts
      where operation_id=op.id for share;
    -- M4 bounds preparation and streaming separately. The original fence prevents
    -- later preparations/releases for this Media. A release event is authorization
    -- evidence, not a completion signal. Keep the existing M4 lifetime for both.
    select greatest(
      (select max(created_at)+interval '300 seconds' from private.media_delivery_preparations
        where media_asset_id=m.id and requested_class='original'),
      (select max(authorized_at)+interval '300 seconds' from private.media_original_release_events
        where media_asset_id=m.id)
    ) into delivery_until;
  end if;
  perform set_config('synchronous_commit','on',true);
  if p_action in ('plan','start') then
    if catalogue is null or catalogue->>'version' is null or catalogue->>'size' is distinct from m.file_size_bytes::text
      or catalogue->>'mime' is distinct from m.mime_type then
      reason:='original_catalogue_unverified';
    elsif p_action='start' then
      if owner_window.admit_until<=now_at then
        reason:='admission_closed';
      elsif p_input->>'fingerprint' is distinct from fingerprint
        or coalesce(p_input->>'approval','') !~ '^[a-f0-9]{64}$' then
        reason:='plan_changed';
      elsif proof_valid is distinct from true then
        reason:='readback_unverified';
      else
        insert into private.original_retirements(id,media_id,observation_id,survey_id,subject,participant_id,
          binding,membership_generation,approval_sha256,manifest,bucket,path,storage_identity)
        values(p_id,m.id,m.observation_id,p_survey,p_subject,actor,p_binding,original.membership_generation,
          p_input->>'approval',snapshot,m.storage_bucket,m.storage_path,catalogue) returning * into op;
      end if;
    end if;
  elsif p_action in ('claim','recover') then
    if owner_window.delete_until<=now_at then
      reason:='delete_window_closed';
    elsif op.approval_sha256 is distinct from p_input->>'approval'
      or p_input->>'fingerprint' is distinct from fingerprint then
      reason:='plan_changed';
    elsif exists(select 1 from private.original_retirement_events where operation_id=op.id
      and event in ('confirmed_absent','reappeared'))
      or (p_action='claim' and prior_claim.attempt is not null) then
      reason:='reconcile_only';
    elsif p_action='recover' and (
      prior_claim.attempt is null or p_input->>'priorAttempt' is distinct from prior_claim.attempt::text) then
      reason:='prior_claim_changed';
    elsif p_action='recover' and (prior_claim.evidence->>'until')::timestamptz>now_at then
      reason:='prior_claim_active';
    elsif delivery_until>now_at then
      reason:='drain_unverified';
      detail:='original_delivery_active';
    elsif drain.operation_id is null then
      reason:='drain_unverified';
      detail:='drain_missing';
    elsif drain.valid_until<=now_at then
      reason:='drain_unverified';
      detail:='drain_expired';
    elsif drain.storage_identity is distinct from op.storage_identity then
      reason:='drain_unverified';
      detail:='drain_identity_mismatch';
    elsif drain.verified_at<op.started_at or drain.verified_at>now_at
      or drain.verified_at<delivery_until then
      reason:='drain_unverified';
      detail:='drain_time_unverified';
    elsif drain.after_attempt<>coalesce(prior_claim.attempt,0) or
      (p_action='recover' and drain.verified_at<(prior_claim.evidence->>'until')::timestamptz) then
      reason:='prior_delete_unverified';
    elsif p_input ? 'drain' and (
      (p_input->'drain'->>'verifiedAt')::timestamptz is distinct from drain.verified_at
      or (p_input->'drain'->>'validUntil')::timestamptz is distinct from drain.valid_until
      or p_input->'drain'->>'afterAttempt' is distinct from drain.after_attempt::text
      or p_input->'drain'->>'evidenceReference' is distinct from drain.evidence_reference) then
      reason:='drain_unverified';
      detail:='drain_review_changed';
    elsif catalogue is distinct from op.storage_identity then
      reason:='original_changed';
    elsif proof_valid is distinct from true or
      (p_action='recover' and proof->'displays' is distinct from committed_display_hashes) then
      reason:='readback_unverified';
    elsif claim_sha256 is null or exists(select 1 from private.original_retirement_events e
      where e.operation_id=op.id and e.event='delete_started'
        and e.evidence->>'claimSha256'=claim_sha256) then
      reason:='claim_unavailable';
    else
      delete_until:=least(owner_window.delete_until,drain.valid_until,authorization_until,now_at+interval '15 seconds');
      if delete_until<=clock_timestamp()+interval '1 second' then
        reason:='claim_window_too_short';
      else
        insert into private.original_retirement_events(operation_id,event,attempt,evidence)
          values(op.id,'delete_started',coalesce(prior_claim.attempt,0)+1,(proof-'metadata')||jsonb_build_object(
            'claimSha256',claim_sha256,'until',delete_until,'session',p_session,'expires',p_expires,
            'drain',drain.evidence_reference,'drainVerifiedAt',drain.verified_at,
            'drainValidUntil',drain.valid_until,'afterAttempt',drain.after_attempt));
        -- G0 freezes the legacy insert path for v2. Keep the strictly
        -- re-extracted SHA-bound facts as C provenance, with the same B reader.
        update private.original_retirements set state='retirement_pending',
          saved_metadata=coalesce(saved_metadata,case when m.media_type='image' and
            proof->'metadata'->>'source'='external_readback' then proof->'metadata' end) where id=op.id;
        response:=jsonb_build_object('claimed',true,'validUntil',delete_until);
      end if;
    end if;
  elsif p_action='finish' then
    if catalogue is not null or p_input->>'absence' is distinct from 'authorized_storage_get'
      or committed_display_hashes is null or p_input->'displays' is distinct from committed_display_hashes
      or exists(select 1 from private.original_retirement_events where operation_id=op.id and event='reappeared') then
      reason:='absence_unverified';
    else
      insert into private.original_retirement_events(operation_id,event,evidence)
        values(op.id,'confirmed_absent',jsonb_build_object('evidence','authorized_storage_get_and_catalogue_absent'))
        on conflict do nothing;
      update private.original_retirements set state='server_original_retired' where id=op.id returning * into op;
    end if;
  elsif p_action='uncertain' and op.state<>'server_original_retired'
    and claim_sha256=prior_claim.evidence->>'claimSha256' then
    insert into private.original_retirement_events(operation_id,event,attempt,evidence)
      values(op.id,'uncertain',prior_claim.attempt,'{}') on conflict do nothing;
    update private.original_retirements set state='retirement_uncertain' where id=op.id returning * into op;
  elsif p_action='reappeared' then
    insert into private.original_retirement_events(operation_id,event,evidence)
      values(op.id,'reappeared','{}') on conflict do nothing;
    update private.original_retirements set state='retirement_uncertain' where id=op.id returning * into op;
  end if;

  durable_state:=coalesce(op.state::text,'original_available');
  return jsonb_build_object('state',durable_state,'row',b,'reason',reason,'detail',detail,'fingerprint',fingerprint,
    'manifest',snapshot,'cataloguePresent',catalogue is not null,
    'deleteStarted',committed_display_hashes is not null or coalesce((response->>'claimed')::boolean,false),
    'priorAttempt',prior_claim.attempt,
    'displayHashes',committed_display_hashes)
    ||case when op.id is not null then jsonb_build_object('operation',jsonb_build_object(
      'id',op.id,'storageIdentity',op.storage_identity,'startedAt',op.started_at,
      'catalogueMatches',catalogue is not distinct from op.storage_identity,
      'deliveryUntil',delivery_until,'priorClaimUntil',prior_claim.evidence->>'until',
      'deleteUntil',case when owner_window.delete_until is not null
        then least(owner_window.delete_until,authorization_until) end,
      'drain',case when drain.operation_id is not null then jsonb_build_object(
        'storageIdentity',drain.storage_identity,'afterAttempt',drain.after_attempt,
        'verifiedAt',drain.verified_at,'validUntil',drain.valid_until,
        'evidenceReference',drain.evidence_reference) end)) else '{}'::jsonb end
    ||coalesce(response,'{}');
exception when no_data_found or too_many_rows or lock_not_available then
  return jsonb_build_object('reason','authorization_or_target_unavailable');
end $$;

commit;
