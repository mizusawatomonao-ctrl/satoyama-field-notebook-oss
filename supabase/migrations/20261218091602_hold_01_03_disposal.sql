begin;

-- Call after test_delete_identity has locked this Auth user and session.
-- Keep the suspension check local to the cleanup boundaries that need it.
create function private.test_delete_assert_account_available(p_subject uuid) returns void
language plpgsql volatile security invoker set search_path='' as $$
begin
  if not exists(select 1 from auth.users where id=p_subject
    and (banned_until is null or banned_until<=clock_timestamp()) for share nowait) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
end $$;

-- Authorize the private candidate before displaying even a held row. The
-- shared resolver then evaluates the exact closure and admission separately.
create function private.owner_preview_disposal_candidate_visible(
  p_observation uuid,p_subject uuid,p_actor uuid
) returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare survey uuid;
begin
  select o.survey_id into strict survey from public.observations o where o.id=p_observation
    and o.archived_at is null and o.owner_id=p_subject and o.observer_id=p_subject
    and o.creator_participant_id=p_actor and o.observation_visibility='private' for share nowait;
  perform private.test_delete_closed_membership(survey,p_subject,p_actor);
  return exists(select 1 from private.test_delete_owner_accounts where auth_subject=p_subject
    and participant_id=p_actor and enabled and mode='owner_observation' for share nowait);
exception when no_data_found or insufficient_privilege or lock_not_available then return false;
end $$;

-- The earlier job and its exact keys must be part of the completed whole
-- observation. A generic archive, or another request for the same target,
-- is insufficient. This proof is used only by the authorized history reader.
create function private.owner_preview_disposal_archived_history(p_job private.test_delete_jobs)
returns boolean language sql volatile security invoker set search_path='' as $$
  select p_job.state='done' and p_job.parent_job_id is null and p_job.media_id is not null
    and private.media_disposal_job_status(p_job)->>'state'='done'
    and exists (
      select 1 from private.test_delete_jobs whole
      join public.observations o on o.id=whole.observation_id
      join private.test_delete_jobs child on child.parent_job_id=p_job.id
        and child.media_id=p_job.media_id and child.scope_id=p_job.scope_id
        and child.observation_id=p_job.observation_id and child.auth_subject=p_job.auth_subject
        and child.target_kind='media_disposal_child'
      where whole.target_kind='owner_preview_only' and whole.state='done'
        and whole.parent_job_id is null and whole.media_id is null
        and whole.observation_id=p_job.observation_id and whole.auth_subject=p_job.auth_subject
        and whole.scope_id=p_job.scope_id
        and whole.identity_manifest->'scope'=p_job.identity_manifest->'scope'
        and whole.identity_manifest->>'request_id'=whole.request_id::text
        and child.identity_manifest->>'closure_sha256'=private.disposal_row_digest(p_job.identity_manifest)
        and p_job.identity_manifest->>'request_id'=p_job.request_id::text
        and exists(select 1 from jsonb_array_elements(p_job.identity_manifest->'media') item
          where item->>'media_id'=p_job.media_id::text and item->'keys'=child.identity_manifest->'keys')
        and whole.identity_manifest->'prior_jobs' @> jsonb_build_array(jsonb_build_object(
          'media_id',p_job.media_id,'keys',child.identity_manifest->'keys'))
        and o.archived_at=(whole.cleanup_evidence->-1->>'at')::timestamptz
        and (p_job.cleanup_evidence->-1->>'at')::timestamptz<=o.archived_at
        and private.media_disposal_job_status(whole)->>'state'='done'
        and not exists(select 1 from jsonb_array_elements(whole.identity_manifest->'prior_jobs') prior,
          jsonb_array_elements(prior->'keys') k
          where private.media_disposal_catalog(k->>'bucket',k->>'path') is not null)
    )
$$;

revoke all on function private.test_delete_assert_account_available(uuid),
  private.owner_preview_disposal_candidate_visible(uuid,uuid,uuid),
  private.owner_preview_disposal_archived_history(private.test_delete_jobs)
  from public,anon,authenticated,service_role,test_delete_server;

create or replace function private.media_disposal_owner(p_job private.test_delete_jobs,p_binding jsonb,
  p_session uuid,p_expires timestamptz,p_read_only boolean default false)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare actor uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype; survey uuid;
  membership_generation bigint; archived_single_history boolean;
begin
  actor:=private.test_delete_identity(p_job.auth_subject,p_expires,p_binding,p_session);
  if p_job.target_kind='owner_preview_only' then
    archived_single_history:=p_read_only and p_job.state='done' and p_job.media_id is not null
      and exists(select 1 from public.observations where id=p_job.observation_id and archived_at is not null
        for update nowait);
    if p_binding is distinct from p_job.identity_manifest->'binding'
      or not (p_job.identity_manifest @> private.owner_preview_disposal_owner(p_job.auth_subject,actor,
        p_job.observation_id,(p_job.state='done' and p_job.media_id is null) or archived_single_history))
      or (archived_single_history and private.owner_preview_disposal_archived_history(p_job) is distinct from true)
      or p_job.identity_manifest->'preview_sources' is distinct from
        private.owner_preview_disposal_sources(p_job.observation_id,p_job.media_id)
      or not exists(select 1 from private.test_delete_scopes approved where approved.id=p_job.scope_id
        and private.test_delete_scope_snapshot(approved)=p_job.identity_manifest->'scope' for share nowait)
      or exists(select 1 from jsonb_array_elements(p_job.identity_manifest->'prior_jobs') prior,
        jsonb_array_elements(prior->'keys') k
        where private.media_disposal_catalog(k->>'bucket',k->>'path') is not null)
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    return actor;
  end if;
  survey:=(p_job.identity_manifest->>'survey_id')::uuid;
  if not private.media_disposal_is_parent(p_job.target_kind)
    or actor::text is distinct from p_job.identity_manifest->>'creator_participant_id' then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  membership_generation:=private.test_delete_closed_membership(survey,p_job.auth_subject,actor);
  if membership_generation::text is distinct from p_job.identity_manifest->>'membership_generation'
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  if p_job.state='done' then return actor; end if;
  select * into strict o from public.observations where id=p_job.observation_id for update nowait;
  perform 1 from public.surveys where id=survey for update nowait;
  perform 1 from public.surveys v join public.sites site on site.id=v.site_id
    join public.programs program on program.id=v.program_id
    where v.id=survey and v.site_id::text=p_job.identity_manifest->>'site_id'
      and v.program_id::text=p_job.identity_manifest->>'program_id'
      and site.archived_at is null and program.archived_at is null for share of site,program nowait;
  if not found then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  select * into strict s from private.test_delete_scopes where id=p_job.scope_id for share nowait;
  if o.survey_id<>survey or o.owner_id is distinct from p_job.auth_subject
    or o.observer_id is distinct from p_job.auth_subject
    or o.creator_participant_id is distinct from actor or o.observation_visibility<>'private'
    or p_job.identity_manifest->>'observation_sha256' is distinct from private.disposal_row_digest(to_jsonb(o))
    or private.test_delete_scope_snapshot(s) is distinct from p_job.identity_manifest->'scope'
    or (p_job.identity_manifest->'scope_review'<>'null'::jsonb and not exists(
      select 1 from private.migrated_disposal_scope_reviews review where scope_id=s.id
        and to_jsonb(review)=p_job.identity_manifest->'scope_review'
        and valid_until>clock_timestamp() for share nowait))
    or (not p_read_only and exists(select 1 from private.migrated_disposal_stops where observation_id=o.id))
    or exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    or p_job.identity_manifest->'rows' is distinct from private.media_disposal_rows(o.id,p_job.identity_manifest)
    or exists(select 1 from jsonb_array_elements(p_job.identity_manifest->'prior_jobs') prior,
      jsonb_array_elements(prior->'keys') k
      where private.media_disposal_catalog(k->>'bucket',k->>'path') is not null)
    or exists(select 1 from jsonb_array_elements(p_job.identity_manifest->'media') item
      where item->'retirement'<>'null'::jsonb and private.media_disposal_catalog(
        item->'retirement'->'retired_key'->>'bucket',item->'retirement'->'retired_key'->>'path') is not null)
    or exists(select 1 from public.session_memberships where survey_id=survey and participant_id<>actor)
    or not exists(select 1 from private.test_delete_owner_accounts
      where auth_subject=p_job.auth_subject and participant_id=actor and enabled
        and revision::text=p_job.identity_manifest->>'account_revision' for share nowait)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  return actor;
end $$;

create or replace function private.owner_preview_disposal_apply(p_job private.test_delete_jobs) returns timestamptz
language plpgsql volatile security invoker set search_path='' as $$
declare
  manifest jsonb:=p_job.identity_manifest;
  checked timestamptz:=clock_timestamp();
  child private.test_delete_jobs%rowtype;
begin
  if p_job.target_kind<>'owner_preview_only' or p_job.state<>'active'
    or manifest->'preview_sources' is distinct from
      private.owner_preview_disposal_sources(p_job.observation_id,p_job.media_id)
    or (select count(*) from private.test_delete_jobs where parent_job_id=p_job.id)<>jsonb_array_length(manifest->'media')
    or (p_job.media_id is null and (
      exists(select 1 from public.media_assets where observation_id=p_job.observation_id)
      or exists(select 1 from private.media_upload_reservations where live_observation_id=p_job.observation_id)
      or exists(select 1 from private.original_retirements where live_observation_id=p_job.observation_id)
    ))
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  for child in select * from private.test_delete_jobs where parent_job_id=p_job.id order by media_id loop
    if child.target_kind<>'media_disposal_child' or child.state<>'active' or child.scope_id<>p_job.scope_id
      or child.auth_subject<>p_job.auth_subject or child.observation_id<>p_job.observation_id
      or child.identity_manifest->>'closure_sha256' is distinct from private.disposal_row_digest(manifest)
      or not exists (select 1 from jsonb_array_elements(manifest->'media') item
        where item->>'media_id'=child.media_id::text and item->'keys'=child.identity_manifest->'keys')
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    insert into private.media_disposal_tombstones values(child.media_id,'media',child.id,
      private.disposal_row_digest(child.identity_manifest));
    insert into private.test_delete_tombstones values(p_job.auth_subject,'media',child.media_id);
    insert into private.test_delete_tombstones
      select p_job.auth_subject,'operation',operation_id from private.owner_preview_sources where media_id=child.media_id;
  end loop;
  if p_job.media_id is null then
    update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id()
      where id=p_job.id;
    update public.observations set archived_at=checked where id=p_job.observation_id and archived_at is null;
    if not found then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    insert into private.media_disposal_tombstones values(p_job.observation_id,'observation',p_job.id,
      private.disposal_row_digest(manifest));
    insert into private.test_delete_tombstones values(p_job.auth_subject,'observation',p_job.observation_id);
    if manifest->>'client_sync_id' is not null then
      insert into private.test_delete_tombstones values(p_job.auth_subject,'client_sync',(manifest->>'client_sync_id')::uuid);
    end if;
    delete from private.test_delete_candidates where observation_id=p_job.observation_id
      and auth_subject=p_job.auth_subject
      and participant_id=(manifest->>'creator_participant_id')::uuid;
  end if;
  update private.test_delete_jobs set state='done',cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked)) where parent_job_id=p_job.id;
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked,'closure_sha256',private.disposal_row_digest(manifest)))
    where id=p_job.id;
  return checked;
end $$;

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
          if p_preview->'displayVersion'='1'::jsonb
            and exists(select 1 from private.owner_preview_sources where observation_id=o.id) then
            if not marked then raise exception 'disposal_unavailable' using errcode='42501'; end if;
            -- Resolve the same closure as detail preview. List consumes only
            -- success/failure; the resolver does not persist scope or jobs.
            perform private.owner_preview_disposal_target(p_subject,participant,p_binding,o.id,null,o.id,
              p_preview->'disposalConfig',allow_owner);
          elsif p_preview->'displayVersion'='1'::jsonb and p_preview->'allowOwner'='true'::jsonb
            and p_preview->'disposalConfig'->'types' ?| array['migrated_media','mixed_observation','retired_preview']
            and marked
            and (exists(select 1 from private.original_retirements where observation_id=o.id)
              or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)) then
            manifest:=private.media_disposal_target(p_subject,participant,o.id,null,o.id,p_preview->'disposalConfig',true);
          elsif p_preview->'migratedProtocol'='1'::jsonb
            and exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id) then
            if not marked then raise exception 'disposal_unavailable' using errcode='42501'; end if;
            disposal_generation:=private.disposal_assert_admission('migrated_empty_observation',
              p_preview->'disposalConfig',p_preview->'allowOwner'='true'::jsonb);
            manifest:=private.migrated_disposal_target(p_subject,participant,o.id,o.id,disposal_generation);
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

create or replace function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare page jsonb; items jsonb;
begin
  page:=private.test_delete_bundle_ui_before_display(
    p_subject,p_expires,p_binding,p_session,p_action,p_observation,p_request,p_preview
  );
  if p_action<>'list' or p_preview->'displayVersion' is distinct from '1'::jsonb then
    return page;
  end if;
  select coalesce(jsonb_agg(i.item||jsonb_build_object(
    'locationLabel',l.name,
    'mediaCounts',jsonb_build_object('photos',counts.photos,'videos',counts.videos))
    order by i.position),'[]'::jsonb)
  into items
  from jsonb_array_elements(page->'items') with ordinality i(item,position)
  join public.observations o on o.id=(i.item->>'observationId')::uuid
  left join public.locations l on l.id=o.location_id
  cross join lateral (
    select count(*) filter (where media.kind='image') photos,
      count(*) filter (where media.kind='video') videos
    from (
      select a.id,a.media_type::text kind from public.media_assets a where a.observation_id=o.id
      union
      select s.media_id,split_part(s.source_mime,'/',1)
      from private.owner_preview_sources s
      join private.owner_preview_receipts r using (media_id,operation_id,storage_path)
      where s.observation_id=o.id and s.subject=p_subject
        and not exists(select 1 from private.test_delete_jobs completed
          where completed.target_kind='owner_preview_only' and completed.state='done'
            and completed.parent_job_id is null and completed.media_id=s.media_id
            and completed.observation_id=o.id and completed.auth_subject=p_subject
            and private.media_disposal_job_status(completed)->>'state'='done')
    ) media
  ) counts;
  return jsonb_set(page,'{items}',items);
end $$;

create or replace function private.upper_cleanup(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_kind text,p_target uuid,p_request uuid,p_digest text,p_config jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; revision bigint; generation bigint; snapshot jsonb; digest text;
  terminal private.upper_cleanup_terminals%rowtype;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  perform private.test_delete_assert_account_available(p_subject);
  if p_target is null or p_request is null
    or (p_kind in ('survey','site','location','program')) is not true
    or (p_action in ('preview','confirm','inspect')) is not true
  then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;

  select * into terminal from private.upper_cleanup_terminals where request_id=p_request;
  if found then
    if p_action not in ('confirm','inspect') or terminal.kind<>p_kind or terminal.target_id<>p_target
      or terminal.subject<>p_subject or terminal.participant_id<>actor
      or terminal.binding_id<>(p_binding->>3)::uuid or terminal.binding_epoch<>(p_binding->>4)::bigint
      or (p_action='confirm' and terminal.closure_digest is distinct from p_digest)
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    return jsonb_build_object('status','done','checkedAt',terminal.finished_at);
  end if;
  if p_action='inspect' then return jsonb_build_object('status','needs_check'); end if;

  generation:=private.disposal_assert_admission('upper_'||p_kind,p_config,true);
  select a.revision into strict revision from private.test_delete_owner_accounts a
    where a.auth_subject=p_subject and a.participant_id=actor and a.enabled for share nowait;
  snapshot:=private.upper_cleanup_snapshot(p_kind,p_target,p_subject,actor);
  digest:=private.disposal_row_digest(snapshot||jsonb_build_object('schema',1,'generation',generation,
    'revision',revision,'kind',p_kind,'target_id',p_target,'request',p_request,
    'binding',p_binding,'session',p_session));
  if p_action='preview' then
    return jsonb_build_object('status','preview','digest',digest,
      'label',coalesce(snapshot->'target'->>'name',p_target::text));
  end if;
  if p_digest is distinct from digest then return jsonb_build_object('status','review_again'); end if;

  -- The terminal is visible to the exact history-edge triggers in this same
  -- transaction. An unsuccessful delete rolls back every change including it.
  insert into private.upper_cleanup_terminals(kind,target_id,request_id,subject,participant_id,
    binding_id,binding_epoch,account_revision,closure_digest,creation_operation)
  values(p_kind,p_target,p_request,p_subject,actor,(p_binding->>3)::uuid,(p_binding->>4)::bigint,
    revision,digest,(snapshot->>'operation')::uuid) returning * into terminal;
  case p_kind
  when 'survey' then
    update public.session_membership_events set live_survey_id=null where live_survey_id=p_target;
    update private.official_survey_create_operations set live_survey_id=null where live_survey_id=p_target;
    delete from public.session_memberships where survey_id=p_target and participant_id=actor;
    delete from public.surveys where id=p_target;
  when 'site' then
    update public.site_role_events set live_site_id=null where live_site_id=p_target;
    delete from public.site_roles where site_id=p_target and participant_id=actor;
    delete from public.sites where id=p_target;
  when 'location' then delete from public.locations where id=p_target;
  when 'program' then delete from public.programs where id=p_target;
  end case;
  if not found then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('status','done','checkedAt',terminal.finished_at);
exception when no_data_found or foreign_key_violation or unique_violation or lock_not_available then
  raise exception 'upper_cleanup_unavailable' using errcode='42501';
end $$;

create or replace function private.upper_cleanup_programs(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_config jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  perform private.test_delete_assert_account_available(p_subject);
  perform private.disposal_assert_admission('upper_program',p_config,true);
  perform 1 from private.test_delete_owner_accounts
    where auth_subject=p_subject and participant_id=actor and enabled for share nowait;
  if not found then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
  perform 1 from public.global_administrators where participant_id=actor and revoked_at is null for share nowait;
  if not found or not private.participant_is_admin_eligible(actor) then
    raise exception 'upper_cleanup_unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('status','programs','programs',coalesce((
    select jsonb_agg(jsonb_build_object('id',p.id,'name',p.name) order by p.name,p.id)
      from public.programs p join private.upper_cleanup_origins o
        on o.kind='program' and o.target_id=p.id and o.subject=p_subject
      where p.created_by_participant_id=actor and p.state='active'
  ),'[]'::jsonb));
end $$;

create or replace function private.test_delete_candidate_for_display(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_observation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; o public.observations%rowtype; result jsonb;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  -- The display read can run alongside the Media gallery's shared locks.
  -- Candidate writes and the stop action take their own exclusive locks.
  select x.* into strict o from public.observations x join public.surveys v on v.id=x.survey_id
    where x.id=p_observation and x.owner_id=p_subject and x.observer_id=p_subject
      and x.creator_participant_id=actor and x.observation_visibility='private'
      and v.authz_version=2 for share of x nowait;
  if exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=o.id)
    or exists(select 1 from private.media_disposal_tombstones where target_kind='observation' and target_id=o.id)
  then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    and not private.owner_preview_disposal_candidate_visible(o.id,p_subject,actor)
  then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  result:=jsonb_build_object('status','candidate','marked',exists(select 1 from private.test_delete_candidates
    where auth_subject=p_subject and participant_id=actor and observation_id=o.id));
  if private.media_disposal_stop_available(o,p_subject,actor)
  then return result||jsonb_build_object('stopAvailable',true); end if;
  return result;
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create or replace function private.test_delete_candidate(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_observation uuid,p_marked boolean default null
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select x.* into strict o from public.observations x join public.surveys v on v.id=x.survey_id
    where x.id=p_observation and x.owner_id=p_subject and x.observer_id=p_subject
      and x.creator_participant_id=participant and x.observation_visibility='private'
      and v.authz_version=2 for update of x nowait;
  if exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=o.id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  if exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    and not private.owner_preview_disposal_candidate_visible(o.id,p_subject,participant)
  then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  if p_marked is true then
    insert into private.test_delete_candidates(auth_subject,participant_id,observation_id)
      values(p_subject,participant,o.id) on conflict do nothing;
  elsif p_marked is false then
    delete from private.test_delete_candidates
      where auth_subject=p_subject and participant_id=participant and observation_id=o.id;
  end if;
  return jsonb_build_object('status','candidate','marked',exists(select 1 from private.test_delete_candidates
    where auth_subject=p_subject and participant_id=participant and observation_id=o.id));
exception when no_data_found then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

commit;
