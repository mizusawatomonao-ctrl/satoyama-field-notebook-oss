-- PR2: closed adapter for the already verified dedicated LOGIN only.
-- No table grants, JWT/GUC identity, public RPC, new scope or LOGIN.
begin;

create function private.test_delete_ui_membership(p_survey uuid,p_participant uuid) returns boolean
language plpgsql volatile security invoker set search_path='' as $$
begin
  -- Match the v2 direct SELECT boundary (0026), using the verified participant.
  -- Hold the qualifying membership through admission to prevent read revocation
  -- between preview validation and creation of the single PR1 job.
  perform 1 from public.session_memberships m join public.surveys s on s.id=m.survey_id
    where s.id=p_survey and s.authz_version=2 and m.participant_id=p_participant
      and m.status='active' and m.role='contributor' and m.valid_from<=now()
      and (m.valid_until is null or now()<m.valid_until) for share of m nowait;
  return found;
end $$;

create function private.test_delete_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_action text,p_observation uuid default null,p_request uuid default null,
  p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
  j private.test_delete_jobs%rowtype; manifest jsonb; items jsonb='[]'; jobs jsonb='[]'; eligible boolean;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='inspect' then
    select * into j from private.test_delete_jobs where request_id=p_request and observation_id=p_observation;
    -- All absent/mismatched jobs have exactly the same safe response. Never call
    -- the privileged find/reconcile surface on behalf of a browser.
    if not found or j.auth_subject<>p_subject
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or j.identity_manifest->'scope'->>'auth_subject' is distinct from p_subject::text
      or not exists(select 1 from private.test_delete_scopes x where x.id=j.scope_id
        and x.auth_subject=p_subject and x.participant_id=participant
        and x.survey_id=(j.identity_manifest->>'survey_id')::uuid)
      or not private.test_delete_ui_membership((j.identity_manifest->>'survey_id')::uuid,participant) then
      return jsonb_build_object('status','needs_check');
    end if;
    -- A done label is justified by PR1's immutable evidence, never row absence alone.
    if j.state='done' and not exists(select 1 from public.observations where id=j.observation_id)
      and exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=j.observation_id)
      and (j.identity_manifest->>'client_sync_id' is null or exists(select 1 from private.test_delete_tombstones
        where id_kind='client_sync' and target_id=(j.identity_manifest->>'client_sync_id')::uuid)) then
      return jsonb_build_object('status','done');
    end if;
    return jsonb_build_object('status','processing');
  elsif p_action='list' then
    for o in select x.* from public.observations x
      where x.creator_participant_id=participant and x.observer_id=p_subject
        and private.test_delete_ui_membership(x.survey_id,participant)
      order by x.created_at desc,x.id desc limit 20 loop
      eligible:=false;
      begin
        select * into strict s from private.test_delete_scopes where auth_subject=p_subject
          and participant_id=participant and survey_id=o.survey_id;
        manifest:=private.test_delete_manifest(s.id,o.id);
        eligible:=not exists(select 1 from private.test_delete_jobs where observation_id=o.id);
      exception when no_data_found or insufficient_privilege or lock_not_available then
        eligible:=false;
      end;
      items:=items || jsonb_build_array(jsonb_build_object('observationId',o.id,
        'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),
        'observedAt',o.observed_at,'eligible',eligible));
    end loop;
    -- Minimal recovery index for local state loss. No private manifest, job ID,
    -- scope ID or previous Account/binding/Session is disclosed.
    for j in select x.* from private.test_delete_jobs x where x.auth_subject=p_subject
      and x.identity_manifest->'request_binding'=p_binding
      and x.identity_manifest->>'request_auth_session'=p_session::text
      and x.identity_manifest->>'creator_participant_id'=participant::text
      order by x.created_at desc limit 20 loop
      if private.test_delete_ui_membership((j.identity_manifest->>'survey_id')::uuid,participant) then
        jobs:=jobs || jsonb_build_array(jsonb_build_object('observationId',j.observation_id,
          'requestId',j.request_id,'status',private.test_delete_ui(p_subject,p_expires,p_binding,p_session,
            'inspect',j.observation_id,j.request_id)->>'status'));
      end if;
    end loop;
    return jsonb_build_object('items',items,'jobs',jobs);
  elsif p_action not in ('preview','request') or p_action is null then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into strict o from public.observations where id=p_observation;
  if o.creator_participant_id is distinct from participant or o.observer_id is distinct from p_subject
    or not private.test_delete_ui_membership(o.survey_id,participant) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into strict s from private.test_delete_scopes where auth_subject=p_subject
    and participant_id=participant and survey_id=o.survey_id;
  if p_action='request' then
    select * into j from private.test_delete_jobs where request_id=p_request;
    if found and (j.auth_subject<>p_subject or j.observation_id<>o.id or j.scope_id<>s.id
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    return private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,
      s.id,o.id,p_request,p_preview,false);
  end if;
  manifest:=private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,
    s.id,o.id,null,null,true);
  -- Re-read after manifest's row lock, so displayed consent describes that version.
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object('observationId',o.id,
    'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at));
end $$;

revoke all on function private.test_delete_ui_membership(uuid,uuid),
  private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  to test_delete_server;
commit;
