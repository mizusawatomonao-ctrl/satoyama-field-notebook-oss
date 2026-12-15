-- M-R0 v0.2 (Accepted 2026-10-29). Forward-only; no operational rows or roles.
begin;

create or replace function private.seal_selected_survey(p_intent jsonb,p_manifest jsonb,p_records jsonb,p_evidence jsonb,p_operation uuid)
returns uuid language plpgsql volatile security definer set search_path='' as $$
declare sid uuid:=(p_intent->'target'->>'survey_id')::uuid; approval_rev bigint:=(p_intent->'target'->>'approval_revision')::bigint;
  ready uuid; m record; creator uuid; object_id uuid; marker private.media_storage_seals%rowtype; at_time timestamptz:=clock_timestamp();
begin
  perform private.prepare_selected_survey_transition(p_intent,p_manifest,p_records,'seal',p_operation);
  -- Reject non-whitelisted derivatives outright, BEFORE matching evidence.
  -- No invalid derivative is filtered out of the required object set.
  if exists(select 1 from public.media_derivatives d
    where d.media_asset_id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets'))
      and (d.kind is null or d.kind not in('preview','thumbnail','poster')
        or d.profile_version is null or d.profile_version<=0)) then
    raise exception 'derivative_identity_rejected' using errcode='22023'; end if;
  if p_evidence->>'execution_mode' is distinct from 'storage'
    or jsonb_typeof(p_evidence->'results') is distinct from 'array' then
    raise exception 'verified_storage_bytes_required' using errcode='22023'; end if;
  -- The count includes EVERY derivative. Each expected object must match exactly
  -- one result, so omission, substitution, duplication and extra results fail.
  if jsonb_array_length(p_evidence->'results') <>
      jsonb_array_length(p_records->'media_assets') + jsonb_array_length(p_records->'media_derivatives')
    or exists (
      with expected as (
        select ma.id media_id,'original'::text object_class,ma.media_role::text media_role,
          null::text derivative_kind,null::integer profile_version,
          ma.storage_bucket bucket,ma.storage_path key,ma.file_size_bytes byte_size,ma.checksum_sha256 sha
        from public.media_assets ma
        where ma.id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets'))
        union all
        select ma.id,'derivative',ma.media_role::text,d.kind::text,d.profile_version,
          ma.storage_bucket,d.storage_path,d.byte_size,null::text
        from public.media_derivatives d join public.media_assets ma on ma.id=d.media_asset_id
        where ma.id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets'))
      )
      select 1 from expected x where (select count(*) from jsonb_array_elements(p_evidence->'results') e
        where e->>'media_id'=x.media_id::text and e->>'object_class'=x.object_class
          and e->>'media_role'=x.media_role
          and e->'derivative_kind'=coalesce(to_jsonb(x.derivative_kind),'null'::jsonb)
          and e->'profile_version'=coalesce(to_jsonb(x.profile_version),'null'::jsonb)
          and e->>'bucket'=x.bucket and e->>'key'=x.key
          and x.byte_size>=0 and e->'expected_byte_size'=to_jsonb(x.byte_size)
          and e->'observed_byte_size'=to_jsonb(x.byte_size)
          and e->'retrieval_complete'='true'::jsonb
          and e->>'observed_sha256' ~ '^[0-9a-f]{64}$'
          and (
            (e->>'status'='MATCH' and e->>'reason'='size_and_sha256_match'
              and e->>'expected_sha256'=e->>'observed_sha256'
              and (x.object_class='derivative' or e->>'observed_sha256'=x.sha))
            or (x.object_class='derivative' and e->>'status'='UNVERIFIED'
              and e->>'reason'='expected_sha256_missing' and e->'expected_sha256'='null'::jsonb)
          )
      )<>1
    ) then raise exception 'verified_storage_bytes_required' using errcode='22023'; end if;
  if exists(select 1 from private.m6_selected_seal_receipts where survey_id=sid and approval_revision=approval_rev) then
    raise exception 'seal_already_exists' using errcode='23505'; end if;
  -- Preserve identities; attribution and registry facts are additions, never copies.
  for m in select ma.* from public.media_assets ma where ma.id in
    (select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets')) loop
    select id into strict creator from public.participants where legacy_profile_id=m.owner_id;
    if not exists(select 1 from private.media_creator_attributions where media_asset_id=m.id) then
      insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_legacy_owner_id)
        values(m.id,creator,'legacy_owner_mapping',m.owner_id);
    elsif not exists(select 1 from private.media_creator_attributions where media_asset_id=m.id and participant_id=creator
      and source_legacy_owner_id=m.owner_id) then raise exception 'creator_attribution_mismatch'; end if;
    select id into object_id from private.protected_media_objects where media_asset_id=m.id and object_class='original';
    if object_id is null then insert into private.protected_media_objects(media_asset_id,object_class) values(m.id,'original') returning id into object_id; end if;
    if not exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and storage_bucket=m.storage_bucket and storage_path=m.storage_path) then
      insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        values(object_id,m.storage_bucket,m.storage_path);
    end if;
  end loop;
  -- M1 owns logical identity/FK and exact-key validation. Preserve derivatives
  -- in this same transaction, before any readiness/seal becomes visible.
  for m in select d.*,ma.storage_bucket from public.media_derivatives d
    join public.media_assets ma on ma.id=d.media_asset_id
    where ma.id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets')) loop
    select id into object_id from private.protected_media_objects where media_asset_id=m.media_asset_id
      and object_class='derivative' and derivative_kind=m.kind and profile_version=m.profile_version;
    if object_id is null then
      insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
        values(m.media_asset_id,'derivative',m.kind,m.profile_version) returning id into object_id;
    end if;
    if exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and (storage_bucket,storage_path) is distinct from (m.storage_bucket,m.storage_path)) then
      raise exception 'derivative_protection_key_mismatch' using errcode='23514';
    end if;
    if not exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and storage_bucket=m.storage_bucket and storage_path=m.storage_path) then
      insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        values(object_id,m.storage_bucket,m.storage_path);
    end if;
  end loop;
  insert into private.cutover_readiness_artifacts(survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
    values(sid,(p_intent->'target'->>'intended_program_id')::uuid,(p_intent->'target'->>'intended_manifest_revision')::bigint,
      (p_manifest->>'manifest_format_version')::int,p_manifest->>'manifest_digest_sha256',clock_timestamp())
    on conflict(survey_id,revision) do nothing;
  select id into strict ready from private.cutover_readiness_artifacts where survey_id=sid
    and revision=(p_intent->'target'->>'intended_manifest_revision')::bigint
    and manifest_digest_sha256=p_manifest->>'manifest_digest_sha256';
  if not exists(select 1 from private.media_storage_seals where survey_id=sid) then
    marker:=row(sid,p_operation,(p_intent->'actor'->>'participant_id')::uuid,at_time,
      (select approval_audit_reference from private.media_cutover_target_registrations where survey_id=sid and revision=approval_rev))::private.media_storage_seals;
    insert into private.m6_transition_gate(backend,transaction_id,survey_id,stage,marker)
      values(pg_backend_pid(),pg_current_xact_id(),sid,'seal',to_jsonb(marker));
    insert into private.media_storage_seals select (marker).*;
    delete from private.m6_transition_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id() and consumed;
  end if;
  insert into private.m6_selected_seal_receipts values(sid,approval_rev,ready,p_operation,private.m6_live_science(sid),p_evidence,clock_timestamp());
  return ready;
end $$;


-- Preserve the existing private writer ACL; no general-role expansion.
revoke all on function private.seal_selected_survey(jsonb,jsonb,jsonb,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function private.seal_selected_survey(jsonb,jsonb,jsonb,jsonb,uuid) to m6_approval_writer;
commit;
