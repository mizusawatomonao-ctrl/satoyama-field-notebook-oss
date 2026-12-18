begin;

create table private.upper_cleanup_origins (
  kind text not null check (kind in ('survey','site','location','program')),
  target_id uuid not null,
  subject uuid not null,
  recorded_at timestamptz not null default clock_timestamp(),
  used boolean not null default false,
  primary key (kind,target_id)
);

create table private.upper_cleanup_terminals (
  kind text not null check (kind in ('survey','site','location','program')),
  target_id uuid not null,
  request_id uuid not null unique,
  subject uuid not null,
  participant_id uuid not null,
  binding_id uuid not null,
  binding_epoch bigint not null,
  account_revision bigint not null,
  closure_digest text not null,
  creation_operation uuid,
  finished_at timestamptz not null default clock_timestamp(),
  executor_xid xid8 not null default pg_current_xact_id(),
  primary key (kind,target_id)
);

alter table private.upper_cleanup_origins enable row level security;
alter table private.upper_cleanup_terminals enable row level security;
revoke all on private.upper_cleanup_origins, private.upper_cleanup_terminals
  from public, anon, authenticated, service_role, test_delete_server;

create trigger upper_cleanup_terminals_immutable before update or delete
  on private.upper_cleanup_terminals for each row execute function private.reject_history_mutation();
create trigger upper_cleanup_terminals_no_truncate before truncate
  on private.upper_cleanup_terminals for each statement execute function private.reject_history_mutation();

-- Only creations observed after this migration can prove continuous provenance.
-- Existing rows and records written without a canonical actor remain ineligible.
create function private.upper_cleanup_record_origin() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if exists(select 1 from private.upper_cleanup_terminals
    where kind=tg_argv[0] and target_id=new.id) then
    raise exception 'upper_cleanup_retired_id' using errcode='42501';
  end if;
  if auth.uid() is null then return new; end if;
  if tg_argv[0] in ('site','survey') and to_jsonb(new)->>'authz_version' is distinct from '2'
    then return new; end if;
  if tg_argv[0]='location' and not exists(select 1 from public.sites
    where id=(to_jsonb(new)->>'site_id')::uuid and authz_version=2 and archived_at is null)
    then return new; end if;
  insert into private.upper_cleanup_origins(kind,target_id,subject)
    values(tg_argv[0],new.id,auth.uid());
  return new;
end $$;

create trigger upper_cleanup_program_origin after insert on public.programs
  for each row execute function private.upper_cleanup_record_origin('program');
create trigger upper_cleanup_site_origin after insert on public.sites
  for each row execute function private.upper_cleanup_record_origin('site');
create trigger upper_cleanup_location_origin after insert on public.locations
  for each row execute function private.upper_cleanup_record_origin('location');
create trigger upper_cleanup_survey_origin after insert on public.surveys
  for each row execute function private.upper_cleanup_record_origin('survey');

-- Keep a monotonic use marker even after observations are moved or removed.
-- Retaining a conservative hold also covers unclassified historical use.
create function private.upper_cleanup_mark_observation(p_survey uuid,p_location uuid)
returns void language sql security definer set search_path='' as $$
  update private.upper_cleanup_origins o set used=true
  from public.surveys s left join public.locations l on l.id=p_location
  cross join lateral(values
    ('survey',s.id),('program',s.program_id),('site',s.site_id),('site',l.site_id),
    ('location',s.location_id),('location',p_location)
  ) p(kind,id)
  where s.id=p_survey and o.kind=p.kind and o.target_id=p.id and not o.used
$$;

create function private.upper_cleanup_record_use() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op<>'INSERT' then
    perform private.upper_cleanup_mark_observation(old.survey_id,old.location_id);
  end if;
  if tg_op<>'DELETE' then
    perform private.upper_cleanup_mark_observation(new.survey_id,new.location_id);
    return new;
  end if;
  return old;
end $$;
create trigger upper_cleanup_observation_use
  after insert or update of survey_id,location_id or delete on public.observations
  for each row execute function private.upper_cleanup_record_use();

-- Exact live-edge separation. Existing historical identifiers and audit rows stay
-- in place. The terminal authorizes only the named edge in this transaction.
create function private.upper_cleanup_history_edge() returns trigger
language plpgsql security definer set search_path='' as $$
declare historical_id uuid; old_live uuid;
begin
  if tg_op='INSERT' then
    return jsonb_populate_record(new,jsonb_build_object(tg_argv[2],to_jsonb(new)->tg_argv[1]));
  end if;
  if tg_op='UPDATE' then
    historical_id:=(to_jsonb(old)->>tg_argv[1])::uuid;
    old_live:=(to_jsonb(old)->>tg_argv[2])::uuid;
    if old_live=historical_id and (to_jsonb(new)->>tg_argv[2]) is null
      and (to_jsonb(new)-tg_argv[2])=(to_jsonb(old)-tg_argv[2])
      and exists(select 1 from private.upper_cleanup_terminals
         where kind=tg_argv[0] and target_id=historical_id and executor_xid=pg_current_xact_id_if_assigned())
    then return new;
    end if;
  end if;
  raise exception 'history_is_append_only' using errcode='42501';
end $$;

drop trigger site_role_events_append_only on public.site_role_events;
alter table public.site_role_events add column live_site_id uuid references public.sites(id) on delete restrict;
update public.site_role_events set live_site_id=site_id;
alter table public.site_role_events drop constraint site_role_events_site_id_fkey;
alter table public.site_role_events add constraint site_role_events_live_identity
  check (live_site_id is null or live_site_id=site_id);
create index site_role_events_live_site_idx on public.site_role_events(live_site_id)
  where live_site_id is not null;
create trigger site_role_events_append_only
  before insert or update or delete on public.site_role_events
  for each row execute function private.upper_cleanup_history_edge('site','site_id','live_site_id');
create trigger upper_cleanup_history_no_truncate before truncate on public.site_role_events
  for each statement execute function private.reject_history_mutation();

drop trigger session_membership_events_append_only on public.session_membership_events;
alter table public.session_membership_events add column live_survey_id uuid references public.surveys(id) on delete restrict;
update public.session_membership_events set live_survey_id=survey_id;
alter table public.session_membership_events drop constraint session_membership_events_survey_id_fkey;
alter table public.session_membership_events add constraint session_membership_events_live_identity
  check (live_survey_id is null or live_survey_id=survey_id);
create index session_membership_events_live_survey_idx on public.session_membership_events(live_survey_id)
  where live_survey_id is not null;
create trigger session_membership_events_append_only
  before insert or update or delete on public.session_membership_events
  for each row execute function private.upper_cleanup_history_edge('survey','survey_id','live_survey_id');
create trigger upper_cleanup_history_no_truncate before truncate on public.session_membership_events
  for each statement execute function private.reject_history_mutation();

drop trigger official_survey_create_operations_immutable on private.official_survey_create_operations;
alter table private.official_survey_create_operations add column live_survey_id uuid references public.surveys(id) on delete restrict;
update private.official_survey_create_operations set live_survey_id=survey_id;
alter table private.official_survey_create_operations drop constraint official_survey_create_operations_survey_id_fkey;
alter table private.official_survey_create_operations add constraint official_survey_create_operations_live_identity
  check (live_survey_id is null or live_survey_id=survey_id);
create index official_survey_create_operations_live_survey_idx on private.official_survey_create_operations(live_survey_id)
  where live_survey_id is not null;
create trigger official_survey_create_operations_immutable
  before insert or update or delete on private.official_survey_create_operations
  for each row execute function private.upper_cleanup_history_edge('survey','survey_id','live_survey_id');
create trigger upper_cleanup_history_no_truncate before truncate on private.official_survey_create_operations
  for each statement execute function private.reject_history_mutation();


create or replace function private.disposal_v1_types(p_types text[])
returns boolean language sql immutable set search_path='' as $$
  select p_types is not null
    and p_types<@array['migrated_empty_observation','migrated_media','mixed_observation','owner_preview_only','retired_preview',
      'upper_location','upper_program','upper_site','upper_survey']
    and p_types=array(select distinct t collate "C" from unnest(p_types) t order by t collate "C")
$$;

-- Every live FK except the explicitly enumerated closure is a blocker, even
-- if it declares CASCADE. A composite edge blocks the referenced target only.
create function private.upper_cleanup_check_references(p_relation regclass,p_target uuid,p_owned regclass[])
returns void language plpgsql set search_path='' as $$
declare edge record; present boolean; target_column smallint;
begin
  select attnum into strict target_column from pg_attribute
    where attrelid=p_relation and attname='id' and not attisdropped;
  for edge in
    select k.conrelid::regclass as relation,a.attname,k.confkey,k.conkey,k.conrelid,k.confrelid
      from pg_constraint k join pg_attribute a on a.attrelid=k.conrelid and a.attnum=k.conkey[1]
      where k.contype='f' and k.confrelid=p_relation and k.conparentid=0
  loop
    if edge.confkey=array[target_column] and edge.relation=any(p_owned)
      and (edge.relation,edge.attname) in (
        ('public.session_memberships'::regclass,'survey_id'::name),
        ('public.session_membership_events'::regclass,'live_survey_id'::name),
        ('private.official_survey_create_operations'::regclass,'live_survey_id'::name),
        ('public.site_roles'::regclass,'site_id'::name),
        ('public.site_role_events'::regclass,'live_site_id'::name)
      ) then continue; end if;
    if edge.confkey=array[target_column] then
      execute format('select exists(select 1 from %s where %I=$1)',edge.relation,edge.attname)
        into present using p_target;
    else
      execute format('select exists(select 1 from %s c join %s p on %s where p.id=$1)',
        edge.relation,p_relation,(
          select string_agg(format('c.%I=p.%I',c.attname,p.attname),' and ')
          from unnest(edge.conkey,edge.confkey) keys(child,parent)
          join pg_attribute c on c.attrelid=edge.conrelid and c.attnum=keys.child
          join pg_attribute p on p.attrelid=edge.confrelid and p.attnum=keys.parent
        )) into present using p_target;
    end if;
    if present then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
  end loop;
end $$;

create function private.upper_cleanup_snapshot(p_kind text,p_target uuid,p_subject uuid,p_actor uuid)
returns jsonb language plpgsql volatile set search_path='' as $$
declare s public.surveys%rowtype; v public.sites%rowtype; l public.locations%rowtype;
  p public.programs%rowtype; origin private.upper_cleanup_origins%rowtype;
  receipt private.official_survey_create_operations%rowtype;
  role_snapshot jsonb; history_snapshot jsonb; target_snapshot jsonb;
  relation regclass; owned regclass[]:='{}'; at_time timestamptz;
begin
  -- Match the Program -> Site -> Survey order of official creation. NOWAIT
  -- fails closed against writers that already hold one of these rows.
  case p_kind
  when 'survey' then
    select * into strict s from public.surveys where id=p_target;
    perform 1 from public.programs where id=s.program_id for update nowait;
    perform 1 from public.sites where id=s.site_id for update nowait;
    select * into strict s from public.surveys
      where id=p_target and program_id=s.program_id and site_id=s.site_id for update nowait;
    at_time:=clock_timestamp();
    if s.authz_version<>2 or s.owner_id<>p_subject or s.creator_participant_id<>p_actor
      or s.archived_at is not null or s.ended_at is not null
      or not private.is_active_program_leader_at(s.program_id,p_actor,at_time)
      or not private.has_active_site_role_at(s.site_id,p_actor,at_time)
      or exists(select 1 from private.official_survey_create_gate where survey_id=s.id)
      or exists(select 1 from private.media_delivery_preparations where survey_id=s.id)
      or exists(select 1 from private.m6_transition_gate where survey_id=s.id)
      or exists(select 1 from private.migrated_disposal_delete_gate where survey_id=s.id)
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    select * into strict receipt from private.official_survey_create_operations
      where survey_id=s.id and live_survey_id=s.id and creator_participant_id=p_actor
        and operation_id=s.client_sync_id and program_id=s.program_id
        and site_id=s.site_id and location_id is not distinct from s.location_id;
    select jsonb_agg(to_jsonb(m) order by m.participant_id) into role_snapshot
      from public.session_memberships m where m.survey_id=s.id;
    select jsonb_agg(to_jsonb(e) order by e.id) into history_snapshot
      from public.session_membership_events e where e.live_survey_id=s.id;
    if jsonb_array_length(role_snapshot) is distinct from 1
      or jsonb_array_length(history_snapshot) is distinct from 1
      or not role_snapshot @> jsonb_build_array(jsonb_build_object('participant_id',p_actor,
        'role','contributor','status','active','generation',1,
        'granted_by_participant_id',p_actor,'grant_reason','official_session_creator','valid_until',null))
      or not history_snapshot @> jsonb_build_array(jsonb_build_object('participant_id',p_actor,
        'actor_participant_id',p_actor,'action','granted','role_after','contributor',
        'status_after','active','generation',1,'reason','official_session_creator'))
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    target_snapshot:=to_jsonb(s);
    relation:='public.surveys';
    owned:=array['public.session_memberships'::regclass,'public.session_membership_events'::regclass,
      'private.official_survey_create_operations'::regclass];
  when 'site' then
    select * into strict v from public.sites where id=p_target for update nowait;
    if v.owner_id<>p_subject or v.creator_participant_id<>p_actor or v.authz_version<>2
      or v.archived_at is not null or not private.is_active_site_steward(v.id,p_actor)
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    select jsonb_agg(to_jsonb(m) order by m.participant_id) into role_snapshot
      from public.site_roles m where m.site_id=v.id;
    select jsonb_agg(to_jsonb(e) order by e.id) into history_snapshot
      from public.site_role_events e where e.live_site_id=v.id;
    if jsonb_array_length(role_snapshot) is distinct from 1
      or jsonb_array_length(history_snapshot) is distinct from 1
      or not role_snapshot @> jsonb_build_array(jsonb_build_object('participant_id',p_actor,
        'role','steward','status','active','generation',1,
        'granted_by_participant_id',p_actor,'grant_reason','initial_v2_site_steward'))
      or not history_snapshot @> jsonb_build_array(jsonb_build_object('participant_id',p_actor,
        'actor_participant_id',p_actor,'action','granted','role_after','steward',
        'generation',1,'reason','initial_v2_site_steward'))
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    target_snapshot:=to_jsonb(v);
    relation:='public.sites';
    owned:=array['public.site_roles'::regclass,'public.site_role_events'::regclass];
  when 'location' then
    select * into strict l from public.locations where id=p_target;
    select * into strict v from public.sites where id=l.site_id for update nowait;
    select * into strict l from public.locations where id=p_target and site_id=v.id for update nowait;
    if l.archived_at is not null or v.archived_at is not null or v.authz_version<>2
      or not private.is_active_site_steward(v.id,p_actor)
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    target_snapshot:=to_jsonb(l);
    relation:='public.locations';
  when 'program' then
    select * into strict p from public.programs where id=p_target for update nowait;
    perform 1 from public.global_administrators
      where participant_id=p_actor and revoked_at is null for share nowait;
    if not found or not private.participant_is_admin_eligible(p_actor)
      or p.created_by_participant_id<>p_actor or p.state<>'active'
    then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
    select jsonb_build_object('id',a.id,'correlation',a.correlation_id)
      into strict history_snapshot
      from public.audit_events a where a.target_type='program' and a.action='program_created'
        and a.target_id=p.id and a.actor_participant_id=p_actor and a.actor_auth_subject=p_subject;
    target_snapshot:=to_jsonb(p);
    relation:='public.programs';
  else
    raise exception 'upper_cleanup_unavailable' using errcode='42501';
  end case;

  select * into strict origin from private.upper_cleanup_origins
    where kind=p_kind and target_id=p_target and subject=p_subject for update nowait;
  if origin.used or exists(select 1 from private.test_delete_parent_provenance
    where parent_kind=p_kind and parent_id=p_target)
  then raise exception 'upper_cleanup_unavailable' using errcode='42501'; end if;
  perform private.upper_cleanup_check_references(relation,p_target,owned);
  return jsonb_build_object('target',target_snapshot,'role',role_snapshot,
    'history',history_snapshot,'operation',receipt.operation_id,'created',origin.recorded_at);
exception when no_data_found then
  raise exception 'upper_cleanup_unavailable' using errcode='42501';
end $$;

create function private.upper_cleanup(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_kind text,p_target uuid,p_request uuid,p_digest text,p_config jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; revision bigint; generation bigint; snapshot jsonb; digest text;
  terminal private.upper_cleanup_terminals%rowtype;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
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

revoke all on function private.upper_cleanup_record_origin(),
  private.upper_cleanup_mark_observation(uuid,uuid), private.upper_cleanup_record_use(),
  private.upper_cleanup_history_edge(),private.upper_cleanup_check_references(regclass,uuid,regclass[]),
  private.upper_cleanup_snapshot(text,uuid,uuid,uuid),
  private.upper_cleanup(uuid,timestamptz,jsonb,uuid,text,text,uuid,uuid,text,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.upper_cleanup(uuid,timestamptz,jsonb,uuid,text,text,uuid,uuid,text,jsonb)
  to test_delete_server;


-- Preserve the existing RPC result type. An exact authorized replay of a
-- retired operation receives an explicit terminal response, never a live ID.
alter function public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)
  set schema private;
revoke all on function private.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)
  from public,anon,authenticated,service_role,test_delete_server;

create function public.create_official_survey(
  p_program_id uuid,p_site_id uuid,p_location_id uuid,p_started_at timestamptz,
  p_time_zone text,p_weather text,p_air_temperature_c numeric,p_notes text,p_client_sync_id uuid
) returns uuid language plpgsql volatile security definer set search_path='' as $$
declare actor record; receipt private.official_survey_create_operations%rowtype;
  terminal private.upper_cleanup_terminals%rowtype; at_time timestamptz;
begin
  -- Serialize the replay decision with regular creation and upper cleanup.
  perform 1 from public.programs where id=p_program_id for update;
  perform 1 from public.sites where id=p_site_id for update;
  select * into actor from private.current_identity();
  select * into receipt from private.official_survey_create_operations
    where creator_participant_id=actor.participant_id and operation_id=p_client_sync_id;
  if found and receipt.live_survey_id is null then
    select * into terminal from private.upper_cleanup_terminals
      where kind='survey' and target_id=receipt.survey_id and creation_operation=receipt.operation_id;
    perform 1 from public.participants p join public.participant_auth_bindings b on b.participant_id=p.id
      join auth.users u on u.id=b.auth_user_id and u.id=b.auth_subject
      where p.id=actor.participant_id and b.id=actor.binding_id
      for share of p,b,u;
    select * into actor from private.current_identity();
    at_time:=clock_timestamp();
    if terminal.subject=auth.uid() and terminal.participant_id=actor.participant_id
      and terminal.binding_id=actor.binding_id and terminal.binding_epoch=actor.binding_epoch
      and actor.auth_kind='permanent' and actor.current_kind='account'
      and private.is_active_program_leader_at(p_program_id,actor.participant_id,at_time)
      and private.has_active_site_role_at(p_site_id,actor.participant_id,at_time)
      and receipt.program_id=p_program_id and receipt.site_id=p_site_id
      and receipt.location_id is not distinct from p_location_id
      and receipt.requested_started_at is not distinct from p_started_at
      and receipt.effective_time_zone=coalesce(nullif(btrim(p_time_zone),''),'Asia/Tokyo')
      and receipt.effective_weather is not distinct from p_weather
      and receipt.effective_air_temperature_c is not distinct from p_air_temperature_c::numeric(5,2)
      and receipt.effective_notes is not distinct from p_notes
    then
      perform private.lock_native_media_resume_session(auth.uid(),
        to_timestamp((auth.jwt()->>'exp')::double precision),(auth.jwt()->>'session_id')::uuid);
      raise exception 'official_session_disposed' using errcode='P0001';
    end if;
    raise exception 'official_session_creation_unavailable' using errcode='42501';
  end if;
  return private.create_official_survey(p_program_id,p_site_id,p_location_id,p_started_at,
    p_time_zone,p_weather,p_air_temperature_c,p_notes,p_client_sync_id);
end $$;

revoke all on function public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)
  from public,anon,service_role,test_delete_server;
grant execute on function public.create_official_survey(uuid,uuid,uuid,timestamptz,text,text,numeric,text,uuid)
  to authenticated;


create function private.upper_cleanup_programs(
  p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,p_config jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid;
begin
  perform private.test_delete_assert_caller();
  actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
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
revoke all on function private.upper_cleanup_programs(uuid,timestamptz,jsonb,uuid,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.upper_cleanup_programs(uuid,timestamptz,jsonb,uuid,jsonb)
  to test_delete_server;

-- Normal Program name correction uses the canonical administrator boundary,
-- independent of cleanup admission. Only the exact name change is mutable.
alter type public.security_audit_action add value 'program_name_corrected';
alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled','participant_provisioned') and target_type::text='participant')
  or (action::text in ('auth_binding_backfilled','auth_binding_created','auth_binding_revoked') and target_type::text='auth_binding')
  or (action::text in ('global_admin_backfilled','global_admin_granted','global_admin_revoked') and target_type::text='global_administrator')
  or (action::text in ('program_created','program_archived','program_name_corrected') and target_type::text='program')
  or (action::text in ('program_leader_granted','program_leader_revoked') and target_type::text='program_role')
  or (action::text in ('survey_authz_upgraded','official_survey_created','official_session_ended','official_session_field_end_corrected') and target_type::text='survey')
  or (action::text in ('site_authz_upgraded','site_archived') and target_type::text='site')
);

create table private.program_name_correction_gate (
  program_id uuid primary key,
  new_name text not null,
  executor_xid xid8 not null default pg_current_xact_id()
);
alter table private.program_name_correction_gate enable row level security;
revoke all on private.program_name_correction_gate from public, anon, authenticated, service_role;

create or replace function private.enforce_program_history()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.id <> old.id or new.created_by_participant_id <> old.created_by_participant_id
    or new.created_at <> old.created_at then
    raise exception 'program_identity_immutable' using errcode='23514';
  end if;
  if new.name <> old.name then
    if old.state<>'active' or (to_jsonb(new)-'name') is distinct from (to_jsonb(old)-'name') then
      raise exception 'program_identity_immutable' using errcode='23514';
    end if;
    delete from private.program_name_correction_gate
      where program_id=old.id and new_name=new.name and executor_xid=pg_current_xact_id_if_assigned();
    if not found then raise exception 'program_identity_immutable' using errcode='23514'; end if;
  end if;
  if old.state='archived' and row(new.state,new.archived_at,new.archived_by_participant_id,new.archive_reason)
    is distinct from row(old.state,old.archived_at,old.archived_by_participant_id,old.archive_reason) then
    raise exception 'program_archive_immutable' using errcode='23514';
  end if;
  return new;
end $$;

create function public.list_program_names_for_administration()
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode='42501';
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id)
    from public.programs where state='active'),'[]'::jsonb);
end $$;

create function public.correct_program_name(p_program_id uuid,p_expected_name text,p_name text,p_reason text)
returns void language plpgsql volatile security definer set search_path='' as $$
declare actor record; program public.programs%rowtype; v_name text:=btrim(p_name); reason text:=btrim(p_reason);
begin
  if (char_length(v_name) between 1 and 200) is not true
    or (char_length(reason) between 1 and 2000) is not true then
    raise exception 'program_name_or_reason_invalid' using errcode='22023';
  end if;
  if not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode='42501';
  end if;
  select * into strict program from public.programs where id=p_program_id and state='active' for update;
  select * into strict actor from private.current_identity();
  perform 1 from public.global_administrators
    where participant_id=actor.participant_id and revoked_at is null for share;
  if not found or not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode='42501';
  end if;
  perform 1 from public.participants p join public.participant_auth_bindings b on b.participant_id=p.id
    join auth.users u on u.id=b.auth_user_id and u.id=b.auth_subject
    where p.id=actor.participant_id and b.id=actor.binding_id for share of p,b,u;
  if not found or not private.current_is_global_administrator() then
    raise exception 'global_administrator_required' using errcode='42501';
  end if;
  if program.name is distinct from p_expected_name then
    raise exception 'program_name_changed' using errcode='40001';
  end if;
  if program.name=v_name then return; end if;
  insert into private.program_name_correction_gate(program_id,new_name) values(p_program_id,v_name);
  update public.programs p set name=v_name where p.id=p_program_id;
  perform private.insert_security_audit('program_name_corrected','participant',actor.participant_id,
    auth.uid(),actor.binding_id,actor.binding_epoch,'program',p_program_id,reason,gen_random_uuid());
end $$;
revoke all on function public.list_program_names_for_administration(),
  public.correct_program_name(uuid,text,text,text) from public, anon, service_role, test_delete_server;
grant execute on function public.list_program_names_for_administration(),
  public.correct_program_name(uuid,text,text,text) to authenticated;

-- Offer ordinary Location corrections for the initial, provably unused scope.
-- The existing safe writer still owns hierarchy checks and the actual update.
create function public.correct_unused_location(
  p_site_id uuid,p_location_id uuid,p_parent_location_id uuid,
  p_location_type public.location_type,p_code text,p_name text
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor record; site public.sites%rowtype;
begin
  site:=private.lock_site_authority_scope(p_site_id);
  select * into strict actor from private.current_identity();
  if site.authz_version<>2 or site.archived_at is not null
    or not private.is_active_site_steward(p_site_id,actor.participant_id)
    then raise exception 'location_correction_unavailable' using errcode='42501'; end if;
  perform 1 from public.locations where id=p_location_id and site_id=p_site_id and archived_at is null for update;
  if not found or not exists(select from private.upper_cleanup_origins
      where kind='location' and target_id=p_location_id and not used)
    or exists(select from private.test_delete_parent_provenance where parent_kind='location' and parent_id=p_location_id)
    then raise exception 'location_correction_unavailable' using errcode='42501'; end if;
  perform private.upper_cleanup_check_references('public.locations',p_location_id,'{}');
  return public.update_location_safe(p_location_id,p_parent_location_id,p_location_type,p_code,p_name);
exception when no_data_found then
  raise exception 'location_correction_unavailable' using errcode='42501';
end $$;
revoke all on function public.correct_unused_location(uuid,uuid,uuid,public.location_type,text,text)
  from public, anon, service_role, test_delete_server;
grant execute on function public.correct_unused_location(uuid,uuid,uuid,public.location_type,text,text)
  to authenticated;

-- Ordinary metadata correction reuses official Session management authority;
-- location, start/end and migrated scientific evidence keep their own gates.
create function private.can_edit_official_survey_metadata(p_survey public.surveys,p_actor uuid)
returns boolean language sql volatile set search_path='' as $$
  select p_survey.authz_version=2 and p_survey.owner_id=auth.uid()
    and p_survey.creator_participant_id=p_actor and p_survey.archived_at is null
    and private.is_effective_program_leader_at(p_survey.program_id,p_actor,clock_timestamp())
    and exists(select from private.official_survey_create_operations
      where live_survey_id=p_survey.id and creator_participant_id=p_actor)
$$;
revoke all on function private.can_edit_official_survey_metadata(public.surveys,uuid)
  from public, anon, authenticated, service_role, test_delete_server;

create function public.get_official_survey_edit_fields(p_survey_id uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare survey public.surveys%rowtype; actor record;
begin
  select * into strict actor from private.current_identity();
  select * into strict survey from public.surveys where id=p_survey_id;
  if actor.auth_kind<>'permanent' or actor.current_kind<>'account'
    or private.can_edit_official_survey_metadata(survey,actor.participant_id) is not true
    then raise exception 'official_survey_metadata_unavailable' using errcode='42501'; end if;
  return jsonb_build_object('weather',survey.weather,'air_temperature_c',survey.air_temperature_c,
    'notes',survey.notes,'updated_at',survey.updated_at);
exception when no_data_found then
  raise exception 'official_survey_metadata_unavailable' using errcode='42501';
end $$;

create function public.update_official_survey_metadata(
  p_survey_id uuid,p_expected_updated_at timestamptz,p_weather text,p_air_temperature_c numeric,p_notes text
) returns void language plpgsql volatile security definer set search_path='' as $$
declare scope record; survey public.surveys%rowtype;
begin
  if char_length(p_weather)>200 or char_length(p_notes)>4000 or
    (p_air_temperature_c is not null and p_air_temperature_c not between -60 and 70) then
    raise exception 'official_survey_metadata_invalid' using errcode='22023';
  end if;
  select * into strict scope from private.lock_official_end_scope(p_survey_id);
  survey:=scope.survey;
  if private.can_edit_official_survey_metadata(survey,scope.participant_id) is not true then
    raise exception 'official_survey_metadata_unavailable' using errcode='42501';
  end if;
  if survey.updated_at is distinct from p_expected_updated_at then
    raise exception 'official_survey_metadata_changed' using errcode='40001';
  end if;
  update public.surveys set weather=p_weather,air_temperature_c=p_air_temperature_c,notes=p_notes
    where id=p_survey_id;
end $$;
revoke all on function public.get_official_survey_edit_fields(uuid),
  public.update_official_survey_metadata(uuid,timestamptz,text,numeric,text)
  from public, anon, service_role, test_delete_server;
grant execute on function public.get_official_survey_edit_fields(uuid),
  public.update_official_survey_metadata(uuid,timestamptz,text,numeric,text) to authenticated;

commit;
