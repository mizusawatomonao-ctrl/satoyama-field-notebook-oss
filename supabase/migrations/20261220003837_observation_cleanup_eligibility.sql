-- Keep the existing caller, ACL and mutation paths. Change list eligibility only.
begin;

create or replace function private.test_delete_bundle_ui_fixed(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; j private.test_delete_jobs%rowtype;
  manifest jsonb; target jsonb; parent_id uuid; eligible boolean; items jsonb:='[]'; jobs jsonb:='[]';
  selected_scope private.test_delete_scopes%rowtype; allow_owner boolean;
  disposal_generation bigint;
  eligible_reason text; marked boolean; cursor_active boolean; extended boolean;
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb; next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  allow_owner:=coalesce((p_preview->>'allowOwner')::boolean,false);
  extended:=coalesce(p_preview->'protocolVersion'='2'::jsonb,false);
  if p_action='list' then
    perform private.test_delete_assert_account_available(p_subject);
    stream:=coalesce(p_preview->>'stream','both');
    cursor_at:=(p_preview->'cursor'->>'at')::timestamptz;
    cursor_id:=(p_preview->'cursor'->>'id')::uuid;
    if stream not in ('both','observations','jobs') or (cursor_at is null)<>(cursor_id is null) then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if stream in ('both','observations') then
      for o in select x.* from public.observations x join public.surveys v on v.id=x.survey_id
        where x.creator_participant_id=participant and x.observer_id=p_subject
          and x.observation_visibility='private'
          and (
            exists(select 1 from private.test_delete_candidates c
              where c.auth_subject=p_subject and c.participant_id=participant and c.observation_id=x.id
                and x.owner_id=p_subject and v.authz_version=2)
            or exists(select 1 from private.test_delete_scopes s
              where s.scope_mode='legacy_survey' and s.stage='T0' and s.survey_id=x.survey_id
                and x.created_at>=s.created_from and x.created_at<s.created_until
                and private.test_delete_ui_scope(p_subject,participant,s.id,x.survey_id))
          )
          and case when p_preview->'displayVersion'='1'::jsonb
            and exists(select 1 from private.owner_preview_sources where observation_id=x.id)
            then private.owner_preview_disposal_candidate_visible(x.id,p_subject,participant)
            else true end
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        eligible_reason:=null;
        marked:=exists(select 1 from private.test_delete_candidates
          where auth_subject=p_subject and participant_id=participant and observation_id=o.id);
        begin
          -- Prove the complete empty closure independently of Media admission.
          -- A refused or inconclusive Media target cannot prove absence.
          manifest:=null;
          if p_preview->'migratedProtocol'='1'::jsonb and marked
            and p_preview->'disposalConfig'->'types' ? 'migrated_empty_observation'
            and exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id) then
            begin
              disposal_generation:=private.disposal_assert_admission('migrated_empty_observation',
                p_preview->'disposalConfig',allow_owner);
              manifest:=private.migrated_disposal_target(p_subject,participant,o.id,o.id,disposal_generation);
            exception when no_data_found or insufficient_privilege or lock_not_available then
              manifest:=null;
            end;
          end if;
          if p_preview->'displayVersion'='1'::jsonb
            and exists(select 1 from private.owner_preview_sources where observation_id=o.id) then
            if not marked then raise exception 'disposal_unavailable' using errcode='42501'; end if;
            perform private.owner_preview_disposal_target(p_subject,participant,p_binding,o.id,null,o.id,
              p_preview->'disposalConfig',allow_owner);
          elsif manifest is not null then
            -- The exact resolver also used by preview and confirmation succeeded.
            null;
          elsif p_preview->'displayVersion'='1'::jsonb and p_preview->'allowOwner'='true'::jsonb
            and p_preview->'disposalConfig'->'types' ?| array['migrated_media','mixed_observation','retired_preview']
            and marked
            and (exists(select 1 from private.original_retirements where observation_id=o.id)
              or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)) then
            manifest:=private.media_disposal_target(p_subject,participant,o.id,null,o.id,p_preview->'disposalConfig',true);
          elsif p_preview->'migratedProtocol'='1'::jsonb
            and exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id) then
            raise exception 'disposal_unavailable' using errcode='42501';
          elsif extended and p_preview->'allowExtended'='true'::jsonb
            and private.test_delete_closed_empty_candidate(o.id) then
            manifest:=private.test_delete_closed_observation_target(p_subject,participant,o.id,o.id,allow_owner and marked);
          else
            manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,o.id,
              case when allow_owner and marked then o.id end);
          end if;
          eligible:=true;
        exception when no_data_found or insufficient_privilege or lock_not_available then
          eligible_reason:=case
            when exists(select 1 from private.test_delete_jobs where observation_id=o.id
              and target_kind in ('t0_observation','observation_no_media')) then 'existing_request'
            when exists(select 1 from private.owner_preview_sources where observation_id=o.id) then 'preview_only'
            when exists(select 1 from private.original_retirements where observation_id=o.id) then 'original_retirement'
            when exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
              or exists(select 1 from private.media_storage_seals where survey_id=o.survey_id) then 'migration_protected'
            else 'eligibility_unconfirmed' end;
        end;
        items:=items||jsonb_build_array(jsonb_build_object('observationId',o.id,'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),
          'observedAt',o.observed_at,'eligible',eligible,'marked',marked)
          ||case when eligible_reason is null then '{}'::jsonb else jsonb_build_object('holdReason',eligible_reason) end);
        last_item:=jsonb_build_object('at',o.created_at,'id',o.id);
      end loop;
    end if;
    if stream in ('both','jobs') then
      -- Recovery uses current permanent identity, even from another device or
      -- after scope shutdown. No Observation body is retained in this index.
      cursor_active:=(p_preview->'cursor'->>'active')::boolean;
      for j in select * from private.test_delete_jobs x where (target_kind in ('t0_observation','observation_no_media')
        or ((extended and target_kind='t0_observation_v2'
          or (p_preview->'migratedProtocol'='1'::jsonb and target_kind='migrated_empty_observation')
          or (p_preview->'displayVersion'='1'::jsonb and private.media_disposal_is_parent(target_kind))) and exists (
          select 1 from public.surveys s join public.session_memberships m on m.survey_id=s.id
          where s.id=(x.identity_manifest->>'survey_id')::uuid and s.authz_version=2
            and s.archived_at is null and s.owner_id=p_subject and s.observer_id=p_subject
            and s.creator_participant_id=participant and m.participant_id=participant
            and m.role='contributor' and m.status='active' and m.valid_from<=clock_timestamp()
            and (m.valid_until is null or m.valid_until>clock_timestamp())
            and not exists(select 1 from auth.users where id=p_subject and banned_until>clock_timestamp()))))
        and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text
        and (target_kind<>'owner_preview_only' or (identity_manifest->'binding'=p_binding
          and exists(select 1 from private.test_delete_owner_accounts a where a.auth_subject=p_subject
            and a.participant_id=participant and a.enabled and a.mode='owner_observation'
            and a.revision::text=x.identity_manifest->>'account_revision')))
        and (target_kind in ('t0_observation','t0_observation_v2','migrated_empty_observation')
          or (p_preview->'displayVersion'='1'::jsonb and private.media_disposal_is_parent(target_kind)) or (identity_manifest->'request_binding'=p_binding
          and identity_manifest->>'request_auth_session'=p_session::text
          and private.test_delete_ui_scope(p_subject,participant,scope_id,(identity_manifest->>'survey_id')::uuid)))
        and (cursor_at is null or ((state='active'),created_at,request_id)<(coalesce(cursor_active,true),cursor_at,cursor_id))
        order by (state='active') desc,created_at desc,request_id desc limit 21 loop
        if jsonb_array_length(jobs)=20 then next_job:=last_job; exit; end if;
        jobs:=jobs||jsonb_build_array(jsonb_build_object('observationId',j.observation_id,'requestId',j.request_id,
          'status',case when j.state='active' and not exists(select 1 from private.test_delete_jobs child
            where child.parent_job_id=j.id and child.cleanup_evidence->-1->>'result'='needs_check')
          then 'processing' else 'needs_check' end)
          ||case when p_preview->'displayVersion'='1'::jsonb and private.media_disposal_is_parent(j.target_kind) then
            jsonb_strip_nulls(jsonb_build_object('mediaId',j.media_id,'lastConfirmedAt',
              case when j.state='done' then j.cleanup_evidence->-1->>'at' end)) else '{}'::jsonb end);
        last_job:=jsonb_build_object('at',j.created_at,'id',j.request_id,'active',j.state='active');
      end loop;
    end if;
    return jsonb_build_object('items',items,'jobs',jobs,'nextCursor',next_item,'nextJobsCursor',next_job);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if not found and p_action='inspect' then
    -- A different device has no receipt. Recover the existing parent, never
    -- replace it. An already used request ID above may not be repurposed.
    select * into j from private.test_delete_jobs where observation_id=p_observation and target_kind='t0_observation'
      and auth_subject=p_subject and identity_manifest->>'creator_participant_id'=participant::text;
  end if;
  if j.id is not null and j.target_kind='observation_no_media' then
    -- Keep legacy observation history available after enabling the new screen, with exactly
    -- its original identity/scope reader and no new legacy mutation capability.
    if p_action<>'inspect' or j.auth_subject<>p_subject or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return private.test_delete_ui(p_subject,p_expires,p_binding,p_session,'inspect',p_observation,p_request);
  end if;
  if j.id is not null then
    if j.target_kind<>'t0_observation' or j.auth_subject<>p_subject or j.observation_id<>p_observation
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if p_action not in ('inspect','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('job_id',j.id,'requestId',j.request_id,'state',j.state);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action not in ('preview','request') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if p_request is null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  manifest:=private.test_delete_bundle_target(p_subject,p_expires,p_binding,p_session,p_observation,
    case when allow_owner then p_request end);
  if p_action='request' then
    if manifest->'scope'->>'scope_mode'='owner_observation' then
      if p_preview->'manifest' is distinct from manifest or p_preview->'confirmed' is distinct from 'true'::jsonb
        or p_preview->'confirmationVersion' is distinct from '1'::jsonb
        or coalesce((p_preview->>'expiresMs')::bigint,0) <= extract(epoch from clock_timestamp())*1000 then
        raise exception 'test_delete_unavailable' using errcode='42501';
      end if;
      selected_scope:=jsonb_populate_record(null::private.test_delete_scopes,manifest->'scope');
      selected_scope.reviewed_at:=clock_timestamp();
      selected_scope.review_sha256:=encode(extensions.digest(convert_to(jsonb_build_object(
        'requestId',p_request,'subject',p_subject,'binding',p_binding,'session',p_session,
        'observationId',p_observation,'surveyId',selected_scope.survey_id,'version',selected_scope.confirmation_version,
        'revision',selected_scope.account_revision,'reviewedAt',selected_scope.reviewed_at,
        'closure',encode(extensions.digest(convert_to(manifest::text,'UTF8'),'sha256'),'hex')
      )::text,'UTF8'),'sha256'),'hex');
      insert into private.test_delete_scopes select (selected_scope).*;
      manifest:=jsonb_set(manifest,'{scope}',private.test_delete_scope_snapshot(selected_scope));
      manifest:=jsonb_set(manifest,'{media}',(select coalesce(jsonb_agg(
        jsonb_set(value,'{scope}',manifest->'scope') order by n),'[]'::jsonb)
        from jsonb_array_elements(manifest->'media') with ordinality m(value,n)));
    elsif p_preview is distinct from manifest then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,identity_manifest)
      values(p_request,p_subject,(manifest->>'scope_id')::uuid,p_observation,'t0_observation',
        manifest||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session)) returning id into parent_id;
    for target in select value from jsonb_array_elements(manifest->'media') loop
      insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,parent_job_id,identity_manifest)
        values(gen_random_uuid(),p_subject,(manifest->>'scope_id')::uuid,p_observation,'t0_photo',(target->>'media_id')::uuid,parent_id,
          target||jsonb_build_object('request_binding',p_binding,'request_auth_session',p_session));
    end loop;
    perform set_config('synchronous_commit','on',true);
    return jsonb_build_object('job_id',parent_id);
  end if;
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object('observationId',o.id,
    'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at,'notes',o.notes,
    'attachments',jsonb_build_object(
      'photos',(select count(*) from jsonb_array_elements(manifest->'media') m where m->'original'->>'mime' like 'image/%'),
      'videos',(select count(*) from jsonb_array_elements(manifest->'media') m where m->'original'->>'mime' like 'video/%'),
      'bytes',(select coalesce(sum((m->'original'->>'size')::bigint),0) from jsonb_array_elements(manifest->'media') m),
      'derivatives',jsonb_array_length(manifest->'media'),
      'history',jsonb_array_length(manifest->'dependent_rows'),
      'delivery',(select count(*) from jsonb_array_elements(manifest->'media') m,jsonb_array_elements(m->'dependent_rows') r
        where r->>'table' in ('private.media_delivery_preparations','private.media_original_release_events')))));
end $$;

commit;
