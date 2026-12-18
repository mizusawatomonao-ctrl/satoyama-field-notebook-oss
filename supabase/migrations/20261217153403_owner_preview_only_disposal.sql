begin;

-- A single locked row orders cutover against Storage's final registration.
-- Advance only after the current writer and its separate credential are ready.
create table private.owner_preview_generation (
  singleton boolean primary key default true check (singleton),
  generation integer not null check (generation in (1,2))
);
insert into private.owner_preview_generation(generation) values (1);

create function private.owner_preview_advance_generation() returns trigger
language plpgsql set search_path='' as $$
begin
  if old.generation<>1 or new.generation<>2 then
    raise exception 'preview_generation_cannot_be_reopened' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function private.owner_preview_advance_generation() from public,anon,authenticated,service_role;
create trigger owner_preview_advance_generation before update on private.owner_preview_generation
  for each row execute function private.owner_preview_advance_generation();
create trigger owner_preview_preserve_generation before delete or truncate on private.owner_preview_generation
  for each statement execute function private.reject_preservation_mutation();

alter table private.owner_preview_sources
  add column upload_generation integer not null default 1 check (upload_generation in (1,2));

create function private.owner_preview_stamp_generation() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  select generation into strict new.upload_generation
    from private.owner_preview_generation where singleton for share;
  return new;
end $$;
revoke all on function private.owner_preview_stamp_generation() from public,anon,authenticated,service_role;
create trigger owner_preview_stamp_generation before insert on private.owner_preview_sources
  for each row execute function private.owner_preview_stamp_generation();

create table private.owner_preview_attempts (
  media_id uuid primary key,
  operation_id uuid not null unique,
  storage_path text not null unique,
  send_digest bytea not null unique,
  auth_session uuid not null,
  auth_expires_at timestamptz not null,
  granted_at timestamptz not null default clock_timestamp(),
  object_id uuid unique,
  object_version text,
  terminal_at timestamptz,
  foreign key (media_id,operation_id,storage_path)
    references private.owner_preview_sources(media_id,operation_id,storage_path),
  check ((object_id is null)=(object_version is null)),
  check (terminal_at is null or object_id is not null)
);
alter table private.owner_preview_generation enable row level security;
alter table private.owner_preview_attempts enable row level security;
revoke all on private.owner_preview_generation,private.owner_preview_attempts
  from public,anon,authenticated,service_role,media_upload_server,test_delete_server;

create function private.owner_preview_admit_upload(p_path text) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from private.owner_preview_generation g
    join private.owner_preview_sources s on s.storage_path=p_path
    left join private.owner_preview_attempts a using (storage_path)
    where g.singleton and (
      (g.generation=1 and private.owner_preview_worker_key(p_path))
      or (g.generation=2 and a.object_id is null and a.media_id is not null
        and nullif(current_setting('request.jwt.claims',true),'')::jsonb
          @> '{"role":"anon","sfn_storage_scope":"owner_preview_upload_v2"}')
    )
  )
$$;
revoke all on function private.owner_preview_admit_upload(text)
  from public,authenticated,service_role;
grant execute on function private.owner_preview_admit_upload(text) to anon;

alter policy owner_preview_storage_create on storage.objects
  with check (bucket_id='v2-previews' and private.owner_preview_admit_upload(name)
    and storage.allow_only_operation('storage.object.upload'));

create function private.owner_preview_register() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  active integer;
  registered uuid;
  source private.owner_preview_sources%rowtype;
  attempt private.owner_preview_attempts%rowtype;
  ticket text := new.user_metadata->>'ownerPreviewSend';
begin
  if tg_op='UPDATE' then
    if old.bucket_id<>'v2-previews' and new.bucket_id<>'v2-previews' then return new; end if;
  elsif new.bucket_id<>'v2-previews' then
    return new;
  end if;
  select generation into strict active from private.owner_preview_generation where singleton for share;
  if active=1 and ticket is null then return new; end if;
  if current_setting('transaction_isolation')<>'read committed'
    then raise exception 'preview_registration_unavailable' using errcode='42501'; end if;
  -- Storage rolls back its admission INSERT with temporary version '1'.
  -- Only the final INSERT may record evidence after the switch.
  if tg_op='INSERT' and new.version='1' then
    if storage.allow_only_operation('storage.object.upload')
      and private.owner_preview_admit_upload(new.name) then return new; end if;
    raise exception 'preview_registration_unavailable' using errcode='42501';
  end if;
  if tg_op='INSERT' and active=2 and new.version is not null and ticket ~ '^[a-f0-9]{64}$' then
    update private.owner_preview_attempts a set object_id=new.id,object_version=new.version
      from private.owner_preview_sources s
      where a.storage_path=new.name and a.media_id=s.media_id and a.object_id is null
        and a.send_digest=sha256(convert_to(ticket,'UTF8'))
        and new.metadata->>'size'=s.expected_size::text and new.metadata->>'mimetype'='image/webp'
      returning a.media_id into registered;
    if found then
      select * into strict source from private.owner_preview_sources where media_id=registered;
      select * into strict attempt from private.owner_preview_attempts where media_id=registered;
      if private.test_delete_identity(source.subject,attempt.auth_expires_at,source.full_binding,attempt.auth_session)
        is distinct from source.creator_id or not exists(
          select 1 from public.observations o join public.session_memberships m on m.survey_id=o.survey_id
          where o.id=source.observation_id and o.archived_at is null and o.creator_participant_id=source.creator_id
            and m.participant_id=source.creator_id and m.generation=source.membership_generation
            and m.status='active' and m.role='contributor' and m.valid_from<=clock_timestamp()
            and (m.valid_until is null or m.valid_until>clock_timestamp()) for share of o,m nowait)
        or exists(select 1 from auth.users where id=source.subject and banned_until>clock_timestamp())
      then raise exception 'preview_registration_unavailable' using errcode='42501'; end if;
      perform private.test_delete_assert_unfenced(source.observation_id);
      new.user_metadata := new.user_metadata-'ownerPreviewSend';
      return new;
    end if;
  end if;
  raise exception 'preview_registration_unavailable' using errcode='42501';
end $$;
revoke all on function private.owner_preview_register() from public,anon,authenticated,service_role;
create trigger owner_preview_register before insert or update of bucket_id,name,id,version,metadata,user_metadata
  on storage.objects for each row execute function private.owner_preview_register();

create function private.owner_preview_require_terminal_receipt() returns trigger
language plpgsql security definer set search_path='' as $$
declare active integer;
begin
  select generation into strict active from private.owner_preview_generation where singleton for share;
  if active=1 or exists (
    select 1 from private.owner_preview_attempts a
    join private.owner_preview_sources s using (media_id,operation_id,storage_path)
    join storage.objects o on (o.bucket_id,o.name,o.id,o.version)=
      ('v2-previews',a.storage_path,a.object_id,a.object_version)
    where (a.media_id,a.operation_id,a.storage_path)=(new.media_id,new.operation_id,new.storage_path)
      and (s.expected_sha,s.expected_size,s.width,s.height)=(new.sha256,new.size,new.width,new.height)
      and a.terminal_at is not null
  ) then return new; end if;
  raise exception 'preview_receipt_unconfirmed' using errcode='42501';
end $$;
revoke all on function private.owner_preview_require_terminal_receipt() from public,anon,authenticated,service_role;
create trigger owner_preview_require_terminal_receipt before insert on private.owner_preview_receipts
  for each row execute function private.owner_preview_require_terminal_receipt();

alter function private.owner_preview_operation(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  rename to owner_preview_operation_internal;
revoke execute on function private.owner_preview_operation_internal(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  from media_upload_server;

create function private.owner_preview_operation(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_observation uuid,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  active integer;
  snapshot jsonb;
  media uuid := (p_data->>'mediaId')::uuid;
  ticket text := p_data->>'sendTicket';
  response_id uuid := (p_data->>'storageObjectId')::uuid;
begin
  select generation into strict active from private.owner_preview_generation where singleton for share;
  if p_action in ('list','read','release','inspect','authorize') then
    snapshot:=private.owner_preview_operation_internal(p_subject,p_expires,p_binding,p_session,p_observation,p_action,p_data);
    if p_action='list' then
      return (select coalesce(jsonb_agg(entry order by ord),'[]'::jsonb)
        from jsonb_array_elements(snapshot) with ordinality items(entry,ord)
        where not private.owner_preview_media_fenced((entry->>'mediaId')::uuid));
    end if;
    if p_action in ('read','release','authorize') and private.owner_preview_media_fenced(media)
      then raise exception 'preview_unavailable' using errcode='42501'; end if;
    return snapshot;
  end if;
  if active=1 and p_action in ('prepare','finish') then
    return private.owner_preview_operation_internal(p_subject,p_expires,p_binding,p_session,p_observation,p_action,p_data);
  end if;
  if active=1 and p_action='grant' then return '{"generation":1}'::jsonb; end if;
  if active<>2 or p_action not in ('grant','confirm') or ticket is null or ticket !~ '^[a-f0-9]{64}$' then
    raise exception 'preview_operation_unavailable' using errcode='42501';
  end if;
  snapshot := private.owner_preview_operation_internal(p_subject,p_expires,p_binding,p_session,p_observation,
    case when p_action='grant' then 'prepare' else 'inspect' end,p_data);
  if private.owner_preview_media_fenced(media) then raise exception 'preview_unavailable' using errcode='42501'; end if;
  if snapshot->'receipt'<>'null'::jsonb then return snapshot; end if;
  if p_action='grant' then
    perform set_config('synchronous_commit','on',true);
    -- Presence, including an unconfirmed commit or send, never reissues a grant.
    -- An existing legacy source likewise has no attributable generation-two send.
    if not exists (select 1 from private.owner_preview_sources s where s.media_id=media
        and s.upload_generation=2) then
      return snapshot||'{"generation":2,"granted":false}'::jsonb;
    end if;
    insert into private.owner_preview_attempts(media_id,operation_id,storage_path,send_digest,auth_session,auth_expires_at)
      values(media,(p_data->>'operationId')::uuid,snapshot->>'path',sha256(convert_to(ticket,'UTF8')),p_session,p_expires)
      on conflict (media_id) do nothing;
    return snapshot||jsonb_build_object('generation',2,'granted',found);
  end if;
  perform set_config('synchronous_commit','on',true);
  update private.owner_preview_attempts a set terminal_at=clock_timestamp()
    from storage.objects o where a.media_id=media and a.terminal_at is null
      and a.send_digest=sha256(convert_to(ticket,'UTF8')) and a.object_id=response_id
      and p_data->>'storageKey'='v2-previews/'||a.storage_path
      and (o.bucket_id,o.name,o.id,o.version)=('v2-previews',a.storage_path,a.object_id,a.object_version);
  if not found then raise exception 'preview_receipt_unconfirmed' using errcode='42501'; end if;
  return private.owner_preview_operation_internal(p_subject,p_expires,p_binding,p_session,p_observation,'finish',p_data);
end $$;
revoke all on function private.owner_preview_operation(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.owner_preview_operation(uuid,timestamptz,jsonb,uuid,uuid,text,jsonb)
  to media_upload_server;

-- A uses the shared request, fixed-child, claim and completion ledgers.
alter table private.media_disposal_claims drop constraint media_disposal_claims_bucket_check;
alter table private.media_disposal_claims add check (bucket in ('media','v2-media','v2-previews'));
alter table private.media_disposal_drain_receipts drop constraint media_disposal_drain_receipts_bucket_check;
alter table private.media_disposal_drain_receipts add check (bucket in ('media','v2-media','v2-previews'));

create function private.owner_preview_disposal_owner(p_subject uuid,p_actor uuid,p_observation uuid,
  p_archived boolean) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  o public.observations%rowtype;
  s public.surveys%rowtype;
  account_revision bigint;
  membership_generation bigint;
begin
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict s from public.surveys where id=o.survey_id for update nowait;
  membership_generation:=private.test_delete_closed_membership(s.id,p_subject,p_actor);
  select revision into strict account_revision from private.test_delete_owner_accounts
    where auth_subject=p_subject and participant_id=p_actor and enabled and mode='owner_observation' for share nowait;
  perform 1 from private.owner_preview_generation where singleton and generation=2 for share nowait;
  if not found or (o.archived_at is not null) is distinct from p_archived
    or o.owner_id is distinct from p_subject or o.observer_id is distinct from p_subject
    or o.creator_participant_id is distinct from p_actor or o.observation_visibility<>'private'
    or exists(select 1 from private.migrated_disposal_stops where observation_id=o.id)
    or exists(select 1 from public.session_memberships where survey_id=s.id and participant_id<>p_actor)
    or exists(select 1 from public.observation_survey_change_events where observation_id=o.id)
    or exists(select 1 from public.v1_archive_state_events where observation_id=o.id)
    or exists(select 1 from private.legacy_survey_cutover_completions where survey_id=s.id)
    or exists(select 1 from private.media_storage_seals where survey_id=s.id)
    or exists(select 1 from private.media_cutover_target_registrations where survey_id=s.id)
    or exists(select 1 from private.cutover_readiness_artifacts where survey_id=s.id)
    or not exists(select 1 from private.official_survey_create_operations op where op.survey_id=s.id
      and op.creator_participant_id=p_actor and op.site_id=s.site_id and op.program_id=s.program_id
      and op.created_at<=o.created_at)
    or not exists(select 1 from public.sites where id=s.site_id and archived_at is null for share nowait)
    or not exists(select 1 from public.programs where id=s.program_id and archived_at is null for share nowait)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('survey_id',s.id,'site_id',s.site_id,'program_id',s.program_id,
    'creator_participant_id',p_actor,'membership_generation',membership_generation,'account_revision',account_revision,
    'client_sync_id',o.client_sync_id,'observation_sha256',
    private.disposal_row_digest(to_jsonb(o)-array['archived_at','updated_at']));
end $$;

create function private.owner_preview_disposal_sources(p_observation uuid,p_media uuid) returns jsonb
language sql volatile security invoker set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('media_id',s.media_id,
    'source_digest',private.disposal_row_digest(to_jsonb(s)),
    'receipt_digest',private.disposal_row_digest(to_jsonb(r)),
    'attempt_digest',private.disposal_row_digest(to_jsonb(a))) order by s.media_id),'[]'::jsonb)
  from private.owner_preview_sources s
  left join private.owner_preview_receipts r using (media_id,operation_id,storage_path)
  left join private.owner_preview_attempts a using (media_id,operation_id,storage_path)
  where s.observation_id=p_observation and (p_media is null or s.media_id=p_media)
$$;

create function private.owner_preview_disposal_target(p_subject uuid,p_actor uuid,p_binding jsonb,
  p_observation uuid,p_media uuid,p_request uuid,p_config jsonb,p_gate boolean) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  owner_snapshot jsonb;
  src record;
  scope private.test_delete_scopes%rowtype;
  generation bigint;
  target_keys jsonb:='[]';
  earlier jsonb:='[]';
  catalog jsonb;
  prior private.test_delete_jobs%rowtype;
  prior_child private.test_delete_jobs%rowtype;
begin
  owner_snapshot:=private.owner_preview_disposal_owner(p_subject,p_actor,p_observation,false);
  generation:=private.disposal_assert_admission('owner_preview_only',p_config,p_gate);
  if p_media is null and (
    exists(select 1 from public.media_assets where observation_id=p_observation)
    or exists(select 1 from private.media_upload_reservations where live_observation_id=p_observation)
    or exists(select 1 from private.original_retirements where live_observation_id=p_observation)
  ) then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  select * into scope from private.test_delete_scopes where review_observation_id=p_observation
    and scope_mode='native_media_disposal' for share nowait;
  if found then
    if scope.auth_subject<>p_subject or scope.participant_id<>p_actor
      or scope.survey_id::text<>owner_snapshot->>'survey_id' or not scope.enabled
      or scope.account_revision::text<>owner_snapshot->>'account_revision'
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  else
    if exists(select 1 from private.test_delete_scopes where review_observation_id=p_observation
      or (survey_id::text=owner_snapshot->>'survey_id' and scope_mode='legacy_survey'))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    select p_request,p_subject,p_actor,o.survey_id,'T0',o.created_at,o.created_at+interval '1 microsecond',
      'official_operation',true,true,true,'native_media_disposal',o.id,
      (owner_snapshot->>'account_revision')::bigint,p_subject,3
      into scope.id,scope.auth_subject,scope.participant_id,scope.survey_id,scope.stage,
      scope.created_from,scope.created_until,scope.lineage,scope.scientific_nonadoption_confirmed,
      scope.external_use_review_complete,scope.enabled,scope.scope_mode,scope.review_observation_id,
      scope.account_revision,scope.confirmation_actor,scope.confirmation_version
      from public.observations o where o.id=p_observation;
  end if;
  for prior in select * from private.test_delete_jobs where observation_id=p_observation
      and parent_job_id is null order by id for share nowait loop
    if prior.target_kind<>'owner_preview_only' or prior.state<>'done' or prior.media_id is null
      or prior.media_id is not distinct from p_media or prior.auth_subject<>p_subject or prior.scope_id<>scope.id
      or private.media_disposal_job_status(prior)->>'state' is distinct from 'done'
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    select * into strict prior_child from private.test_delete_jobs where parent_job_id=prior.id and media_id=prior.media_id;
    earlier:=earlier||jsonb_build_array(jsonb_build_object('media_id',prior.media_id,'keys',prior_child.identity_manifest->'keys'));
  end loop;
  for src in select s.*,r.sha256,r.size,r.width receipt_width,r.height receipt_height,r.mime,
      a.terminal_at,a.object_id,a.object_version
    from private.owner_preview_sources s
    left join private.owner_preview_receipts r using (media_id,operation_id,storage_path)
    left join private.owner_preview_attempts a using (media_id,operation_id,storage_path)
    where s.observation_id=p_observation and (p_media is null or s.media_id=p_media)
    order by s.media_id for share of s nowait loop
    if exists(select 1 from jsonb_array_elements(earlier) j where j->>'media_id'=src.media_id::text)
      then continue; end if;
    catalog:=private.media_disposal_catalog('v2-previews',src.storage_path);
    if src.subject<>p_subject or src.creator_id<>p_actor or src.full_binding is distinct from p_binding
      or src.survey_id::text<>owner_snapshot->>'survey_id'
      or src.membership_generation::text<>owner_snapshot->>'membership_generation'
      or src.sha256 is distinct from src.expected_sha or src.size is distinct from src.expected_size
      or src.receipt_width is distinct from src.width or src.receipt_height is distinct from src.height
      or catalog->>'size' is distinct from src.expected_size::text
      or catalog->>'mime' is distinct from 'image/webp' or catalog->>'version' is null
      or catalog->>'version'='1'
      or exists(select 1 from public.media_assets where id=src.media_id)
      or exists(select 1 from private.protected_media_objects where media_asset_id=src.media_id)
      or (src.upload_generation=2 and (src.terminal_at is null
        or catalog->>'id' is distinct from src.object_id::text
        or catalog->>'version' is distinct from src.object_version))
      or (src.upload_generation=1 and not exists(
        select 1 from private.media_disposal_drain_receipts d where d.bucket='v2-previews'
          and d.path=src.storage_path and d.operation_id=src.operation_id and d.after_attempt=0
          and d.catalog_identity=catalog and d.verified_at<=clock_timestamp() and d.valid_until>clock_timestamp()))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    target_keys:=target_keys||jsonb_build_array(jsonb_build_object('media_id',src.media_id,
      'media_type',case when src.profile='poster-webp-v1' then 'video' else 'image' end,
      'client_sync_id',null,'retirement',null,'keys',jsonb_build_array(jsonb_build_object(
        'bucket','v2-previews','path',src.storage_path,'sha256',src.sha256,'mime',src.mime,'size',src.size,
        'catalog',catalog,'object_class','derivative','drain_operation',src.operation_id,
        'upload_generation',src.upload_generation))));
  end loop;
  if target_keys='[]'::jsonb and (p_media is not null or earlier='[]'::jsonb)
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  return owner_snapshot||jsonb_build_object('version',4,'kind','owner_preview_only','request_id',p_request,
    'media_id',p_media,'scope_id',scope.id,'scope',private.test_delete_scope_snapshot(scope),
    'authority_generation',generation,'required_types',jsonb_build_array('owner_preview_only'),
    'media',target_keys,'prior_jobs',earlier,'migration',null,'dependent_rows','[]'::jsonb,
    'preview_sources',private.owner_preview_disposal_sources(p_observation,p_media),
    'binding',p_binding);
end $$;

revoke all on function private.owner_preview_disposal_owner(uuid,uuid,uuid,boolean),
  private.owner_preview_disposal_sources(uuid,uuid),
  private.owner_preview_disposal_target(uuid,uuid,jsonb,uuid,uuid,uuid,jsonb,boolean) from public,anon,authenticated,service_role;

create function private.owner_preview_media_fenced(p_media uuid) returns boolean
language sql volatile security invoker set search_path='' as $$
  select exists(select 1 from private.test_delete_jobs child
    join private.test_delete_jobs job on job.id=child.parent_job_id
    where child.media_id=p_media and child.target_kind='media_disposal_child'
      and job.target_kind='owner_preview_only')
$$;
revoke all on function private.owner_preview_media_fenced(uuid) from public,anon,authenticated,service_role;

create function private.owner_preview_disposal_apply(p_job private.test_delete_jobs) returns timestamptz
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
  end if;
  update private.test_delete_jobs set state='done',cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked)) where parent_job_id=p_job.id;
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked,'closure_sha256',private.disposal_row_digest(manifest)))
    where id=p_job.id;
  return checked;
end $$;
revoke all on function private.owner_preview_disposal_apply(private.test_delete_jobs)
  from public,anon,authenticated,service_role;

create or replace function private.media_disposal_storage_guard() returns trigger
language plpgsql security definer set search_path='' as $$
declare hdr jsonb;
begin
  if tg_op='DELETE' then
    hdr:=nullif(current_setting('request.headers',true),'')::jsonb;
    if coalesce(hdr ? 'x-sfn-disposal-claim',false) then
      if not private.media_disposal_storage_authorized(to_jsonb(old)) then
        raise exception 'disposal_storage_not_authorized' using errcode='42501';
      end if;
      return old;
    end if;
    if old.bucket_id='v2-previews' and exists (
      select 1 from private.owner_preview_sources where storage_path=old.name
    ) then
      perform 1 from private.owner_preview_generation where singleton and generation=2 for share;
      if found then raise exception 'disposal_storage_not_authorized' using errcode='42501'; end if;
    end if;
  end if;
  if exists(select 1 from private.test_delete_jobs j
    cross join lateral jsonb_array_elements(j.identity_manifest->'keys') k
    where j.target_kind='media_disposal_child'
      and ((tg_op<>'INSERT' and (old.bucket_id,old.name)=(k->>'bucket',k->>'path'))
        or (tg_op<>'DELETE' and (new.bucket_id,new.name)=(k->>'bucket',k->>'path')))) then
    raise exception 'disposal_storage_fenced' using errcode='42501';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;


alter table private.test_delete_jobs drop constraint test_delete_jobs_target_kind_check;
alter table private.test_delete_jobs add constraint test_delete_jobs_target_kind_check check (
  (target_kind in ('observation_no_media','t0_observation') and media_id is null)
  or (target_kind='t0_photo' and media_id is not null)
  or (target_kind in ('t0_observation_v2','migrated_empty_observation') and media_id is null and parent_job_id is null
    and coalesce(identity_manifest->'version'=case when target_kind='t0_observation_v2'
        then '2'::jsonb else '3'::jsonb end
      and identity_manifest->>'kind'=target_kind
      and identity_manifest->>'request_id'=request_id::text, false))
  or (target_kind in ('migrated_media','retired_preview','mixed_observation','owner_preview_only','media_disposal_child')
    and ((target_kind='media_disposal_child' and media_id is not null and parent_job_id is not null)
      or (target_kind in ('migrated_media','retired_preview','mixed_observation','owner_preview_only') and parent_job_id is null))
    and coalesce(identity_manifest->'version'='4'::jsonb and identity_manifest->>'kind'=target_kind
      and identity_manifest->>'request_id'=request_id::text,false))
);
create unique index owner_preview_disposal_active on private.test_delete_jobs(observation_id)
  where target_kind='owner_preview_only' and state='active';

create or replace function private.disposal_v1_types(p_types text[])
returns boolean language sql immutable set search_path='' as $$
  select p_types is not null
    and p_types<@array['migrated_empty_observation','migrated_media','mixed_observation','owner_preview_only','retired_preview']
    and p_types=array(select distinct t collate "C" from unnest(p_types) t order by t collate "C")
$$;

create or replace function private.media_disposal_is_parent(p_kind text)
returns boolean language sql immutable set search_path='' as $$
  select p_kind in ('migrated_media','retired_preview','mixed_observation','owner_preview_only')
$$;

create or replace function private.media_disposal_owner(p_job private.test_delete_jobs,p_binding jsonb,
  p_session uuid,p_expires timestamptz,p_read_only boolean default false)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare actor uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype; survey uuid;
  membership_generation bigint;
begin
  actor:=private.test_delete_identity(p_job.auth_subject,p_expires,p_binding,p_session);
  if p_job.target_kind='owner_preview_only' then
    if p_binding is distinct from p_job.identity_manifest->'binding'
      or not (p_job.identity_manifest @> private.owner_preview_disposal_owner(p_job.auth_subject,actor,
        p_job.observation_id,p_job.state='done' and p_job.media_id is null))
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

create or replace function private.media_disposal_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid,p_media uuid,p_request uuid,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; manifest jsonb; o public.observations%rowtype; scope private.test_delete_scopes%rowtype;
  j private.test_delete_jobs%rowtype; child jsonb; child_request uuid; parent_id uuid;
  photos integer; videos integer; displays integer; original_count integer;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='inventory_status' then
    return private.media_disposal_inventory(p_subject,actor,(p_input->>'surveyId')::uuid,p_observation);
  end if;
  select * into j from private.test_delete_jobs where request_id=p_request;
  if j.id is null and p_action='inspect' then
    select * into j from private.test_delete_jobs where observation_id=p_observation
      and media_id is not distinct from p_media and auth_subject=p_subject
      and private.media_disposal_is_parent(target_kind) order by created_at desc limit 1;
  end if;
  if j.id is not null then
    if p_action not in ('inspect','confirm') or not private.media_disposal_is_parent(j.target_kind)
      or j.observation_id<>p_observation or j.media_id is distinct from p_media or j.auth_subject<>p_subject
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    perform private.media_disposal_owner(j,p_binding,p_session,p_expires,true);
    return private.media_disposal_job_status(j);
  end if;
  if p_action='inspect' then return jsonb_build_object('state','not_found'); end if;
  if p_action not in ('preview','confirm') then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  if exists(select 1 from private.owner_preview_sources where observation_id=p_observation
    and (p_media is null or media_id=p_media)) then
    manifest:=private.owner_preview_disposal_target(p_subject,actor,p_binding,p_observation,p_media,p_request,
      p_input->'disposalConfig',p_input->'allowOwner'='true'::jsonb);
  else
    manifest:=private.media_disposal_target(p_subject,actor,p_observation,p_media,p_request,p_input->'disposalConfig',
      p_input->'allowOwner'='true'::jsonb);
    manifest:=manifest||jsonb_build_object('rows',private.media_disposal_rows(p_observation,manifest));
  end if;
  if p_action='confirm' then
    if p_input->'confirmed' is distinct from 'true'::jsonb
      or p_input->'confirmationVersion' is distinct from '3'::jsonb
      or p_input->'manifest' is distinct from manifest
      or coalesce((p_input->>'expiresMs')::bigint,0)<=extract(epoch from clock_timestamp())*1000
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    perform set_config('synchronous_commit','on',true);
    if manifest->'scope'->>'scope_mode' in ('native_media_disposal','migrated_media_disposal')
      and manifest->'scope'->>'reviewed_at' is null then
      scope:=jsonb_populate_record(null::private.test_delete_scopes,manifest->'scope');
      scope.reviewed_at:=clock_timestamp();
      scope.review_sha256:=private.disposal_row_digest(jsonb_build_object(
        'observation',p_observation,'media',p_media,'request',p_request,'version',3,
        'actor',p_subject,'at',scope.reviewed_at,'closure',private.disposal_row_digest(manifest)));
      insert into private.test_delete_scopes select (scope).*;
      manifest:=jsonb_set(manifest,'{scope}',private.test_delete_scope_snapshot(scope));
    end if;
    manifest:=manifest||jsonb_build_object('confirmed_at',clock_timestamp(),'confirmation_version',3);
    insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,identity_manifest)
      values(p_request,p_subject,(manifest->>'scope_id')::uuid,p_observation,manifest->>'kind',p_media,manifest)
      returning id into parent_id;
    for child in select value from jsonb_array_elements(manifest->'media') loop
      child_request:=gen_random_uuid();
      insert into private.test_delete_jobs(request_id,auth_subject,scope_id,observation_id,target_kind,media_id,parent_job_id,identity_manifest)
        values(child_request,p_subject,(manifest->>'scope_id')::uuid,p_observation,'media_disposal_child',
          (child->>'media_id')::uuid,parent_id,jsonb_build_object('kind','media_disposal_child','version',4,
            'request_id',child_request,'keys',child->'keys','retired',child->'retirement'->'retired_key',
            'client_sync_id',child->'client_sync_id',
            'closure_sha256',private.disposal_row_digest(manifest),'survey_id',manifest->>'survey_id'));
    end loop;
    select * into strict j from private.test_delete_jobs where id=parent_id;
    perform private.media_disposal_preflight(j);
    return private.media_disposal_job_status(j);
  end if;
  select * into strict o from public.observations where id=p_observation;
  select count(*) filter(where m->>'media_type'='image'),count(*) filter(where m->>'media_type'='video')
    into photos,videos from jsonb_array_elements(manifest->'media') m;
  select count(*) filter(where k->>'object_class'='original'),count(*) filter(where k->>'object_class'='derivative')
    into original_count,displays from jsonb_array_elements(manifest->'media') m,jsonb_array_elements(m->'keys') k;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object(
    'observationId',o.id,'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),
    'observedAt',o.observed_at,'notes',case when p_media is null then o.notes end,
    'locationLabel',(select name from public.locations where id=o.location_id),
    'disposal',jsonb_build_object('originals',original_count,'retired',case when manifest->>'kind'='owner_preview_only' then 0 else photos+videos-original_count end,
      'displays',displays,'migrationEvidence',manifest->'migration'<>'null'::jsonb,'wholeObservation',p_media is null)
      ||case when manifest->>'kind'='owner_preview_only' then '{"previewOnly":true}'::jsonb else '{}'::jsonb end,
    'attachments',jsonb_build_object('photos',photos,'videos',videos,'bytes',0,'derivatives',displays,
      'history',jsonb_array_length(manifest->'dependent_rows'),'delivery',0)));
exception when no_data_found or too_many_rows or foreign_key_violation or unique_violation then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;

create or replace function private.media_disposal_step(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_parent uuid,p_action text,p_child uuid,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype; c private.test_delete_jobs%rowtype; obj jsonb;
  now_at timestamptz:=clock_timestamp(); checked timestamptz; issued private.media_disposal_claims%rowtype;
  drain private.media_disposal_drain_receipts%rowtype; attempt_nr integer; raw_claim text;
  expected jsonb;
begin
  perform private.test_delete_assert_caller();
  perform set_config('synchronous_commit','on',true);
  select * into strict j from private.test_delete_jobs where id=p_parent and auth_subject=p_subject for update nowait;
  perform private.media_disposal_owner(j,p_binding,p_session,p_expires,p_action='read');
  if p_action='read' then return private.media_disposal_job_status(j); end if;
  if j.state<>'active' then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  if exists(select 1 from jsonb_array_elements(j.identity_manifest->'media') v
    where v->'retirement'<>'null'::jsonb and (
      private.media_disposal_catalog(v->'retirement'->'retired_key'->>'bucket',v->'retirement'->'retired_key'->>'path') is not null
      or not exists(select 1 from private.original_retirements r where r.id=(v->'retirement'->>'id')::uuid
        and private.disposal_row_digest(to_jsonb(r))=v->'retirement'->>'digest')
      or exists(select 1 from private.original_retirement_events where operation_id=(v->'retirement'->>'id')::uuid
        and event='reappeared'))) then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;

  if p_action='begin' then
    perform private.media_disposal_preflight(j);
    if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) v where v->>'event'='started') then
      foreach raw_claim in array array(select jsonb_array_elements_text(j.identity_manifest->'required_types')) loop
        if private.disposal_assert_admission(raw_claim,p_input->'disposalConfig',p_input->'allowOwner'='true'::jsonb)::text
          is distinct from j.identity_manifest->>'authority_generation' then
          raise exception 'disposal_unavailable' using errcode='42501';
        end if;
      end loop;
      if exists(select 1 from private.test_delete_jobs ch,jsonb_array_elements(ch.identity_manifest->'keys') k
        where ch.parent_job_id=j.id and (
          private.media_disposal_catalog(k->>'bucket',k->>'path') is distinct from k->'catalog'
          or ((j.target_kind<>'owner_preview_only' or k->>'upload_generation'<>'2')
            and not exists(select 1 from private.media_disposal_drain_receipts d
            where d.operation_id=(k->>'drain_operation')::uuid and (d.bucket,d.path)=(k->>'bucket',k->>'path')
              and d.after_attempt=0 and d.catalog_identity=k->'catalog' and d.verified_at<=now_at and d.valid_until>now_at))))
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
      update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||
        jsonb_build_array(jsonb_build_object('event','started','at',now_at)) where id=j.id;
    end if;
    return jsonb_build_object('state','started');
  end if;
  if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) v where v->>'event'='started') then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  if p_action='finalize' then
    if exists(select 1 from private.test_delete_jobs ch,jsonb_array_elements(ch.identity_manifest->'keys') k
      where ch.parent_job_id=j.id and (
        private.media_disposal_catalog(k->>'bucket',k->>'path') is not null
        or not exists(select 1 from jsonb_array_elements(ch.cleanup_evidence) e
          where e->>'event'='absent' and (e->>'bucket',e->>'path')=(k->>'bucket',k->>'path')
            and (e->>'at')::timestamptz>now_at-interval '2 minutes')))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    checked:=private.media_disposal_apply(j);
    return jsonb_build_object('state','done','checkedAt',checked);
  end if;
  select * into strict c from private.test_delete_jobs where id=p_child and parent_job_id=j.id
    and target_kind='media_disposal_child' and state='active' for update nowait;
  select k into strict obj from jsonb_array_elements(c.identity_manifest->'keys') k
    where (k->>'bucket',k->>'path')=(p_input->>'bucket',p_input->>'path');
  select * into issued from private.media_disposal_claims
    where job_id=j.id and child_job_id=c.id and (bucket,path)=(obj->>'bucket',obj->>'path') order by attempt desc limit 1;
  expected:=private.media_disposal_catalog(obj->>'bucket',obj->>'path');
  if p_action='absent' then
    if expected is not null or issued.attempt is null or p_input->>'proof'<>'authorized_storage_get'
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||
      jsonb_build_array(jsonb_build_object('event','absent','at',now_at,'bucket',obj->>'bucket','path',obj->>'path','attempt',issued.attempt))
      where id=c.id;
    return jsonb_build_object('state','absent');
  end if;
  raw_claim:=p_input->>'claim';
  if p_action<>'claim' or raw_claim is null or raw_claim !~
      '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or p_input->>'sha256' is distinct from obj->>'sha256'
    or expected is distinct from obj->'catalog' or issued.valid_until>now_at
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  attempt_nr:=coalesce(issued.attempt,0)+1;
  -- Current previews have definitive terminal send evidence and a final registration fence.
  -- Legacy and non-preview objects retain their per-attempt reviewed drain requirements.
  if j.target_kind='owner_preview_only' and obj->>'upload_generation'='2' then
    drain.valid_until:=p_expires;
  else
    select * into strict drain from private.media_disposal_drain_receipts
    where operation_id=(obj->>'drain_operation')::uuid and (bucket,path)=(obj->>'bucket',obj->>'path')
      and catalog_identity=obj->'catalog' and after_attempt=attempt_nr-1 and verified_at<=now_at
      and (issued.valid_until is null or verified_at>=issued.valid_until) and valid_until>now_at;
  end if;
  insert into private.media_disposal_claims(job_id,child_job_id,bucket,path,attempt,claim_sha256,catalog_identity,
    byte_sha256,binding,session_id,auth_expires_at,valid_until)
    values(j.id,c.id,obj->>'bucket',obj->>'path',attempt_nr,
      encode(extensions.digest(convert_to(raw_claim,'UTF8'),'sha256'),'hex'),expected,
      obj->>'sha256',p_binding,p_session,p_expires,least(now_at+interval '15 seconds',p_expires,drain.valid_until));
  return jsonb_build_object('state','claimed');
exception when no_data_found or too_many_rows or foreign_key_violation or unique_violation then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;

create or replace function private.media_disposal_job_status(p_job private.test_delete_jobs)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare children jsonb; last_checked text; valid boolean;
begin
  select coalesce(jsonb_agg(jsonb_build_object('jobId',j.id,'mediaId',j.media_id,
    'keys',j.identity_manifest->'keys','retired',j.identity_manifest->'retired') order by j.media_id),'[]'::jsonb)
    into children from private.test_delete_jobs j where j.parent_job_id=p_job.id;
  last_checked:=p_job.cleanup_evidence->-1->>'at';
  valid:=p_job.state='done' and p_job.cleanup_evidence->-1->>'result'='done'
    and p_job.cleanup_evidence->-1->>'closure_sha256'=private.disposal_row_digest(p_job.identity_manifest)
    and (select count(*) from private.test_delete_jobs j where j.parent_job_id=p_job.id)
      =jsonb_array_length(p_job.identity_manifest->'media')
    and not exists(select 1 from private.test_delete_jobs j where j.parent_job_id=p_job.id and (
      j.state<>'done' or exists(select 1 from public.media_assets where id=j.media_id)
      or exists(select 1 from jsonb_array_elements(j.identity_manifest->'keys') k
        where private.media_disposal_catalog(k->>'bucket',k->>'path') is not null)
      or not exists(select 1 from private.media_disposal_tombstones t where t.target_kind='media' and t.target_id=j.media_id
        and t.job_id=j.id and t.closure_sha256=private.disposal_row_digest(j.identity_manifest))))
    and (p_job.target_kind<>'owner_preview_only' or p_job.identity_manifest->'preview_sources'=
      private.owner_preview_disposal_sources(p_job.observation_id,p_job.media_id))
    and (p_job.media_id is not null or ((case when p_job.target_kind='owner_preview_only' then
      exists(select 1 from public.observations where id=p_job.observation_id and archived_at is not null)
      else not exists(select 1 from public.observations where id=p_job.observation_id) end)
      and exists(select 1 from private.media_disposal_tombstones t where t.target_kind='observation'
        and t.target_id=p_job.observation_id and t.job_id=p_job.id
        and t.closure_sha256=private.disposal_row_digest(p_job.identity_manifest))));
  return jsonb_build_object('jobId',p_job.id,'requestId',p_job.request_id,'kind',p_job.target_kind,
    'state',case when p_job.state='active' then 'active' when valid then 'done' else 'unexplained_missing' end,
    'started',exists(select 1 from jsonb_array_elements(p_job.cleanup_evidence) v where v->>'event'='started'),
    'stopped',exists(select 1 from private.migrated_disposal_stops where observation_id=p_job.observation_id),
    'lastConfirmedAt',case when p_job.state='done' then last_checked end,'children',children,
    'priorKeys',(select coalesce(jsonb_agg(k),'[]'::jsonb) from jsonb_array_elements(p_job.identity_manifest->'prior_jobs') prior,
      jsonb_array_elements(prior->'keys') k));
end $$;

create or replace function private.test_delete_assert_unfenced(p_observation uuid) returns void
language plpgsql volatile security definer set search_path='' as $$
begin
  -- A pre-fence Repeatable Read snapshot cannot see a newly committed job or
  -- tombstone. Never permit a writer to rely on that stale snapshot.
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  perform 1 from public.observations where id=p_observation for share nowait;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=p_observation)
    or exists(select 1 from private.test_delete_jobs where private.media_disposal_is_parent(target_kind)
      and observation_id=p_observation and ((state='active' and target_kind<>'owner_preview_only') or media_id is null))
    or exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=p_observation) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
end $$;

create or replace function private.test_delete_observation_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' and private.media_disposal_consume('live',tg_relid,tg_op,to_jsonb(old),null) then
    return old;
  end if;
  if tg_op='UPDATE' and old.archived_at is null and new.archived_at is not null
    and (to_jsonb(old)-array['archived_at','updated_at'])=(to_jsonb(new)-array['archived_at','updated_at'])
    and exists(select 1 from private.test_delete_jobs where target_kind='owner_preview_only' and state='active'
      and media_id is null and observation_id=old.id and executor_backend=pg_backend_pid()
      and executor_xid=pg_current_xact_id_if_assigned()) then return new; end if;
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where observation_id=old.id
    and private.media_disposal_is_parent(target_kind) and state='active') then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  if tg_op='DELETE' then
    perform private.test_delete_assert_caller();
    select * into strict j from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=old.id;
    if j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
      or j.executor_xid is distinct from pg_current_xact_id()
      or j.identity_manifest->>'observation_sha256' is distinct from
        encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select private.test_delete_scope_snapshot(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
      or not exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=old.id) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    return old;
  end if;
  -- created_at is the DB receipt time used by positive scope, not observed_at.
  -- Reject supplied back/future dates; never rewrite existing rows or capture
  -- instants. Ordinary INSERT's existing default is transaction_timestamp().
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  if (tg_op='INSERT' and new.created_at is distinct from transaction_timestamp()) then
    raise exception 'observation_creation_time_server_owned' using errcode='42501';
  end if;
  if tg_op='UPDATE' and new.created_at is distinct from old.created_at then
    raise exception 'observation_creation_time_immutable' using errcode='42501';
  end if;
  if tg_op='UPDATE' and exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and observation_id=old.id) then
    raise exception 'test_delete_fenced' using errcode='42501'; end if;
  if exists(select 1 from private.test_delete_jobs where target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation') and (observation_id=new.id
      or identity_manifest->>'client_sync_id'=new.client_sync_id::text))
    or exists(select 1 from private.test_delete_tombstones
      where (id_kind='observation' and target_id=new.id)
      or (id_kind='client_sync' and target_id=new.client_sync_id)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  return new;
end $$;

create or replace function private.media_disposal_apply(p_job private.test_delete_jobs)
returns timestamptz language plpgsql volatile security invoker set search_path='' as $$
declare manifest jsonb:=p_job.identity_manifest; entries jsonb:=manifest->'rows'; e jsonb; rows_changed integer;
  whole boolean:=p_job.media_id is null; target uuid:=p_job.observation_id; checked timestamptz;
  child private.test_delete_jobs%rowtype; key jsonb; media uuid;
begin
  perform private.test_delete_assert_caller();
  if p_job.target_kind='owner_preview_only' then
    return private.owner_preview_disposal_apply(p_job);
  end if;
  if p_job.state<>'active' or not private.media_disposal_is_parent(p_job.target_kind)
    or entries is distinct from private.media_disposal_rows(target,manifest)
    or exists(select 1 from pg_constraint where contype='f' and confdeltype not in ('a','r')
      and confrelid in (select (r->>'table')::regclass from jsonb_array_elements(entries) r
        where r->'after'='null'::jsonb))
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;

  update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id()
    where id=p_job.id;
  insert into private.media_disposal_row_permissions(backend,transaction_id,job_id,relation,operation,
    row_key,old_digest,after_values)
    select pg_backend_pid(),pg_current_xact_id(),p_job.id,(r->>'table')::regclass,
      case when r->'after'='null'::jsonb then 'DELETE' else 'UPDATE' end,
      r->'key',r->>'sha256',nullif(r->'after','null'::jsonb)
    from jsonb_array_elements(entries) r;

  for child in select * from private.test_delete_jobs where parent_job_id=p_job.id order by media_id loop
    if child.target_kind<>'media_disposal_child' or child.state<>'active'
      or child.scope_id<>p_job.scope_id or child.auth_subject<>p_job.auth_subject or child.observation_id<>target
      or child.identity_manifest->>'closure_sha256' is distinct from private.disposal_row_digest(manifest)
      or not exists(select 1 from jsonb_array_elements(manifest->'media') m
        where m->>'media_id'=child.media_id::text and m->'keys'=child.identity_manifest->'keys')
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    insert into private.media_disposal_tombstones values(child.media_id,'media',child.id,
      private.disposal_row_digest(child.identity_manifest));
    insert into private.test_delete_tombstones values(p_job.auth_subject,'media',child.media_id);
    insert into private.test_delete_tombstones
      select p_job.auth_subject,t.kind,t.identifier
      from private.media_upload_reservations r join private.media_creator_attributions a on a.source_reservation_id=r.id
      cross join lateral (values ('operation',r.operation_id),('reservation',r.id)) t(kind,identifier)
      where a.media_asset_id=child.media_id and r.observation_id=target and r.state='finalized';
  end loop;
  if (select count(*) from private.test_delete_jobs where parent_job_id=p_job.id)<>jsonb_array_length(manifest->'media')
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  if whole then
    insert into private.media_disposal_tombstones values(target,'observation',p_job.id,private.disposal_row_digest(manifest));
    insert into private.test_delete_tombstones values(p_job.auth_subject,'observation',target);
    if manifest->>'client_sync_id' is not null then
      insert into private.test_delete_tombstones values(p_job.auth_subject,'client_sync',(manifest->>'client_sync_id')::uuid);
    end if;
  end if;

  for e in select value from jsonb_array_elements(entries) loop
    key:=e->'key';
    media:=(key->>'media_asset_id')::uuid;
    case e->>'table'
      when 'private.media_creator_attributions' then
        update private.media_creator_attributions set disposal_detached=true where live_media_asset_id=media;
      when 'private.protected_media_objects' then
        update private.protected_media_objects set disposal_detached=true where id=(key->>'id')::uuid and live_media_asset_id is not null;
      when 'private.original_retirements' then
        update private.original_retirements set disposal_media_detached=true,disposal_observation_detached=whole
          where id=(key->>'id')::uuid and (live_media_id is not null or (whole and live_observation_id is not null));
      when 'private.media_upload_receipts' then
        delete from private.media_upload_receipts where media_asset_id=media;
      when 'private.media_upload_reservations' then
        update private.media_upload_reservations set disposal_detached=true
          where id=(key->>'id')::uuid and live_observation_id=target;
      when 'public.media_derivatives' then
        delete from public.media_derivatives where media_asset_id=media and kind::text=key->>'kind'
          and profile_version=(key->>'profile_version')::smallint;
      when 'public.media_metadata_extractions' then
        delete from public.media_metadata_extractions where id=(key->>'id')::uuid;
      when 'public.media_assets' then
        delete from public.media_assets where id=(key->>'id')::uuid and observation_id=target;
      when 'public.place_change_events' then
        delete from public.place_change_events where id=(key->>'id')::uuid and observation_id=target and survey_id is null;
      when 'public.observation_time_change_events' then
        delete from public.observation_time_change_events where id=(key->>'id')::uuid and observation_id=target;
      when 'public.observations' then
        delete from private.test_delete_candidates where observation_id=target and auth_subject=p_job.auth_subject;
        delete from public.observations where id=target;
      else raise exception 'disposal_unavailable' using errcode='42501';
    end case;
    get diagnostics rows_changed=row_count;
    if rows_changed<>1 or not exists(select 1 from private.media_disposal_row_permissions g
      where g.job_id=p_job.id and g.relation=(e->>'table')::regclass and g.row_key=e->'key'
        and g.live_checked=(e->>'live')::boolean and g.seal_checked=(e->>'seal')::boolean
        and g.immutable_checked=(e->>'immutable')::boolean
        and g.parent_reference_checked=(e->>'table' in ('private.media_creator_attributions','private.protected_media_objects','private.media_upload_reservations'))
        and g.media_reference_checked=(e->>'table' in ('private.media_creator_attributions','private.protected_media_objects','private.media_upload_reservations'))
        and g.reservation_checked=(e->>'table'='private.media_upload_reservations'))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  end loop;
  delete from private.media_disposal_row_permissions where job_id=p_job.id;
  get diagnostics rows_changed=row_count;
  if rows_changed<>jsonb_array_length(entries)
    or exists(select 1 from public.media_assets m, jsonb_array_elements(manifest->'media') item
      where m.id=(item->>'media_id')::uuid)
    or (whole and (exists(select 1 from public.observations where id=target)
      or not exists(select 1 from private.test_delete_parent_provenance where job_id=p_job.id
        and parent_kind='survey' and parent_id=(manifest->>'survey_id')::uuid)))
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  checked:=clock_timestamp();
  update private.test_delete_jobs set state='done',cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked)) where parent_job_id=p_job.id;
  update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null,cleanup_evidence=cleanup_evidence||
    jsonb_build_array(jsonb_build_object('result','done','at',checked,'closure_sha256',private.disposal_row_digest(manifest)))
    where id=p_job.id;
  return checked;
end $$;

commit;
