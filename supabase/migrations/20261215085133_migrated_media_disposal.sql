begin;

-- Preserve historical identifiers and the historical derivative tuple. Only
-- live references participate in the FK checks after a typed disposal.
alter table private.media_creator_attributions
  add column disposal_detached boolean not null default false,
  add column live_media_asset_id uuid generated always as
    (case when not disposal_detached then media_asset_id end) stored,
  add constraint media_creator_attributions_live_media_fk
    foreign key (live_media_asset_id) references public.media_assets(id) on delete restrict,
  drop constraint media_creator_attributions_media_asset_id_fkey;
alter table private.protected_media_objects
  add column disposal_detached boolean not null default false,
  add column live_media_asset_id uuid generated always as
    (case when not disposal_detached then media_asset_id end) stored,
  add constraint protected_media_objects_live_media_fk
    foreign key (live_media_asset_id) references public.media_assets(id) on delete restrict,
  add constraint protected_media_objects_live_derivative_fk
    foreign key (live_media_asset_id,derivative_kind,profile_version)
    references public.media_derivatives(media_asset_id,kind,profile_version) on delete restrict,
  drop constraint protected_media_objects_media_asset_id_fkey,
  drop constraint protected_media_objects_derivative_fk;
alter table private.original_retirements
  add column disposal_media_detached boolean not null default false,
  add column disposal_observation_detached boolean not null default false,
  add column live_media_id uuid generated always as
    (case when not disposal_media_detached then media_id end) stored,
  add column live_observation_id uuid generated always as
    (case when not disposal_observation_detached then observation_id end) stored,
  add constraint original_retirements_live_shape
    check (not disposal_observation_detached or disposal_media_detached),
  add constraint original_retirements_live_media_fk
    foreign key (live_media_id) references public.media_assets(id) on delete restrict,
  add constraint original_retirements_live_observation_fk
    foreign key (live_observation_id) references public.observations(id) on delete restrict,
  drop constraint original_retirements_media_id_fkey,
  drop constraint original_retirements_observation_id_fkey;
-- Native creator attribution retains its source reservation FK. Keep the
-- finalized reservation and separate only its reference to a live observation.
alter table private.media_upload_reservations
  add column disposal_detached boolean not null default false,
  add column live_observation_id uuid generated always as
    (case when not disposal_detached then observation_id end) stored,
  add constraint media_upload_reservations_live_observation_fk
    foreign key (live_observation_id) references public.observations(id) on delete restrict,
  drop constraint media_upload_reservations_observation_id_fkey;

create table private.media_disposal_row_permissions (
  backend integer not null,
  transaction_id xid8 not null,
  job_id uuid not null references private.test_delete_jobs(id),
  relation regclass not null,
  operation text not null check (operation in ('DELETE','UPDATE')),
  row_key jsonb not null,
  old_digest text not null,
  after_values jsonb,
  live_checked boolean not null default false,
  seal_checked boolean not null default false,
  immutable_checked boolean not null default false,
  parent_reference_checked boolean not null default false,
  media_reference_checked boolean not null default false,
  reservation_checked boolean not null default false,
  primary key (backend,transaction_id,relation,row_key)
);
alter table private.media_disposal_row_permissions enable row level security;
revoke all on private.media_disposal_row_permissions
  from public,anon,authenticated,service_role,test_delete_server;

-- Storage and the finalizer use distinct capabilities. A Storage claim is
-- durable across the transaction boundary and cannot grant a DB row permission.
create table private.media_disposal_claims (
  job_id uuid not null references private.test_delete_jobs(id),
  child_job_id uuid not null references private.test_delete_jobs(id),
  bucket text not null check (bucket in ('media','v2-media')),
  path text not null,
  attempt integer not null check (attempt>0),
  claim_sha256 text not null unique check (claim_sha256 ~ '^[0-9a-f]{64}$'),
  catalog_identity jsonb not null,
  byte_sha256 text not null check (byte_sha256 ~ '^[0-9a-f]{64}$'),
  binding jsonb not null,
  session_id uuid not null,
  auth_expires_at timestamptz not null,
  valid_until timestamptz not null,
  issued_at timestamptz not null default clock_timestamp(),
  primary key (job_id,bucket,path,attempt),
  check (valid_until<=auth_expires_at)
);
alter table private.media_disposal_claims enable row level security;
revoke all on private.media_disposal_claims
  from public,anon,authenticated,service_role,test_delete_server;
create trigger media_disposal_claims_immutable before update or delete or truncate
  on private.media_disposal_claims for each statement execute function private.reject_preservation_mutation();

-- An original-retirement receipt is evidence about its original locator.
-- Separate writer-drain evidence is attached to the exact object and intended
-- attempt, so the same evidence cannot release a derivative or a later attempt.
create table private.media_disposal_drain_receipts (
  bucket text not null check (bucket in ('media','v2-media')),
  path text not null,
  catalog_identity jsonb not null,
  operation_id uuid not null,
  after_attempt integer not null check (after_attempt>=0),
  verified_at timestamptz not null,
  valid_until timestamptz not null,
  evidence_reference text not null check (length(evidence_reference) between 1 and 512),
  primary key (operation_id,bucket,path,after_attempt),
  check (isfinite(verified_at) and isfinite(valid_until) and verified_at<valid_until)
);
alter table private.media_disposal_drain_receipts enable row level security;
revoke all on private.media_disposal_drain_receipts
  from public,anon,authenticated,service_role,test_delete_server;
create trigger media_disposal_drains_immutable before update or delete or truncate
  on private.media_disposal_drain_receipts for each statement execute function private.reject_preservation_mutation();

create function private.media_disposal_v4_row(p_relation regclass,p_row jsonb)
returns jsonb language sql immutable set search_path='' as $$
  select case
    when p_relation in ('private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass)
      then p_row-'live_media_asset_id'
    when p_relation='private.original_retirements'::regclass
      then p_row-array['live_media_id','live_observation_id']
    when p_relation='private.media_upload_reservations'::regclass then p_row-'live_observation_id'
    else p_row
  end
$$;

create function private.media_disposal_consume(p_boundary text,p_relation regclass,p_operation text,
  p_old jsonb,p_new jsonb,p_survey uuid default null)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare consumed boolean;
begin
  if not exists(select 1 from private.media_disposal_row_permissions
    where backend=pg_backend_pid() and transaction_id=pg_current_xact_id_if_assigned()) then return false; end if;
  perform private.test_delete_assert_caller();
  update private.media_disposal_row_permissions g set
    live_checked=g.live_checked or p_boundary='live',
    seal_checked=g.seal_checked or p_boundary='seal',
    immutable_checked=g.immutable_checked or p_boundary='immutable',
    parent_reference_checked=g.parent_reference_checked or p_boundary='parent_reference',
    media_reference_checked=g.media_reference_checked or p_boundary='media_reference',
    reservation_checked=g.reservation_checked or p_boundary='reservation'
  from private.test_delete_jobs j
  where g.backend=pg_backend_pid() and g.transaction_id=pg_current_xact_id()
    and g.relation=p_relation and g.operation=p_operation and p_old @> g.row_key
    and g.old_digest=private.disposal_row_digest(private.media_disposal_v4_row(p_relation,p_old))
    and g.after_values is not distinct from private.media_disposal_v4_row(p_relation,p_new)
    and j.id=g.job_id and j.state='active'
    and j.target_kind in ('migrated_media','retired_preview','mixed_observation')
    and j.executor_backend=g.backend and j.executor_xid=g.transaction_id
    and j.identity_manifest->'version'='4'::jsonb
    and (p_survey is null or j.identity_manifest->>'survey_id'=p_survey::text)
    and case p_boundary when 'live' then not g.live_checked when 'seal' then not g.seal_checked
      when 'immutable' then not g.immutable_checked
      when 'parent_reference' then not g.parent_reference_checked
      when 'media_reference' then not g.media_reference_checked
      when 'reservation' then not g.reservation_checked else false end
  returning true into consumed;
  return coalesce(consumed,false);
end $$;

create table private.media_disposal_tombstones (
  target_id uuid not null,
  target_kind text not null check (target_kind in ('observation','media')),
  job_id uuid not null references private.test_delete_jobs(id),
  closure_sha256 text not null check (closure_sha256 ~ '^[0-9a-f]{64}$'),
  primary key (target_kind,target_id)
);
alter table private.media_disposal_tombstones enable row level security;
revoke all on private.media_disposal_tombstones from public,anon,authenticated,service_role,test_delete_server;
create trigger media_disposal_tombstones_immutable before update or delete or truncate
  on private.media_disposal_tombstones for each statement execute function private.reject_preservation_mutation();

create function private.media_disposal_rows(p_observation uuid,p_manifest jsonb)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare child jsonb; entry record; result jsonb:='[]'::jsonb; media uuid; whole boolean;
begin
  whole:=p_manifest->>'media_id' is null;
  for child in select value from jsonb_array_elements(p_manifest->'media') loop
    media:=(child->>'media_id')::uuid;
    for entry in
      select 'public.media_assets'::regclass relation,to_jsonb(m) row_data,jsonb_build_object('id',m.id) row_key,
        null::jsonb patch,true live_boundary,false immutable_boundary,70 position
        from public.media_assets m where m.id=media and m.observation_id=p_observation
      union all select 'public.media_derivatives'::regclass,to_jsonb(d),
        jsonb_build_object('media_asset_id',d.media_asset_id,'kind',d.kind,'profile_version',d.profile_version),
        null,true,false,60 from public.media_derivatives d where d.media_asset_id=media
      union all select 'public.media_metadata_extractions'::regclass,to_jsonb(m),
        jsonb_build_object('id',m.id),null,true,false,65
        from public.media_metadata_extractions m where m.media_asset_id=media
      union all select 'private.media_creator_attributions'::regclass,to_jsonb(a),
        jsonb_build_object('media_asset_id',a.media_asset_id),
        jsonb_build_object('disposal_detached',true),false,true,10
        from private.media_creator_attributions a where a.live_media_asset_id=media
      union all select 'private.protected_media_objects'::regclass,to_jsonb(p),jsonb_build_object('id',p.id),
        jsonb_build_object('disposal_detached',true),true,true,15
        from private.protected_media_objects p where p.live_media_asset_id=media
      union all select 'private.original_retirements'::regclass,to_jsonb(r),jsonb_build_object('id',r.id),
        jsonb_build_object('disposal_media_detached',true,'disposal_observation_detached',whole),
        false,true,20 from private.original_retirements r where r.live_media_id=media
      union all select 'private.media_upload_receipts'::regclass,to_jsonb(r),jsonb_build_object('media_asset_id',r.media_asset_id),
        null,true,false,40 from private.media_upload_receipts r where r.media_asset_id=media
      order by position,row_key
    loop
      result:=result||jsonb_build_array(jsonb_build_object(
        'table',entry.relation::text,'key',entry.row_key,
        'sha256',private.disposal_row_digest(private.media_disposal_v4_row(entry.relation,entry.row_data)),
        'after',case when entry.patch is null then null else private.media_disposal_v4_row(entry.relation,entry.row_data)||entry.patch end,
        'live',entry.live_boundary,'immutable',entry.immutable_boundary,
        'seal',p_manifest->'migration'<>'null'::jsonb and entry.relation in
          ('public.media_assets'::regclass,'public.media_derivatives'::regclass,'public.media_metadata_extractions'::regclass,
           'private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass),
        'position',entry.position));
    end loop;
  end loop;
  if whole then
    for entry in
      select r.id,to_jsonb(r) row_data from private.media_upload_reservations r
      where r.live_observation_id=p_observation and r.state='finalized'
        and exists(select 1 from private.media_creator_attributions a
          where a.source_reservation_id=r.id and (p_manifest->'media' @> jsonb_build_array(jsonb_build_object('media_id',a.media_asset_id))
            or p_manifest->'prior_jobs' @> jsonb_build_array(jsonb_build_object('media_id',a.media_asset_id))))
    loop
      result:=result||jsonb_build_array(jsonb_build_object('table','private.media_upload_reservations',
        'key',jsonb_build_object('id',entry.id),
        'sha256',private.disposal_row_digest(private.media_disposal_v4_row('private.media_upload_reservations'::regclass,entry.row_data)),
        'after',private.media_disposal_v4_row('private.media_upload_reservations'::regclass,entry.row_data)||
          jsonb_build_object('disposal_detached',true),
        'live',true,'immutable',true,'seal',false,'position',25));
    end loop;
    for entry in
      select r.id,to_jsonb(r) row_data from private.original_retirements r
      join jsonb_array_elements(p_manifest->'prior_jobs') prior on (prior->>'media_id')::uuid=r.media_id
      where r.live_observation_id=p_observation and r.live_media_id is null
    loop
      result:=result||jsonb_build_array(jsonb_build_object('table','private.original_retirements',
        'key',jsonb_build_object('id',entry.id),
        'sha256',private.disposal_row_digest(private.media_disposal_v4_row('private.original_retirements'::regclass,entry.row_data)),
        'after',private.media_disposal_v4_row('private.original_retirements'::regclass,entry.row_data)||
          jsonb_build_object('disposal_observation_detached',true),
        'live',false,'immutable',true,'seal',false,'position',20));
    end loop;
    result:=result||jsonb_build_array(jsonb_build_object('table','public.observations','key',jsonb_build_object('id',p_observation),
      'sha256',p_manifest->>'observation_sha256','after',null,'live',true,'immutable',false,
      'seal',p_manifest->'migration'<>'null'::jsonb,'position',100));
    for child in select value from jsonb_array_elements(p_manifest->'dependent_rows') loop
      result:=result||jsonb_build_array(jsonb_build_object('table','public.'||(child->>'table'),
        'key',jsonb_build_object('id',child->'id'),'sha256',child->>'sha256',
        'after',null,'live',true,'immutable',false,'seal',p_manifest->'migration'<>'null'::jsonb,'position',90));
    end loop;
  end if;
  return (select jsonb_agg(e order by (e->>'position')::int,e->>'table',(e->'key')::text) from jsonb_array_elements(result) e);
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
  or (target_kind in ('migrated_media','retired_preview','mixed_observation','media_disposal_child')
    and ((target_kind='media_disposal_child' and media_id is not null and parent_job_id is not null)
      or (target_kind in ('migrated_media','retired_preview','mixed_observation') and parent_job_id is null))
    and coalesce(identity_manifest->'version'='4'::jsonb and identity_manifest->>'kind'=target_kind
      and identity_manifest->>'request_id'=request_id::text,false))
);
create unique index media_disposal_parent_active on private.test_delete_jobs(observation_id)
  where target_kind in ('migrated_media','retired_preview','mixed_observation') and state='active';
create unique index media_disposal_child_once on private.test_delete_jobs(media_id)
  where target_kind='media_disposal_child';

alter table private.test_delete_scopes drop constraint test_delete_scopes_lineage_check;
alter table private.test_delete_scopes add constraint test_delete_scopes_lineage_check check (
  lineage in ('official_operation','reviewed_legacy_T0')
  or (lineage='selected_m6_m7' and scope_mode in ('migrated_owner_observation','migrated_media_disposal'))
);
alter table private.test_delete_scopes drop constraint test_delete_scope_mode_shape;
alter table private.test_delete_scopes add constraint test_delete_scope_mode_shape check (
  (scope_mode='legacy_survey' and review_observation_id is null and account_revision is null
    and confirmation_version is null and confirmation_actor is null)
  or (review_observation_id is not null and account_revision is not null and account_revision>0
    and confirmation_actor is not null and confirmation_actor=auth_subject
    and stage='T0' and legacy_native_created_until is null
    and scientific_nonadoption_confirmed and external_use_review_complete
    and ((scope_mode='owner_observation' and lineage='official_operation' and confirmation_version is not distinct from 1)
      or (scope_mode='migrated_owner_observation' and lineage='selected_m6_m7' and confirmation_version is not distinct from 2)
      or (scope_mode='native_media_disposal' and lineage='official_operation' and confirmation_version is not distinct from 3)
      or (scope_mode='migrated_media_disposal' and lineage='selected_m6_m7' and confirmation_version is not distinct from 3)))
);
create unique index media_disposal_owner_scope on private.test_delete_scopes(review_observation_id)
  where scope_mode in ('native_media_disposal','migrated_media_disposal');

create or replace function private.test_delete_scope_snapshot(s private.test_delete_scopes) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object(
    'id',s.id,'auth_subject',s.auth_subject,'participant_id',s.participant_id,'survey_id',s.survey_id,
    'stage',s.stage,'created_from',s.created_from,'created_until',s.created_until,'lineage',s.lineage,
    'review_sha256',s.review_sha256,'reviewed_at',s.reviewed_at,
    'scientific_nonadoption_confirmed',s.scientific_nonadoption_confirmed,
    'external_use_review_complete',s.external_use_review_complete,
    'legacy_native_created_until',s.legacy_native_created_until,'enabled',s.enabled
  ) || case when s.scope_mode in ('owner_observation','migrated_owner_observation','native_media_disposal','migrated_media_disposal')
  then jsonb_build_object('scope_mode',s.scope_mode,'review_observation_id',s.review_observation_id,
    'account_revision',s.account_revision::text,'confirmation_version',s.confirmation_version,
    'confirmation_actor',s.confirmation_actor) else '{}'::jsonb end;
$$;

create or replace function private.test_delete_lock_scope_writer() returns trigger
language plpgsql volatile security invoker set search_path='' as $$
begin
  if tg_op='DELETE' then raise exception 'test_delete_scope_history_required' using errcode='42501'; end if;
  if tg_op='UPDATE' and
    ((new.id,new.auth_subject,new.participant_id,new.survey_id,new.scope_mode,new.review_observation_id)
       is distinct from
     (old.id,old.auth_subject,old.participant_id,old.survey_id,old.scope_mode,old.review_observation_id)
     or old.scope_mode in ('owner_observation','migrated_owner_observation','native_media_disposal','migrated_media_disposal'))
  then raise exception 'test_delete_scope_identity_immutable' using errcode='42501'; end if;
  perform 1 from public.surveys where id=new.survey_id for update nowait;
  return new;
end $$;

create or replace function private.disposal_v1_types(p_types text[])
returns boolean language sql immutable set search_path='' as $$
  select p_types is not null
    and p_types<@array['migrated_empty_observation','migrated_media','mixed_observation','retired_preview']
    and p_types=array(select distinct t collate "C" from unnest(p_types) t order by t collate "C")
$$;

create function private.media_disposal_catalog(p_bucket text,p_path text)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select jsonb_build_object('id',id,'version',version,'size',metadata->>'size','mime',metadata->>'mimetype')
  from storage.objects where bucket_id=p_bucket and name=p_path
$$;

create function private.media_disposal_is_parent(p_kind text)
returns boolean language sql immutable set search_path='' as $$
  select p_kind in ('migrated_media','retired_preview','mixed_observation')
$$;

-- The same predicate is used by the DB executor and by the Storage
-- transaction. Configuration controls new admission, not fixed-job recovery.
create function private.media_disposal_owner(p_job private.test_delete_jobs,p_binding jsonb,
  p_session uuid,p_expires timestamptz,p_read_only boolean default false)
returns uuid language plpgsql volatile security invoker set search_path='' as $$
declare actor uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype; survey uuid;
  membership_generation bigint;
begin
  actor:=private.test_delete_identity(p_job.auth_subject,p_expires,p_binding,p_session);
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

create function private.media_disposal_storage_authorized(p_old jsonb,p_survey uuid default null)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare hdr jsonb; claim text; c private.media_disposal_claims%rowtype;
  j private.test_delete_jobs%rowtype; child private.test_delete_jobs%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or session_user<>'supabase_storage_admin'
    or current_setting('role',true) is distinct from 'service_role'
    or coalesce(current_setting('storage.operation',true),'') not in ('storage.object.delete','object.delete')
  then return false; end if;
  hdr:=nullif(current_setting('request.headers',true),'')::jsonb;
  claim:=hdr->>'x-sfn-disposal-claim';
  if claim is null or claim !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or hdr ? 'x-sfn-retirement-claim' then return false; end if;
  select * into c from private.media_disposal_claims
    where claim_sha256=encode(extensions.digest(convert_to(claim,'UTF8'),'sha256'),'hex');
  if not found or c.bucket is distinct from p_old->>'bucket_id' or c.path is distinct from p_old->>'name'
    or c.catalog_identity is distinct from jsonb_build_object('id',p_old->'id','version',p_old->'version',
      'size',p_old->'metadata'->>'size','mime',p_old->'metadata'->>'mimetype')
    or exists(select 1 from private.original_retirements where bucket=c.bucket and path=c.path)
  then return false; end if;
  select * into strict j from private.test_delete_jobs where id=c.job_id and state='active' for update nowait;
  select * into strict child from private.test_delete_jobs
    where id=c.child_job_id and parent_job_id=j.id and target_kind='media_disposal_child' and state='active';
  perform private.media_disposal_owner(j,c.binding,c.session_id,c.auth_expires_at);
  return c.valid_until>clock_timestamp()
    and (p_survey is null or (j.identity_manifest->>'survey_id'=p_survey::text
      and j.identity_manifest->'migration'<>'null'::jsonb))
    and exists(select 1 from jsonb_array_elements(j.cleanup_evidence) e where e->>'event'='started')
    and exists(select 1 from jsonb_array_elements(child.identity_manifest->'keys') k
      where k->>'bucket'=c.bucket and k->>'path'=c.path
        and k->'catalog'=c.catalog_identity and k->>'sha256'=c.byte_sha256)
    and not exists(select 1 from private.media_disposal_claims later
      where later.job_id=c.job_id and later.bucket=c.bucket and later.path=c.path and later.attempt>c.attempt);
end $$;

create function private.media_disposal_storage_guard()
returns trigger language plpgsql security definer set search_path='' as $$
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

create trigger media_disposal_storage_guard before insert or update or delete on storage.objects
  for each row execute function private.media_disposal_storage_guard();

-- The historic M6 artifact is still the source of the observation and Media
-- attribution. Keep the M1 empty-target resolver unchanged.
create function private.media_disposal_migration(o public.observations,p_subject uuid,p_actor uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare e record; original jsonb; original_survey jsonb;
begin
  select c.operation_id cutover_id,c.cutover_at,c.readiness_id,r.manifest_digest_sha256,
    k.source_snapshot,k.byte_evidence,k.operation_id seal_id,k.approval_revision,s.operation_id marker_id,
    a.scope_digest_sha256 approval_sha256
  into strict e from private.legacy_survey_cutover_completions c
  join private.cutover_readiness_artifacts r
    on (r.id,r.survey_id,r.intended_program_id,r.manifest_digest_sha256)
      =(c.readiness_id,c.survey_id,c.program_id,c.manifest_digest_sha256)
  join private.m6_selected_seal_receipts k on (k.readiness_id,k.survey_id)=(r.id,c.survey_id)
  join private.media_cutover_target_registrations a
    on (a.survey_id,a.revision,a.intended_program_id)=(k.survey_id,k.approval_revision,c.program_id)
  join private.media_storage_seals s on s.survey_id=k.survey_id
  join private.m6_selected_seal_receipts marker on (marker.survey_id,marker.operation_id)=(s.survey_id,s.operation_id)
  join private.media_cutover_target_registrations ma
    on (ma.survey_id,ma.revision,ma.approval_audit_reference)
      =(marker.survey_id,marker.approval_revision,s.audit_reference)
  join public.surveys live on live.id=c.survey_id and live.site_id=a.site_id and live.program_id=c.program_id
  where c.survey_id=o.survey_id and c.from_authz_version=1 and c.to_authz_version=2
    and c.recorded_creator_participant_id=p_actor and c.cutover_at>=k.sealed_at and marker.sealed_at<=k.sealed_at
    and live.authz_version=2 and exists(select 1 from public.participants where id=p_actor and legacy_profile_id=p_subject);
  select x into strict original from jsonb_array_elements(e.source_snapshot->'observations') x
    where x->>'id'=o.id::text;
  select x into strict original_survey from jsonb_array_elements(e.source_snapshot->'surveys') x
    where x->>'id'=o.survey_id::text;
  if original->>'survey_id' is distinct from o.survey_id::text
    or original->>'client_sync_id' is distinct from o.client_sync_id::text
    or original->>'owner_id' is distinct from p_subject::text
    or original->>'observer_id' is distinct from p_subject::text
    or original->>'creator_participant_id' is distinct from p_actor::text
    or original->>'observation_visibility' is distinct from 'private'
    or original_survey->>'owner_id' is distinct from p_subject::text
    or original_survey->>'observer_id' is distinct from p_subject::text
    or original_survey->>'creator_participant_id' is distinct from p_actor::text
    or e.byte_evidence->>'execution_mode' is distinct from 'storage'
    or jsonb_typeof(e.byte_evidence->'results') is distinct from 'array'
    or jsonb_typeof(e.source_snapshot->'media_assets') is distinct from 'array'
    or jsonb_typeof(e.source_snapshot->'media_derivatives') is distinct from 'array'
    or exists(select 1 from jsonb_array_elements(e.source_snapshot->'observation_survey_change_events') x
      where x->>'observation_id'=o.id::text)
    or exists(select 1 from private.m6_selected_seal_receipts other
      where other.survey_id<>o.survey_id and other.source_snapshot->'observations'
        @> jsonb_build_array(jsonb_build_object('id',o.id))) then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('cutover_id',e.cutover_id,'cutover_at',e.cutover_at,
    'readiness_id',e.readiness_id,'seal_id',e.seal_id,'marker_id',e.marker_id,
    'manifest_sha256',e.manifest_digest_sha256,'approval_revision',e.approval_revision,
    'approval_sha256',e.approval_sha256,'observation_snapshot_sha256',private.disposal_row_digest(original));
end $$;

create function private.media_disposal_c_proof(m public.media_assets,p_subject uuid,p_actor uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare r private.original_retirements%rowtype; e private.original_retirement_events%rowtype;
  d private.original_retirement_drain_receipts%rowtype;
begin
  select * into r from private.original_retirements where media_id=m.id for share nowait;
  if not found then return null; end if;
  select * into strict e from private.original_retirement_events where operation_id=r.id and event='delete_started'
    order by attempt desc limit 1;
  select * into strict d from private.original_retirement_drain_receipts where operation_id=r.id;
  if r.live_media_id is distinct from m.id or r.live_observation_id is distinct from m.observation_id
    or r.subject<>p_subject or r.participant_id<>p_actor or r.state<>'server_original_retired'
    or (r.bucket,r.path) is distinct from (m.storage_bucket,m.storage_path)
    or r.manifest->>'media' is distinct from m.id::text
    or r.manifest->>'observation' is distinct from m.observation_id::text
    or r.manifest->>'sha256' is distinct from m.checksum_sha256
    or private.media_disposal_catalog(r.bucket,r.path) is not null
    or d.storage_identity is distinct from r.storage_identity
    or d.after_attempt<>e.attempt-1
    or d.evidence_reference is distinct from e.evidence->>'drain'
    or d.verified_at is distinct from (e.evidence->>'drainVerifiedAt')::timestamptz
    or d.valid_until is distinct from (e.evidence->>'drainValidUntil')::timestamptz
    or not exists(select 1 from private.original_retirement_events where operation_id=r.id and event='confirmed_absent'
      and evidence->>'evidence'='authorized_storage_get_and_catalogue_absent' and recorded_at>=e.recorded_at)
    or exists(select 1 from private.original_retirement_events where operation_id=r.id and event='reappeared')
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('id',r.id,'digest',private.disposal_row_digest(to_jsonb(r)),
    'retired_key',jsonb_build_object('bucket',r.bucket,'path',r.path),'displays',e.evidence->'displays',
    'display_manifest',r.manifest->'displays',
    'started_at',r.started_at,'lineage',r.manifest->>'lineage');
end $$;

create function private.media_disposal_fixed_keys(m public.media_assets,p_migration jsonb,p_retirement jsonb)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare receipt private.m6_selected_seal_receipts%rowtype; original jsonb; proof jsonb; o record;
  evidence jsonb; catalog jsonb; digest text; result jsonb:='[]'::jsonb; expected_size bigint;
  expected_mime text; drain_operation uuid; fenced_since timestamptz; native record;
begin
  if p_migration is not null then
    select * into strict receipt from private.m6_selected_seal_receipts
      where operation_id=(p_migration->>'seal_id')::uuid;
    select x into strict original from jsonb_array_elements(receipt.source_snapshot->'media_assets') x
      where x->>'id'=m.id::text;
    if original->>'observation_id' is distinct from m.observation_id::text
      or original->>'owner_id' is distinct from m.owner_id::text
      or original->>'storage_path' is distinct from m.storage_path
      or original->>'checksum_sha256' is distinct from m.checksum_sha256
      or m.storage_bucket<>'media'
      or p_retirement is not null and p_retirement->>'lineage'<>'legacy'
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  elsif (p_retirement is not null and p_retirement->>'lineage'<>'native') or m.storage_bucket<>'v2-media' then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  if p_migration is null and p_retirement is null then
    select r.operation_id,r.expires_at,r.id reservation_id,u.protected_object_id,u.protected_key_id
      into strict native
    from private.media_upload_receipts u join private.media_upload_reservations r on r.id=u.reservation_id
    join private.media_creator_attributions a on a.media_asset_id=u.media_asset_id and a.source_reservation_id=r.id
    where u.media_asset_id=m.id and a.source_kind='native_v2_reservation' and r.state='finalized'
      and r.operation_id=u.operation_id and r.auth_subject=m.owner_id and r.live_observation_id=m.observation_id
      and (r.storage_bucket,r.storage_path)=(m.storage_bucket,m.storage_path)
      and r.storage_path=m.owner_id::text||'/native-v2/'||r.id::text
      and (u.verified_sha256,u.verified_size_bytes,u.verified_mime_type)
        =(m.checksum_sha256,m.file_size_bytes,m.mime_type)
      and (r.expected_sha256,r.expected_size_bytes,r.expected_mime_type)
        =(u.verified_sha256,u.verified_size_bytes,u.verified_mime_type)
      and r.expires_at<=clock_timestamp()
      and not exists(select 1 from private.media_upload_resume_permits where reservation_id=r.id and expires_at>clock_timestamp())
    for share of u,r,a nowait;
    drain_operation:=native.operation_id;
    fenced_since:=native.expires_at;
  else
    drain_operation:=coalesce((p_retirement->>'id')::uuid,(p_migration->>'cutover_id')::uuid);
    fenced_since:=coalesce((p_retirement->>'started_at')::timestamptz,(p_migration->>'cutover_at')::timestamptz);
  end if;
  if (select count(*) from private.protected_media_objects po where po.live_media_asset_id=m.id)
     <>1+(select count(*) from public.media_derivatives where media_asset_id=m.id)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  for o in
    select po.id,po.object_class,po.derivative_kind,po.profile_version,k.id key_id,k.storage_bucket bucket,k.storage_path path,
      d.byte_size,d.mime_type,d.storage_path derivative_path
    from private.protected_media_objects po join private.protected_media_object_keys k on k.protected_media_object_id=po.id
    left join public.media_derivatives d on (d.media_asset_id,d.kind,d.profile_version)
      =(po.live_media_asset_id,po.derivative_kind,po.profile_version)
    where po.live_media_asset_id=m.id order by k.storage_bucket,k.storage_path
  loop
    if (select count(*) from private.protected_media_object_keys where protected_media_object_id=o.id)<>1
      or o.bucket<>m.storage_bucket
      or o.path !~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
      or o.path ~ '(^|/)\.{1,2}(/|$)'
      or (o.object_class='original' and o.path<>m.storage_path)
      or (o.object_class='derivative' and (o.path is distinct from o.derivative_path or o.path=m.storage_path))
      or exists(select 1 from public.media_assets a where a.id<>m.id and (a.storage_bucket,a.storage_path)=(o.bucket,o.path))
      or exists(select 1 from public.media_derivatives d where d.media_asset_id<>m.id and d.storage_path=o.path)
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    if p_migration is not null then
      select x into strict evidence from jsonb_array_elements(receipt.byte_evidence->'results') x
        where x->>'media_id'=m.id::text and (x->>'bucket',x->>'key')=(o.bucket,o.path)
          and x->>'object_class'=o.object_class;
      if o.object_class='original' and (evidence->>'status' is distinct from 'MATCH'
        or evidence->>'observed_sha256' is distinct from m.checksum_sha256)
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    end if;
    if o.object_class='original' and p_retirement is not null then continue; end if;
    if p_migration is null and p_retirement is null then
      if (o.object_class='original' and (o.id,o.key_id) is distinct from (native.protected_object_id,native.protected_key_id))
        or (o.object_class='derivative' and (
          o.profile_version<>1 or o.mime_type<>'image/webp'
          or o.derivative_kind::text<>case when m.media_type='video' then 'poster' else 'thumbnail' end
          or o.path<>m.owner_id::text||'/observations/'||m.observation_id::text||'/derived/'||m.id::text
            ||'/v1/'||o.derivative_kind::text||'.webp'))
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    end if;
    catalog:=private.media_disposal_catalog(o.bucket,o.path);
    expected_size:=case when o.object_class='original' then m.file_size_bytes else o.byte_size end;
    expected_mime:=case when o.object_class='original' then m.mime_type else o.mime_type end;
    digest:=case when o.object_class='original' then m.checksum_sha256
      when p_retirement is not null then p_retirement->'displays'->>o.derivative_kind::text
      when p_migration is null then (select user_metadata->>'sha256' from storage.objects
        where bucket_id=o.bucket and name=o.path)
      when evidence->>'status'='MATCH' then evidence->>'observed_sha256' end;
    if p_retirement is not null and not exists(select 1 from jsonb_array_elements(p_retirement->'display_manifest') d
      where (d->>'bucket',d->>'path',d->>'kind')=(o.bucket,o.path,o.derivative_kind::text)
        and d->>'size'=expected_size::text
        and (d->'identity'->>'id',d->'identity'->>'version')=(catalog->>'id',catalog->>'version'))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    if catalog is null or catalog->>'version' is null
      or catalog->>'size' is distinct from expected_size::text
      or catalog->>'mime' is distinct from expected_mime
      or digest is null or digest !~ '^[0-9a-f]{64}$'
      or not exists(select 1 from private.media_disposal_drain_receipts d
        where d.operation_id=drain_operation and (d.bucket,d.path)=(o.bucket,o.path) and d.after_attempt=0
          and d.catalog_identity=catalog and d.verified_at>=fenced_since and d.verified_at<=clock_timestamp()
          and d.valid_until>clock_timestamp()) then
      raise exception 'disposal_unavailable' using errcode='42501';
    end if;
    result:=result||jsonb_build_array(jsonb_build_object('bucket',o.bucket,'path',o.path,'size',expected_size,
      'mime',expected_mime,'sha256',digest,'catalog',catalog,'drain_operation',drain_operation,
      'object_class',o.object_class));
  end loop;
  if jsonb_array_length(result)<>(select count(*) from private.protected_media_objects where live_media_asset_id=m.id)
    -(case when p_retirement is null then 0 else 1 end) or result='[]'::jsonb then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  if p_migration is null and p_retirement is null and jsonb_array_length(result)<>2 then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  return result;
end $$;

create function private.media_disposal_target(p_subject uuid,p_actor uuid,p_observation uuid,p_media uuid,
  p_request uuid,p_config jsonb,p_gate boolean)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare o public.observations%rowtype; s public.surveys%rowtype; m public.media_assets%rowtype;
  account private.test_delete_owner_accounts%rowtype; scope private.test_delete_scopes%rowtype;
  review private.migrated_disposal_scope_reviews%rowtype; migration jsonb; retirement jsonb;
  keys jsonb; children jsonb:='[]'::jsonb; required text[]:='{}'; kind text; generation bigint;
  histories jsonb; refs jsonb:='[]'::jsonb; existing_retirement private.original_retirements%rowtype;
  membership_generation bigint;
  current_attribution private.media_creator_attributions%rowtype; reservation private.media_upload_reservations%rowtype;
  prior_job private.test_delete_jobs%rowtype; prior_scope uuid; prior_child private.test_delete_jobs%rowtype;
  prior_jobs jsonb:='[]'::jsonb;
  native_with_original boolean:=false; has_retirement boolean:=false;
begin
  select * into strict o from public.observations where id=p_observation for update nowait;
  select * into strict s from public.surveys where id=o.survey_id for update nowait;
  membership_generation:=private.test_delete_closed_membership(s.id,p_subject,p_actor);
  select * into strict account from private.test_delete_owner_accounts
    where auth_subject=p_subject and participant_id=p_actor and enabled and mode='owner_observation' for share nowait;
  if p_request is null or o.owner_id is distinct from p_subject or o.observer_id is distinct from p_subject
    or o.creator_participant_id is distinct from p_actor or o.observation_visibility<>'private'
    or exists(select 1 from private.migrated_disposal_stops where observation_id=o.id)
    or exists(select 1 from private.owner_preview_sources where observation_id=o.id)
    or exists(select 1 from public.session_memberships where survey_id=s.id and participant_id<>p_actor)
    or exists(select 1 from public.observation_survey_change_events where observation_id=o.id)
    or exists(select 1 from public.v1_archive_state_events where observation_id=o.id)
    or not exists(select 1 from public.sites where id=s.site_id and archived_at is null for share nowait)
    or not exists(select 1 from public.programs where id=s.program_id and archived_at is null for share nowait)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;

  for prior_job in select * from private.test_delete_jobs where observation_id=o.id and parent_job_id is null
    order by created_at,id for share nowait loop
    if not private.media_disposal_is_parent(prior_job.target_kind) or prior_job.state<>'done'
      or prior_job.media_id is null or prior_job.media_id is not distinct from p_media
      or prior_job.auth_subject<>p_subject or prior_job.identity_manifest->>'creator_participant_id'<>p_actor::text
      or prior_job.identity_manifest->>'survey_id'<>s.id::text
      or (prior_scope is not null and prior_scope<>prior_job.scope_id)
      or private.media_disposal_job_status(prior_job)->>'state' is distinct from 'done'
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    select * into strict prior_child from private.test_delete_jobs where parent_job_id=prior_job.id and media_id=prior_job.media_id;
    if not exists(select 1 from private.original_retirements r where r.media_id=prior_job.media_id and r.live_media_id is null
      and r.live_observation_id=o.id and r.state='server_original_retired'
      and private.media_disposal_catalog(r.bucket,r.path) is null
      and prior_child.identity_manifest->'retired'=jsonb_build_object('bucket',r.bucket,'path',r.path))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    prior_scope:=prior_job.scope_id;
    prior_jobs:=prior_jobs||jsonb_build_array(jsonb_build_object('job_id',prior_job.id,'media_id',prior_job.media_id,
      'closure_sha256',private.disposal_row_digest(prior_job.identity_manifest),
      'keys',prior_child.identity_manifest->'keys'||jsonb_build_array(prior_child.identity_manifest->'retired')));
  end loop;
  if prior_jobs<>'[]'::jsonb then required:=array['retired_preview']; end if;

  if exists(select 1 from private.legacy_survey_cutover_completions where survey_id=s.id) then
    migration:=private.media_disposal_migration(o,p_subject,p_actor);
    required:=array_append(required,'migrated_media');
    if exists(select 1 from private.m6_selected_seal_receipts k,
      jsonb_array_elements(k.source_snapshot->'media_assets') prior
      where k.operation_id=(migration->>'seal_id')::uuid and prior->>'observation_id'=o.id::text
        and not exists(select 1 from public.media_assets where id=(prior->>'id')::uuid and observation_id=o.id)
        and not exists(select 1 from jsonb_array_elements(prior_jobs) j where j->>'media_id'=prior->>'id'))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  elsif s.ended_at is not null or o.archived_at is not null
    or not exists(select 1 from private.official_survey_create_operations op where op.survey_id=s.id
      and op.creator_participant_id=p_actor and op.site_id=s.site_id and op.program_id=s.program_id
      and op.created_at<=o.created_at)
    or exists(select 1 from private.media_storage_seals where survey_id=s.id)
    or exists(select 1 from private.media_cutover_target_registrations where survey_id=s.id)
    or exists(select 1 from private.cutover_readiness_artifacts where survey_id=s.id)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;

  select * into scope from private.test_delete_scopes where survey_id=s.id and scope_mode='legacy_survey' for share nowait;
  if found then
    if exists(select 1 from private.test_delete_scopes where survey_id=s.id and scope_mode='legacy_survey' and id<>scope.id)
      or (prior_scope is not null and prior_scope<>scope.id)
      or scope.auth_subject<>p_subject or scope.participant_id<>p_actor or scope.stage<>'T0' or not scope.enabled
      or not scope.scientific_nonadoption_confirmed or not scope.external_use_review_complete
      or o.created_at<scope.created_from or o.created_at>=scope.created_until
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    if migration is not null then
      select * into strict review from private.migrated_disposal_scope_reviews where scope_id=scope.id for share nowait;
      if review.cutover_operation::text is distinct from migration->>'cutover_id'
        or review.valid_until<=clock_timestamp()
        or review.scope_sha256<>private.disposal_row_digest(private.test_delete_scope_snapshot(scope))
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    elsif not private.test_delete_ui_scope(p_subject,p_actor,scope.id,s.id) then
      raise exception 'disposal_unavailable' using errcode='42501';
    end if;
  elsif prior_scope is not null then
    select * into strict scope from private.test_delete_scopes where id=prior_scope
      and scope_mode in ('native_media_disposal','migrated_media_disposal')
      and survey_id=s.id and auth_subject=p_subject and participant_id=p_actor
      and review_observation_id=o.id and account_revision=account.revision and enabled
      and scientific_nonadoption_confirmed and external_use_review_complete for share nowait;
  else
    if exists(select 1 from private.test_delete_scopes where review_observation_id=o.id)
      then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    scope.id:=p_request;
    scope.auth_subject:=p_subject;
    scope.participant_id:=p_actor;
    scope.survey_id:=s.id;
    scope.stage:='T0';
    scope.created_from:=o.created_at;
    scope.created_until:=o.created_at+interval '1 microsecond';
    scope.lineage:=case when migration is null then 'official_operation' else 'selected_m6_m7' end;
    scope.scientific_nonadoption_confirmed:=true;
    scope.external_use_review_complete:=true;
    scope.enabled:=true;
    scope.scope_mode:=case when migration is null then 'native_media_disposal' else 'migrated_media_disposal' end;
    scope.review_observation_id:=o.id;
    scope.account_revision:=account.revision;
    scope.confirmation_actor:=p_subject;
    scope.confirmation_version:=3;
  end if;

  for existing_retirement in select * from private.original_retirements where observation_id=o.id for share nowait loop
    has_retirement:=true;
    if existing_retirement.state<>'server_original_retired'
      or existing_retirement.survey_id<>s.id or existing_retirement.subject<>p_subject
      or existing_retirement.participant_id<>p_actor
      or (existing_retirement.live_media_id is null and not exists(
        select 1 from jsonb_array_elements(prior_jobs) prior where prior->>'media_id'=existing_retirement.media_id::text))
      or private.media_disposal_catalog(existing_retirement.bucket,existing_retirement.path) is not null
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  end loop;
  for m in select * from public.media_assets where observation_id=o.id and (p_media is null or id=p_media)
    order by id for update nowait loop
    if m.owner_id<>p_subject or m.upload_status<>'uploaded' or m.media_role<>'original'
      or m.archived_at is not null or m.media_type not in ('image','video')
      or m.source_media_asset_id is not null
      or exists(select 1 from public.media_assets where source_media_asset_id=m.id)
      or exists(select 1 from private.media_original_release_events where media_asset_id=m.id)
      or exists(select 1 from private.media_delivery_preparations where media_asset_id=m.id)
      or exists(select 1 from public.media_metadata_extractions where media_asset_id=m.id and owner_id<>p_subject)
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    select * into strict current_attribution from private.media_creator_attributions where live_media_asset_id=m.id;
    if current_attribution.participant_id<>p_actor
      or (migration is not null and current_attribution.source_kind<>'legacy_owner_mapping')
      or (migration is null and current_attribution.source_kind<>'native_v2_reservation')
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    retirement:=private.media_disposal_c_proof(m,p_subject,p_actor);
    if p_media is not null and retirement is null then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    if migration is null and retirement is null then
      if not has_retirement then raise exception 'disposal_unavailable' using errcode='42501'; end if;
      native_with_original:=true;
    end if;
    if retirement is not null and not ('retired_preview'=any(required)) then
      required:=array_append(required,'retired_preview');
    end if;
    keys:=private.media_disposal_fixed_keys(m,migration,retirement);
    children:=children||jsonb_build_array(jsonb_build_object('media_id',m.id,'media_type',m.media_type,'client_sync_id',m.client_sync_id,
      'sha256',private.disposal_row_digest(to_jsonb(m)),'keys',keys,'retirement',retirement));
  end loop;
  if (children='[]'::jsonb and (prior_jobs='[]'::jsonb or p_media is not null)) or required='{}'::text[]
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  if cardinality(required)>1 or native_with_original then required:=array_append(required,'mixed_observation'); end if;
  foreach kind in array required loop
    generation:=private.disposal_assert_admission(kind,p_config,p_gate);
  end loop;
  kind:=required[cardinality(required)];
  if p_media is null then
    for existing_retirement in select * from private.original_retirements where observation_id=o.id loop
      refs:=refs||jsonb_build_array(jsonb_build_object('dependent_rows',jsonb_build_array(jsonb_build_object(
        'table','private.original_retirements','key',jsonb_build_object('id',existing_retirement.id),
        'sha256',private.disposal_row_digest(to_jsonb(existing_retirement))))));
    end loop;
    -- Existing selector checks every non-Media FK against its allowlist.
    for m in select * from public.media_assets where observation_id=o.id loop
      refs:=refs||jsonb_build_array(jsonb_build_object('dependent_rows',jsonb_build_array(jsonb_build_object(
        'table','public.media_assets','key',jsonb_build_object('id',m.id),
        'sha256',private.disposal_row_digest(to_jsonb(m))))));
    end loop;
    for reservation in select r.* from private.media_upload_reservations r
      where r.live_observation_id=o.id and r.state='finalized'
        and exists(select 1 from private.media_creator_attributions a where a.source_reservation_id=r.id
          and (children @> jsonb_build_array(jsonb_build_object('media_id',a.media_asset_id))
            or prior_jobs @> jsonb_build_array(jsonb_build_object('media_id',a.media_asset_id)))) loop
      refs:=refs||jsonb_build_array(jsonb_build_object('dependent_rows',jsonb_build_array(jsonb_build_object(
        'table','private.media_upload_reservations','key',jsonb_build_object('id',reservation.id),
        'sha256',private.disposal_row_digest(private.media_disposal_legacy_row(
          'private.media_upload_reservations'::regclass,to_jsonb(reservation)))))));
    end loop;
    histories:=private.test_delete_bundle_rows(o.id,p_subject,refs);
  else histories:='[]'::jsonb; end if;
  return jsonb_build_object('kind',kind,'version',4,'request_id',p_request,'observation_id',o.id,
    'media_id',p_media,'survey_id',s.id,'creator_participant_id',p_actor,'client_sync_id',o.client_sync_id,
    'site_id',s.site_id,'program_id',s.program_id,
    'scope',private.test_delete_scope_snapshot(scope),'scope_id',scope.id,'scope_review',to_jsonb(review),
    'authority_generation',generation::text,'required_types',to_jsonb(required),
    'account_revision',account.revision::text,'membership_generation',membership_generation::text,'migration',migration,'media',children,
    'prior_jobs',prior_jobs,
    'observation_sha256',private.disposal_row_digest(to_jsonb(o)),'dependent_rows',histories);
end $$;

create function private.media_disposal_apply(p_job private.test_delete_jobs)
returns timestamptz language plpgsql volatile security invoker set search_path='' as $$
declare manifest jsonb:=p_job.identity_manifest; entries jsonb:=manifest->'rows'; e jsonb; rows_changed integer;
  whole boolean:=p_job.media_id is null; target uuid:=p_job.observation_id; checked timestamptz;
  child private.test_delete_jobs%rowtype; key jsonb; media uuid;
begin
  perform private.test_delete_assert_caller();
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

create function private.media_disposal_preflight(p_job private.test_delete_jobs)
returns void language plpgsql volatile security invoker set search_path='' as $$
begin
  -- Run the exact, DB-only end transaction in a savepoint. An FK/guard or
  -- proof failure escapes. The success sentinel rolls the simulated DML back.
  begin
    perform private.media_disposal_apply(p_job);
    set constraints all immediate;
    raise exception 'disposal_preflight_rollback' using errcode='SFN01';
  exception when sqlstate 'SFN01' then
    if sqlerrm<>'disposal_preflight_rollback' then raise; end if;
  end;
end $$;

create function private.media_disposal_job_status(p_job private.test_delete_jobs)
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
    and (p_job.media_id is not null or (not exists(select 1 from public.observations where id=p_job.observation_id)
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

create function private.media_disposal_inventory(p_subject uuid,p_actor uuid,p_survey uuid,p_observation uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare original public.observations%rowtype; proof jsonb; current_job private.test_delete_jobs%rowtype;
begin
  perform private.test_delete_closed_membership(p_survey,p_subject,p_actor);
  select (jsonb_populate_record(null::public.observations,item)).* into strict original
    from private.legacy_survey_cutover_completions c join private.m6_selected_seal_receipts k
      on (k.survey_id,k.readiness_id)=(c.survey_id,c.readiness_id),
    jsonb_array_elements(k.source_snapshot->'observations') item
    where c.survey_id=p_survey and item->>'id'=p_observation::text;
  proof:=private.media_disposal_migration(original,p_subject,p_actor);
  select * into current_job from private.test_delete_jobs where observation_id=p_observation
    and media_id is null and private.media_disposal_is_parent(target_kind) and auth_subject=p_subject;
  if current_job.state='done' and current_job.identity_manifest->'migration'=proof
    and private.media_disposal_job_status(current_job)->>'state'='done'
  then return jsonb_build_object('state','disposed','requestId',current_job.request_id); end if;
  if current_job.state='active' then return jsonb_build_object('state','processing'); end if;
  if exists(select 1 from public.observations o where o.id=p_observation and o.survey_id=p_survey
    and o.owner_id=p_subject and o.observer_id=p_subject and o.creator_participant_id=p_actor)
  then return jsonb_build_object('state','present'); end if;
  return jsonb_build_object('state','unexplained_missing');
end $$;

create function private.media_disposal_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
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
  manifest:=private.media_disposal_target(p_subject,actor,p_observation,p_media,p_request,p_input->'disposalConfig',
    p_input->'allowOwner'='true'::jsonb);
  manifest:=manifest||jsonb_build_object('rows',private.media_disposal_rows(p_observation,manifest));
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
    'disposal',jsonb_build_object('originals',original_count,'retired',photos+videos-original_count,
      'displays',displays,'migrationEvidence',manifest->'migration'<>'null'::jsonb,'wholeObservation',p_media is null),
    'attachments',jsonb_build_object('photos',photos,'videos',videos,'bytes',0,'derivatives',displays,
      'history',jsonb_array_length(manifest->'dependent_rows'),'delivery',0)));
exception when no_data_found or too_many_rows or foreign_key_violation or unique_violation then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;

create function private.media_disposal_step(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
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
          or not exists(select 1 from private.media_disposal_drain_receipts d
            where d.operation_id=(k->>'drain_operation')::uuid and (d.bucket,d.path)=(k->>'bucket',k->>'path')
              and d.after_attempt=0 and d.catalog_identity=k->'catalog' and d.verified_at<=now_at and d.valid_until>now_at)))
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
  select * into strict drain from private.media_disposal_drain_receipts
    where operation_id=(obj->>'drain_operation')::uuid and (bucket,path)=(obj->>'bucket',obj->>'path')
      and catalog_identity=obj->'catalog' and after_attempt=attempt_nr-1 and verified_at<=now_at
      and (issued.valid_until is null or verified_at>=issued.valid_until) and valid_until>now_at;
  insert into private.media_disposal_claims(job_id,child_job_id,bucket,path,attempt,claim_sha256,catalog_identity,
    byte_sha256,binding,session_id,auth_expires_at,valid_until)
    values(j.id,c.id,obj->>'bucket',obj->>'path',attempt_nr,
      encode(extensions.digest(convert_to(raw_claim,'UTF8'),'sha256'),'hex'),expected,
      obj->>'sha256',p_binding,p_session,p_expires,least(now_at+interval '15 seconds',p_expires,drain.valid_until));
  return jsonb_build_object('state','claimed');
exception when no_data_found or too_many_rows or foreign_key_violation or unique_violation then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;



-- Keep the original projection for historic M6 snapshots and old T0 seals.
create function private.media_disposal_legacy_row(p_relation regclass,p_row jsonb)
returns jsonb language sql immutable set search_path='' as $$
  select case when p_relation in ('private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass)
    then p_row-array['live_media_asset_id','disposal_detached']
    when p_relation='private.media_upload_reservations'::regclass then p_row-array['live_observation_id','disposal_detached']
    else p_row end
$$;

create or replace function private.guard_selected_seal_mutation()
returns trigger language plpgsql security definer set search_path='' as $$
declare row_data jsonb; ids uuid[]:='{}'; obs_id uuid; media_id uuid; object_id uuid; sid uuid;
begin
  if tg_table_name='surveys' and tg_op='UPDATE' then
    if private.m7_gate_matches(old,new) then return new; end if;
  end if;
  for row_data in select x from unnest(array[case when tg_op<>'INSERT' then to_jsonb(old) end,
    case when tg_op<>'DELETE' then to_jsonb(new) end]) x where x is not null loop
    if tg_table_name='surveys' then ids:=ids||array[(row_data->>'id')::uuid];
    elsif tg_table_name='objects' then
      ids:=ids||array(select unnest(array[o.survey_id]
          ||array(select old_survey_id from public.observation_survey_change_events where observation_id=o.id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=o.id))
        from private.protected_media_object_keys k join private.protected_media_objects po on po.id=k.protected_media_object_id
        join public.media_assets m on m.id=po.media_asset_id join public.observations o on o.id=m.observation_id
        where k.storage_bucket=row_data->>'bucket_id' and k.storage_path=row_data->>'name');
    else
      ids:=ids||array[(row_data->>'survey_id')::uuid,(row_data->>'old_survey_id')::uuid,(row_data->>'new_survey_id')::uuid];
      obs_id:=(row_data->>'observation_id')::uuid;
      if tg_table_name='observations' then obs_id:=(row_data->>'id')::uuid; end if;
      media_id:=(row_data->>'media_asset_id')::uuid;
      if tg_table_name='media_assets' then media_id:=(row_data->>'id')::uuid; obs_id:=(row_data->>'observation_id')::uuid; end if;
      if tg_table_name='protected_media_object_keys' then
        object_id:=(row_data->>'protected_media_object_id')::uuid;
        select media_asset_id into media_id from private.protected_media_objects where id=object_id;
      end if;
      if obs_id is null and media_id is not null then select observation_id into obs_id from public.media_assets where id=media_id; end if;
      if obs_id is not null then
        select survey_id into sid from public.observations where id=obs_id;
        ids:=ids||array[sid]||array(select old_survey_id from public.observation_survey_change_events where observation_id=obs_id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=obs_id);
      end if;
    end if;
  end loop;
  for sid in select distinct x from unnest(ids) x where x is not null order by x loop
    perform 1 from public.surveys where id=sid for update;
    if exists(select 1 from private.media_storage_seals where survey_id=sid) then
      if tg_table_schema='storage' and tg_table_name='objects' and tg_op='DELETE'
        and (private.retirement_storage_delete_authorized(to_jsonb(old),sid)
          or (not exists(select 1 from unnest(ids) related where related<>sid)
            and private.media_disposal_storage_authorized(to_jsonb(old),sid))) then continue; end if;
      if tg_table_schema<>'storage' and tg_op in ('DELETE','UPDATE')
        and not exists(select 1 from unnest(ids) related where related<>sid)
        and private.media_disposal_consume('seal',tg_relid,tg_op,to_jsonb(old),
          case when tg_op='UPDATE' then to_jsonb(new) end,sid) then continue; end if;
      if tg_op='DELETE' and tg_table_schema='public'
        and tg_table_name in ('observations','place_change_events','observation_time_change_events')
        and not exists(select 1 from unnest(ids) related where related<>sid)
        and private.migrated_disposal_consume(tg_relid,row_data,sid) then
        continue;
      end if;
      raise exception 'selected_survey_is_sealed' using errcode='42501';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if; return new;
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
      and observation_id=p_observation and (state='active' or media_id is null))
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

create or replace function private.test_delete_save_parent_provenance() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  target_observation_id uuid;
  disposing_job uuid;
begin
  if tg_relid='public.observations'::regclass then
    target_observation_id:=old.id;
  else
    target_observation_id:=old.observation_id;
  end if;
  select job.id into disposing_job
  from private.test_delete_jobs job
  where job.observation_id=target_observation_id
    and (job.target_kind in ('t0_observation','observation_no_media','t0_observation_v2','migrated_empty_observation')
      or (private.media_disposal_is_parent(job.target_kind) and job.media_id is null)) and job.state='active'
    and job.executor_backend=pg_backend_pid() and job.executor_xid=pg_current_xact_id_if_assigned();
  if disposing_job is null then return old; end if;

  if tg_relid='public.observations'::regclass then
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'observation', old.id
    from public.surveys survey
    left join public.locations location on location.id=old.location_id
    cross join lateral (values
      ('survey',survey.id),('program',survey.program_id),('site',survey.site_id),
      ('site',location.site_id),('location',survey.location_id),('location',old.location_id)
    ) parent(kind,id)
    where survey.id=old.survey_id and parent.id is not null;
  else
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'place_change', old.id
    from (values
      ('site',old.old_site_id),('site',old.new_site_id),
      ('location',old.old_location_id),('location',old.new_location_id)
    ) parent(kind,id)
    where parent.id is not null;
  end if;
  return old;
end $$;

create or replace function private.test_delete_history_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype;
begin
  if tg_op='DELETE' and private.media_disposal_consume('live',tg_relid,tg_op,to_jsonb(old),null) then
    return old;
  end if;
  if tg_op<>'DELETE' then raise exception 'history_is_append_only' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where observation_id=old.observation_id and target_kind in ('observation_no_media','t0_observation','t0_observation_v2','migrated_empty_observation');
  if tg_table_schema<>'public' or tg_table_name not in ('place_change_events','observation_time_change_events')
    or j.state<>'active' or j.executor_backend is distinct from pg_backend_pid()
    or j.executor_xid is distinct from pg_current_xact_id()
    or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
    or ((j.identity_manifest->'scope') - case when j.target_kind='t0_observation' then 'enabled' else '' end) is distinct from (select private.test_delete_scope_snapshot(s) - case when j.target_kind='t0_observation' then 'enabled' else '' end from private.test_delete_scopes s where s.id=j.scope_id)
    or not exists(select 1 from jsonb_array_elements(j.identity_manifest->'dependent_rows') e
      where e->>'table'=tg_table_name and e->>'id'=old.id::text
      and e->>'sha256'=encode(extensions.digest(convert_to(to_jsonb(old)::text,'UTF8'),'sha256'),'hex')) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return old;
end $$;

create or replace function private.test_delete_photo_row_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
  if tg_op='UPDATE' and tg_relid in ('private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass)
    and private.media_disposal_consume('immutable',tg_relid,tg_op,to_jsonb(old),to_jsonb(new)) then return new; end if;
  if tg_op='DELETE' and private.media_disposal_consume('live',tg_relid,tg_op,to_jsonb(old),null) then return old; end if;
  if tg_op<>'DELETE' then raise exception 'preservation_fact_is_immutable' using errcode='42501'; end if;
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs j, jsonb_array_elements(j.identity_manifest->'dependent_rows') e
    where j.target_kind='t0_photo' and j.state='active' and j.executor_backend=pg_backend_pid()
      and j.executor_xid=pg_current_xact_id() and e->>'table'=tg_table_schema||'.'||tg_table_name
      and e->>'sha256'=encode(extensions.digest(convert_to(private.media_disposal_legacy_row(tg_relid,to_jsonb(old))::text,'UTF8'),'sha256'),'hex')
      and to_jsonb(old) @> (e->'key')
      and exists(select 1 from private.test_delete_tombstones where id_kind='media' and target_id=j.media_id)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return old;
end $$;

-- Bundle admission must use the same historical row digest as old children.
-- Walk the actual FK graph, including the new live FKs, before hashing.
create or replace function private.test_delete_bundle_rows(p_observation uuid,p_subject uuid,p_media jsonb)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare rows jsonb; allowed jsonb; c record; child jsonb; e jsonb; parent jsonb; child_digest text;
begin
  if exists(select 1 from public.place_change_events where observation_id=p_observation and (owner_id<>p_subject or changed_by<>p_subject))
    or exists(select 1 from public.observation_time_change_events where observation_id=p_observation and (owner_id<>p_subject or changed_by<>p_subject))
    or exists(select 1 from private.media_upload_finalization_gate g join private.media_upload_reservations r on r.id=g.reservation_id where r.observation_id=p_observation)
    or exists(select 1 from private.observation_survey_change_gate where observation_id=p_observation)
    or exists(select 1 from private.media_delivery_preparations p where p.observation_id=p_observation
      and not exists(select 1 from jsonb_array_elements(p_media) m where m->>'media_id'=p.media_asset_id::text)) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  select coalesce(jsonb_agg(x order by x->>'table',x->>'id'),'[]') into rows from (
    select jsonb_build_object('table','place_change_events','id',h.id,'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex')) x
      from public.place_change_events h where observation_id=p_observation
    union all select jsonb_build_object('table','observation_time_change_events','id',h.id,'sha256',encode(extensions.digest(convert_to(to_jsonb(h)::text,'UTF8'),'sha256'),'hex'))
      from public.observation_time_change_events h where observation_id=p_observation
  ) q;
  select coalesce(jsonb_agg(r),'[]') into allowed from jsonb_array_elements(p_media) m,
    jsonb_array_elements(m->'dependent_rows') r;
  select to_jsonb(o) into strict parent from public.observations o where id=p_observation;
  -- Include history parents themselves to catch future incoming references to
  -- append-only evidence, as well as direct Observation references.
  for e in select jsonb_build_object('table','public.observations','row',parent)
    union all select jsonb_build_object('table','public.place_change_events','row',to_jsonb(h)) from public.place_change_events h where observation_id=p_observation
    union all select jsonb_build_object('table','public.observation_time_change_events','row',to_jsonb(h)) from public.observation_time_change_events h where observation_id=p_observation loop
    for c in select k.conrelid::regclass relation,
      (select string_agg(format('to_jsonb(t)->%L=$1->%L',a.attname,b.attname),' and ' order by u.n)
        from unnest(k.conkey,k.confkey) with ordinality u(src,dst,n)
        join pg_attribute a on a.attrelid=k.conrelid and a.attnum=u.src
        join pg_attribute b on b.attrelid=k.confrelid and b.attnum=u.dst) condition
      from pg_constraint k where k.contype='f' and k.confrelid=(e->>'table')::regclass loop
      for child in execute format('select to_jsonb(t) from %s t where %s',c.relation,c.condition) using e->'row' loop
        child_digest:=private.disposal_row_digest(private.media_disposal_legacy_row(c.relation,child));
        if not exists(select 1 from jsonb_array_elements(allowed) r where (r->>'table')::regclass=c.relation
            and child @> (r->'key') and r->>'sha256'=child_digest)
          and not exists(select 1 from jsonb_array_elements(rows) r where ('public.'||(r->>'table'))::regclass=c.relation
            and r->>'id'=child->>'id' and r->>'sha256'=child_digest) then
          raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      end loop;
    end loop;
  end loop;
  return rows;
end $$;

create or replace function private.test_delete_photo_rows(p_media uuid,p_reservation uuid) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare rows jsonb; result jsonb:='[]'; e jsonb; child jsonb; k record; predicate text; pk jsonb;
begin
  select coalesce(jsonb_agg(x),'[]') into rows from (
    select jsonb_build_object('table','public.media_assets','row',to_jsonb(t)) x from public.media_assets t where id=p_media
    union all select jsonb_build_object('table','public.media_derivatives','row',to_jsonb(t)) from public.media_derivatives t where media_asset_id=p_media
    union all select jsonb_build_object('table','public.media_metadata_extractions','row',to_jsonb(t)) from public.media_metadata_extractions t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.media_creator_attributions','row',to_jsonb(t)) from private.media_creator_attributions t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.protected_media_objects','row',to_jsonb(t)) from private.protected_media_objects t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.protected_media_object_keys','row',to_jsonb(t)) from private.protected_media_object_keys t where protected_media_object_id in (select id from private.protected_media_objects where media_asset_id=p_media)
    union all select jsonb_build_object('table','private.media_upload_receipts','row',to_jsonb(t)) from private.media_upload_receipts t where media_asset_id=p_media and reservation_id=p_reservation
    union all select jsonb_build_object('table','private.media_upload_resume_permits','row',to_jsonb(t)) from private.media_upload_resume_permits t where reservation_id=p_reservation
    union all select jsonb_build_object('table','private.media_upload_reservations','row',to_jsonb(t)) from private.media_upload_reservations t where id=p_reservation
    union all select jsonb_build_object('table','private.media_delivery_preparations','row',to_jsonb(t)) from private.media_delivery_preparations t where media_asset_id=p_media
    union all select jsonb_build_object('table','private.media_original_release_events','row',to_jsonb(t)) from private.media_original_release_events t where media_asset_id=p_media
  ) q;
  for e in select value from jsonb_array_elements(rows) loop
    for k in select c.conrelid::regclass relation,
      (select string_agg(format('to_jsonb(t)->%L=$1->%L',a.attname,b.attname),' and ' order by u.n)
        from unnest(c.conkey,c.confkey) with ordinality u(src,dst,n)
        join pg_attribute a on a.attrelid=c.conrelid and a.attnum=u.src
        join pg_attribute b on b.attrelid=c.confrelid and b.attnum=u.dst) condition
      from pg_constraint c where c.contype='f' and c.confrelid=(e->>'table')::regclass loop
      for child in execute format('select to_jsonb(t) from %s t where %s',k.relation,k.condition) using e->'row' loop
        if not exists(select 1 from jsonb_array_elements(rows) x
          where (x->>'table')::regclass=k.relation and x->'row'=child) then
          raise exception 'test_delete_unavailable' using errcode='42501'; end if;
      end loop;
    end loop;
    select jsonb_object_agg(a.attname,e->'row'->a.attname) into pk
      from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=any(c.conkey)
      where c.contype='p' and c.conrelid=(e->>'table')::regclass;
    if pk is null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    result:=result||jsonb_build_array(jsonb_build_object('table',e->>'table','key',pk,
      'sha256',encode(extensions.digest(convert_to(private.media_disposal_legacy_row((e->>'table')::regclass,e->'row')::text,'UTF8'),'sha256'),'hex')));
  end loop;
  return (select coalesce(jsonb_agg(x order by x->>'table',(x->'key')::text),'[]') from jsonb_array_elements(result) x);
end $$;

create or replace function private.test_delete_photo_internal_fixed(p_job uuid,p_action text,p_evidence jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare j private.test_delete_jobs%rowtype; manifest jsonb; e jsonb; t text; n integer; meta jsonb;
begin
  perform private.test_delete_assert_caller();
  select * into strict j from private.test_delete_jobs where id=p_job and target_kind='t0_photo' for update nowait;
  manifest:=private.test_delete_photo_validate(j.id);
  select coalesce(jsonb_agg(jsonb_build_object('path',s.name,'id',s.id,'metadata',s.metadata,'user_metadata',s.user_metadata) order by s.name),'[]') into meta
    from storage.objects s where s.bucket_id='v2-media' and s.name in(manifest->'original'->>'path',manifest->'thumbnail'->>'path');
  if p_action='read' then
    return jsonb_build_object('job_id',j.id,'state',j.state,'manifest',manifest,'evidence',j.cleanup_evidence,'metadata',meta);
  elsif p_action='begin_delete' then
    -- validate holds the scope SHARE lock through this COMMIT. A scope UPDATE
    -- therefore orders before or after this explicit destructive-start decision.
    -- The caller must receive COMMIT acknowledgement before the first API DELETE.
    if p_evidence is not null then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    perform set_config('synchronous_commit','on',true);
    if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
      update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(
        jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=j.id;
    end if;
  elsif p_action='evidence' then
    if p_evidence is null or jsonb_typeof(p_evidence)<>'object' or pg_column_size(p_evidence)>16384
      or p_evidence ?| array['storage_started','destructive_started'] then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(p_evidence||jsonb_build_object('at',clock_timestamp())) where id=j.id;
  elsif p_action='finalize' then
    -- A fresh authorized API absence record and independent metadata absence are
    -- both necessary. A crash between API and this transaction is not completion.
    if meta<>'[]'::jsonb or j.cleanup_evidence->-1->>'storage' is distinct from 'absent'
      or (j.cleanup_evidence->-1->>'at')::timestamptz<clock_timestamp()-interval '2 minutes' then
      raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if j.state='active' then
      -- With no Storage objects, the DB DELETE is the first irreversible action.
      -- Its start record and deletion commit atomically under the same scope lock.
      perform set_config('synchronous_commit','on',true);
      if not exists(select 1 from jsonb_array_elements(j.cleanup_evidence) start_event where start_event->>'destructive_started'='true') then
        update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(
          jsonb_build_object('destructive_started',true,'at',clock_timestamp())) where id=j.id;
      end if;
      update private.test_delete_jobs set executor_backend=pg_backend_pid(),executor_xid=pg_current_xact_id() where id=j.id;
      insert into private.test_delete_tombstones values(j.auth_subject,'media',j.media_id),
        (j.auth_subject,'operation',(manifest->>'operation_id')::uuid),
        (j.auth_subject,'reservation',(manifest->>'reservation_id')::uuid);
      foreach t in array array['private.media_delivery_preparations','private.media_original_release_events',
        'private.media_upload_receipts','private.media_upload_resume_permits','private.protected_media_object_keys',
        'private.protected_media_objects','private.media_creator_attributions','public.media_metadata_extractions',
        'public.media_derivatives','public.media_assets','private.media_upload_reservations'] loop
        for e in select value from jsonb_array_elements(manifest->'dependent_rows') where value->>'table'=t loop
          execute format('delete from %s r where to_jsonb(r) @> $1 and encode(extensions.digest(convert_to(private.media_disposal_legacy_row(%L::regclass,to_jsonb(r))::text,''UTF8''),''sha256''),''hex'')=$2',t,t)
            using e->'key',e->>'sha256';
          get diagnostics n=row_count;
          if n<>1 and not(t='private.media_delivery_preparations' and n=0 and not exists(
              select 1 from private.media_delivery_preparations p where to_jsonb(p) @> (e->'key'))) then
            raise exception 'test_delete_unavailable' using errcode='42501'; end if;
        end loop;
      end loop;
      update private.test_delete_jobs set state='done',executor_backend=null,executor_xid=null where id=j.id;
    end if;
    update private.test_delete_jobs set cleanup_evidence=cleanup_evidence||jsonb_build_array(jsonb_build_object('result','done','at',clock_timestamp())) where id=j.id;
  else raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('job_id',j.id);
end $$;

create or replace function private.m6_live_science(p_survey uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare obs uuid[]; media uuid[]; objects uuid[]; result jsonb:='{}'; name text; rows jsonb;
begin
  select coalesce(array_agg(o.id),'{}') into obs from public.observations o
    where o.survey_id=p_survey or exists(select 1 from public.observation_survey_change_events e
      where e.observation_id=o.id and p_survey in(e.old_survey_id,e.new_survey_id));
  select coalesce(array_agg(id),'{}') into media from public.media_assets where observation_id=any(obs);
  select coalesce(array_agg(id),'{}') into objects from private.protected_media_objects where media_asset_id=any(media);
  foreach name in array array['surveys','observations','media_assets','observation_survey_change_events',
    'observation_time_change_events','survey_time_change_events','place_change_events','v1_archive_state_events',
    'session_lifecycle_events','media_derivatives','media_metadata_extractions','media_creator_attributions',
    'protected_media_objects','protected_media_object_keys'] loop
    execute format('select coalesce(jsonb_agg(selected.row_data order by selected.row_data::text),''[]''::jsonb) from %s t cross join lateral (select private.media_disposal_legacy_row(%L::regclass,to_jsonb(t)) row_data) selected where %s',
      case when name in('media_creator_attributions','protected_media_objects','protected_media_object_keys')
        then 'private.'||name else 'public.'||name end,
      case when name in ('media_creator_attributions','protected_media_objects','protected_media_object_keys')
        then 'private.'||name else 'public.'||name end,
      case name when 'surveys' then 't.id=$1' when 'observations' then 't.id=any($2)'
        when 'media_assets' then 't.id=any($3)' when 'survey_time_change_events' then 't.survey_id=$1'
        when 'session_lifecycle_events' then 't.survey_id=$1'
        when 'place_change_events' then 't.survey_id=$1 or t.observation_id=any($2)'
        when 'v1_archive_state_events' then 't.survey_id=$1 or t.observation_id=any($2)'
        when 'observation_survey_change_events' then 't.observation_id=any($2)'
        when 'observation_time_change_events' then 't.observation_id=any($2)'
        when 'protected_media_object_keys' then 't.protected_media_object_id=any($4)'
        else 't.media_asset_id=any($3)' end)
      into rows using p_survey,obs,media,objects;
    result:=result||jsonb_build_object(name,rows);
  end loop;
  return result;
end $$;

create or replace function private.guard_original_retirement_reference() returns trigger
language plpgsql security definer set search_path='' as $$
declare d jsonb; target uuid; ids uuid[];
begin
  if tg_op='UPDATE' and tg_relid in ('private.protected_media_objects'::regclass,'private.media_upload_reservations'::regclass)
    and private.media_disposal_consume('live',tg_relid,tg_op,to_jsonb(old),to_jsonb(new)) then return new; end if;
  for d in select to_jsonb(new) union select to_jsonb(old) where tg_op='UPDATE' loop
    ids:=array[(d->>'media_asset_id')::uuid,(d->>'source_media_asset_id')::uuid,
      case when tg_table_name='media_assets' then (d->>'id')::uuid end];
    if d->>'protected_media_object_id' is not null then
      select media_asset_id into target from private.protected_media_objects
        where id=(d->>'protected_media_object_id')::uuid;
      ids:=array_append(ids,target);
    end if;
    if tg_table_name in ('media_upload_reservations','media_upload_resume_permits') then
      select media_asset_id into target from private.media_upload_receipts
        where reservation_id=case when tg_table_name='media_upload_reservations' then (d->>'id')::uuid
          else (d->>'reservation_id')::uuid end;
      ids:=array_append(ids,target);
    end if;
    for target in select distinct x from unnest(ids) x where x is not null order by x loop
      perform 1 from public.media_assets where id=target for share nowait;
      if found and (current_setting('transaction_isolation')<>'read committed'
        or private.original_retirement_state_for(target) is not null) then
        raise exception 'original_retirement_fenced' using errcode='42501';
      end if;
    end loop;
  end loop;
  return new;
end $$;

create or replace function private.guard_t0_against_original_retirement() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'test_delete_read_committed_required' using errcode='42501';
  end if;
  perform 1 from public.observations where id=new.observation_id for update nowait;
  if private.media_disposal_is_parent(new.target_kind) or new.target_kind='media_disposal_child' then
    perform private.test_delete_assert_caller();
    if new.target_kind='media_disposal_child' and not exists(select 1 from private.test_delete_jobs parent
      where parent.id=new.parent_job_id and private.media_disposal_is_parent(parent.target_kind)
        and parent.observation_id=new.observation_id and parent.scope_id=new.scope_id and parent.auth_subject=new.auth_subject
        and parent.state='active' and parent.identity_manifest->'media' @> jsonb_build_array(jsonb_build_object('media_id',new.media_id)))
    then raise exception 'disposal_unavailable' using errcode='42501'; end if;
    return new;
  end if;
  if exists(select 1 from private.original_retirements where observation_id=new.observation_id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  return new;
end $$;

create or replace function private.test_delete_photo_lock(p_job uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform private.test_delete_assert_caller();
  if not exists(select 1 from private.test_delete_jobs where id=p_job and (target_kind in ('t0_photo','t0_observation') or private.media_disposal_is_parent(target_kind))) then
    raise exception 'test_delete_unavailable' using errcode='42501'; end if;
  return pg_try_advisory_lock(hashtextextended(p_job::text,61117));
end $$;

create function private.media_disposal_history_guard()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='original_retirements' then
    if tg_op='INSERT' and not new.disposal_media_detached and not new.disposal_observation_detached then return new; end if;
    if tg_op='UPDATE' then
      if not old.disposal_media_detached and not old.disposal_observation_detached
        and not new.disposal_media_detached and not new.disposal_observation_detached then return new; end if;
      if old.state='server_original_retired' and new.state=old.state
        and private.media_disposal_consume('immutable',tg_relid,tg_op,to_jsonb(old),to_jsonb(new))
      then return new; end if;
    end if;
  elsif tg_table_name='media_upload_reservations' then
    if tg_op='UPDATE' then
      if not old.disposal_detached and not new.disposal_detached then return new; end if;
      if old.state='finalized' and new.state=old.state
        and private.media_disposal_consume('immutable',tg_relid,tg_op,to_jsonb(old),to_jsonb(new))
      then return new; end if;
    elsif tg_op='INSERT' and not new.disposal_detached then return new; end if;
  elsif tg_op='INSERT' and not new.disposal_detached then return new; end if;
  raise exception 'disposal_history_is_immutable' using errcode='42501';
end $$;

create trigger media_disposal_history before insert or update or delete on private.original_retirements
  for each row execute function private.media_disposal_history_guard();
create trigger media_disposal_history_no_truncate before truncate on private.original_retirements
  for each statement execute function private.reject_preservation_mutation();
create trigger media_disposal_history before insert on private.media_creator_attributions
  for each row execute function private.media_disposal_history_guard();
create trigger media_disposal_history before insert on private.protected_media_objects
  for each row execute function private.media_disposal_history_guard();
create trigger media_disposal_history before insert or update on private.media_upload_reservations
  for each row execute function private.media_disposal_history_guard();

create function private.media_disposal_asset_fence()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  perform private.test_delete_assert_unfenced(new.observation_id);
  if exists(select 1 from private.media_disposal_tombstones where target_kind='media' and target_id=new.id)
    or exists(select 1 from private.test_delete_jobs where target_kind='media_disposal_child'
      and identity_manifest->>'client_sync_id'=new.client_sync_id::text)
    or exists(select 1 from private.test_delete_jobs j,jsonb_array_elements(j.identity_manifest->'keys') k
      where j.target_kind='media_disposal_child' and (k->>'bucket',k->>'path')=(new.storage_bucket,new.storage_path))
  then raise exception 'disposal_media_fenced' using errcode='42501'; end if;
  return new;
end $$;
create trigger media_disposal_asset_fence before insert or update on public.media_assets
  for each row execute function private.media_disposal_asset_fence();

-- New helpers are implementation details, including the simulation and claim
-- predicates. Only the existing isolated LOGIN can enter these two RPCs.
do $$ declare f record; begin
  for f in select p.oid::regprocedure signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname like 'media_disposal_%' loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role,test_delete_server',f.signature);
  end loop;
end $$;
grant execute on function private.media_disposal_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,uuid,jsonb),
  private.media_disposal_step(uuid,timestamptz,jsonb,uuid,uuid,text,uuid,jsonb) to test_delete_server;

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
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        eligible_reason:=null;
        marked:=exists(select 1 from private.test_delete_candidates
          where auth_subject=p_subject and participant_id=participant and observation_id=o.id);
        begin
          if p_preview->'displayVersion'='1'::jsonb and p_preview->'allowOwner'='true'::jsonb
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

create or replace function private.test_delete_reference_guard_parent() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare row_data jsonb:=to_jsonb(new); parent uuid; media uuid; protected_id uuid;
begin
  if tg_op='UPDATE' and tg_relid in ('private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass,'private.media_upload_reservations'::regclass)
    and private.media_disposal_consume('parent_reference',tg_relid,tg_op,to_jsonb(old),to_jsonb(new)) then
    return new;
  end if;
  parent:=(row_data->>'observation_id')::uuid;
  if parent is not null then perform private.test_delete_assert_unfenced(parent); end if;
  for media in select x from unnest(array[(row_data->>'media_asset_id')::uuid,
    (row_data->>'source_media_asset_id')::uuid,
    case when tg_table_name='media_assets' then (row_data->>'id')::uuid else null end]) x where x is not null loop
    if exists(select 1 from private.test_delete_tombstones where id_kind='media' and target_id=media) then
      raise exception 'test_delete_fenced' using errcode='42501'; end if;
    select observation_id into parent from public.media_assets where id=media;
    perform private.test_delete_assert_unfenced(parent);
  end loop;
  protected_id:=(row_data->>'protected_media_object_id')::uuid;
  if protected_id is not null then
    select ma.observation_id into parent from private.protected_media_objects po
      join public.media_assets ma on ma.id=po.media_asset_id where po.id=protected_id;
    perform private.test_delete_assert_unfenced(parent);
  end if;
  if tg_table_name='media_upload_reservations' and exists(select 1 from private.test_delete_tombstones
    where (id_kind='operation' and target_id=(row_data->>'operation_id')::uuid)
      or (id_kind='reservation' and target_id=(row_data->>'id')::uuid)) then
    raise exception 'test_delete_fenced' using errcode='42501';
  end if;
  if row_data->>'reservation_id' is not null then
    select observation_id into parent from private.media_upload_reservations where id=(row_data->>'reservation_id')::uuid;
    perform private.test_delete_assert_unfenced(parent);
  end if;
  return new;
end $$;

create or replace function private.test_delete_photo_reference_guard() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare d jsonb; m uuid; r uuid;
begin
  if tg_op='UPDATE' and tg_relid in ('private.media_creator_attributions'::regclass,'private.protected_media_objects'::regclass,'private.media_upload_reservations'::regclass)
    and private.media_disposal_consume('media_reference',tg_relid,tg_op,to_jsonb(old),to_jsonb(new)) then
    return new;
  end if;
  for d in select x from unnest(array[case when tg_op='UPDATE' then to_jsonb(old) end,to_jsonb(new)]) x where x is not null loop
    for m in select x from unnest(array[(d->>'media_asset_id')::uuid,(d->>'source_media_asset_id')::uuid,
      case when tg_table_name='media_assets' then (d->>'id')::uuid end]) x where x is not null loop
      perform private.test_delete_assert_photo_unfenced(m,null,(d->>'client_sync_id')::uuid,
        d->>'storage_bucket',d->>'storage_path');
    end loop;
    if d->>'protected_media_object_id' is not null then
      select media_asset_id into m from private.protected_media_objects where id=(d->>'protected_media_object_id')::uuid;
      perform private.test_delete_assert_photo_unfenced(m,null,null,d->>'storage_bucket',d->>'storage_path');
    end if;
    r:=case when tg_table_name='media_upload_reservations' then (d->>'id')::uuid else (d->>'reservation_id')::uuid end;
    perform private.test_delete_assert_photo_unfenced(null,r,(d->>'operation_id')::uuid,d->>'storage_bucket',d->>'storage_path');
  end loop;
  return new;
end $$;

create function private.media_disposal_stop_available(o public.observations,p_subject uuid,p_actor uuid)
returns boolean language plpgsql volatile security invoker set search_path='' as $$
declare migrated boolean;
begin
  if o.owner_id is distinct from p_subject or o.observer_id is distinct from p_subject
    or o.creator_participant_id is distinct from p_actor or o.observation_visibility<>'private'
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id and state='active'
      and target_kind not in ('migrated_media','mixed_observation','retired_preview','media_disposal_child'))
    or exists(select 1 from private.migrated_disposal_stops where observation_id=o.id)
  then return false; end if;
  migrated:=exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id);
  if not migrated and not exists(select 1 from private.original_retirements r
    where r.live_observation_id=o.id and r.survey_id=o.survey_id and r.subject=p_subject and r.participant_id=p_actor)
  then return false; end if;
  perform private.test_delete_closed_membership(o.survey_id,p_subject,p_actor);
  if migrated then perform private.media_disposal_migration(o,p_subject,p_actor); end if;
  return true;
exception when insufficient_privilege or no_data_found or too_many_rows or lock_not_available then return false;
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
  result:=jsonb_build_object('status','candidate','marked',exists(select 1 from private.test_delete_candidates
    where auth_subject=p_subject and participant_id=actor and observation_id=o.id));
  if private.media_disposal_stop_available(o,p_subject,actor)
  then return result||jsonb_build_object('stopAvailable',true); end if;
  return result;
exception when no_data_found or too_many_rows then raise exception 'test_delete_unavailable' using errcode='42501';
end $$;

create function private.media_disposal_stop(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_observation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare o public.observations%rowtype; actor uuid;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  select * into strict o from public.observations where id=p_observation for update nowait;
  perform 1 from public.surveys where id=o.survey_id for update nowait;
  if exists(select 1 from private.migrated_disposal_stops where observation_id=o.id and auth_subject=p_subject)
    and o.owner_id=p_subject and o.observer_id=p_subject and o.creator_participant_id=actor
    and o.observation_visibility='private'
  then
    perform private.test_delete_closed_membership(o.survey_id,p_subject,actor);
    return jsonb_build_object('state','stopped');
  end if;
  if not private.media_disposal_stop_available(o,p_subject,actor)
  then raise exception 'disposal_unavailable' using errcode='42501'; end if;
  insert into private.migrated_disposal_stops(observation_id,auth_subject) values(o.id,p_subject);
  return jsonb_build_object('state','stopped');
exception when no_data_found or too_many_rows then
  raise exception 'disposal_unavailable' using errcode='42501';
end $$;
revoke all on function private.media_disposal_stop_available(public.observations,uuid,uuid),
  private.media_disposal_stop(uuid,timestamptz,jsonb,uuid,uuid) from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.media_disposal_stop(uuid,timestamptz,jsonb,uuid,uuid) to test_delete_server;

create or replace function private.guard_media_upload_reservation()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  if new.disposal_detached is distinct from old.disposal_detached
    and private.media_disposal_consume('reservation',tg_relid,tg_op,to_jsonb(old),to_jsonb(new))
  then return new; end if;
  if (to_jsonb(new)-array['state','revoked_at','state_changed_at','live_observation_id']) is distinct from
      (to_jsonb(old)-array['state','revoked_at','state_changed_at','live_observation_id']) then
    raise exception 'media_reservation_transition_unavailable' using errcode='42501';
  end if;
  if exists(select 1 from private.media_upload_finalization_gate where backend=pg_backend_pid()
    and transaction_id=pg_current_xact_id() and reservation_id=old.id) then
    if new.revoked_at is distinct from old.revoked_at or not
      ((old.state in ('reserved','uncertain') and new.state in ('reserved','uncertain','upload_observed'))
      or (old.state='upload_observed' and new.state='finalized')) then
      raise exception 'media_reservation_transition_unavailable' using errcode='42501';
    end if;
  elsif old.state<>'reserved' or new.state not in ('expired','revoked','uncertain')
    or (new.state='expired' and new.expires_at>clock_timestamp()) then
    raise exception 'media_reservation_transition_unavailable' using errcode='42501';
  end if;
  new.state_changed_at:=clock_timestamp();
  if new.state='revoked' then new.revoked_at:=new.state_changed_at; end if;
  return new;
end $$;

commit;
