\set ON_ERROR_STOP on
-- Only run against the disposable schema bootstrapped for this test.
select current_database()='t0_final' as fixture_database \gset
\if :fixture_database
\else
  \quit 1
\endif

begin;
create role t0_upper_fixture_login login noinherit;
grant test_delete_server to t0_upper_fixture_login;
create temp table fixture (
  subject uuid, actor uuid, session uuid, binding jsonb, config jsonb,
  program uuid, survey_program uuid, site uuid, survey_site uuid, location uuid,
  blocked uuid, survey uuid, operation uuid, legacy uuid, used_survey uuid, rollback_site uuid,
  edit_request uuid, before_edit text, leader_subject uuid, leader_actor uuid,
  suspended_request uuid, suspended_digest text, before_suspension jsonb
);
insert into fixture(subject,session,operation,leader_subject)
  values(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid());
grant select,update on fixture to authenticated,test_delete_server;
insert into auth.users(id,email,email_confirmed_at,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
  select id,id||'@t0-fixture.test',now(),false,'{}','{"provider":"email"}','authenticated','authenticated'
  from fixture cross join lateral (values (subject),(leader_subject)) actors(id);
update fixture f set actor=p.id from public.participants p where p.legacy_profile_id=f.subject;
update fixture f set leader_actor=p.id from public.participants p where p.legacy_profile_id=f.leader_subject;
insert into public.global_administrators(participant_id,grant_reason) select actor,'synthetic fixture' from fixture;
insert into auth.sessions(id,user_id) select session,subject from fixture;
select private.test_delete_manage_owner_account(subject,actor,true) from fixture;
select set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role','authenticated','is_anonymous',false)::text,true) from fixture;
set local role authenticated;
update fixture set binding=(select jsonb_build_array(
  d.installation_id,d.auth_context_id,d.participant_id,d.binding_id,d.binding_epoch,d.auth_kind)
  from public.ensure_device_installation_context(gen_random_uuid()) d);
update fixture set program=public.create_program('Empty Program','synthetic fixture'),
  survey_program=public.create_program('Survey Program','synthetic fixture'),
  site=public.create_site_v2('Empty Site'), survey_site=public.create_site_v2('Survey Site'),
  rollback_site=public.create_site_v2('Rollback Site');
select public.grant_program_leader(survey_program,actor,null,'synthetic fixture') from fixture;
select public.grant_program_leader(survey_program,leader_actor,null,'synthetic fixture') from fixture;
update fixture set location=public.create_location_v2(survey_site,null,'area',null,'Empty Location'),
  blocked=public.create_location_v2(survey_site,null,'area',null,'Blocked Location');
do $$
declare f record;
begin
  select * into f from fixture;
  if not public.list_program_names_for_administration() @> jsonb_build_array(
      jsonb_build_object('id',f.program,'name','Empty Program'))
  then raise exception 'admin name list missing its target'; end if;
  perform public.correct_program_name(f.program,'Empty Program','Corrected Program','synthetic correction');
  begin
    perform public.correct_program_name(f.program,'Empty Program','Stale rename','synthetic stale correction');
    raise exception 'stale Program name accepted';
  exception when serialization_failure then null;
  end;
  if public.correct_unused_location(f.survey_site,f.location,null,'area','P1','Corrected Location')->>'name'
    is distinct from 'Corrected Location' then raise exception 'regular Location edit failed'; end if;
  begin
    perform public.correct_unused_location(f.survey_site,f.location,f.location,'area',null,'Self parent');
    raise exception 'Location edit allowed a cycle';
  exception when check_violation then null;
  end;
  begin
    perform public.correct_unused_location(f.site,f.location,null,'area',null,'Wrong Site');
    raise exception 'Location edit accepted a mismatched Site';
  exception when insufficient_privilege then null;
  end;
end $$;
update fixture set survey=public.create_official_survey(
  survey_program,survey_site,null,null,'Asia/Tokyo',null,null,null,operation),
  used_survey=public.create_official_survey(
    survey_program,survey_site,null,null,'Asia/Tokyo',null,null,null,gen_random_uuid());
do $$
declare id uuid; fields jsonb;
begin
  select survey into id from fixture;
  fields:=public.get_official_survey_edit_fields(id);
  perform public.update_official_survey_metadata(id,(fields->>'updated_at')::timestamptz,
    '晴れ',18.75,'synthetic field metadata');
  if not public.get_official_survey_edit_fields(id) @> '{"weather":"晴れ","air_temperature_c":18.75,"notes":"synthetic field metadata"}'
  then raise exception 'regular Survey edit failed'; end if;
  begin
    perform public.update_official_survey_metadata(id,'2000-01-01',null,null,null);
    raise exception 'stale Survey metadata accepted';
  exception when serialization_failure then null;
  end;
end $$;
insert into public.observations(survey_id,client_sync_id)
  select used_survey,gen_random_uuid() from fixture;
reset role;
select set_config('request.jwt.claims',jsonb_build_object('sub',leader_subject,'role','authenticated','is_anonymous',false)::text,true) from fixture;
set local role authenticated;
do $$
begin
  begin
    perform public.list_program_names_for_administration();
    raise exception 'Program leader received the administrator list';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.correct_program_name(survey_program,'Survey Program','Unauthorized rename','synthetic denial') from fixture;
    raise exception 'Program leader was allowed to rename a Program';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.get_official_survey_edit_fields(survey) from fixture;
    raise exception 'unrelated Program leader received Survey edit fields';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;
-- Simulate a historic child that is gone. Trusted fixture setup bypasses the
-- dedicated child delete path after the canonical INSERT has recorded use.
set local session_replication_role='replica';
delete from public.observations where survey_id=(select used_survey from fixture);
set local session_replication_role='origin';
-- A current dependency with CASCADE remains a blocker even when it is
-- introduced by a later schema revision.
create table public.upper_fixture_dependency(location_id uuid references public.locations(id) on delete cascade);
insert into public.upper_fixture_dependency select blocked from fixture;
create function public.upper_fixture_reject_site() returns trigger language plpgsql as $$
begin
  if old.name='Rollback Site' then raise exception 'fixture_rollback' using errcode='23503'; end if;
  return old;
end $$;
create trigger upper_fixture_reject_site before delete on public.sites
  for each row execute function public.upper_fixture_reject_site();
select set_config('request.jwt.claims','{}',true);
insert into public.programs(name,created_by_participant_id)
  select 'History absent',actor from fixture returning id \gset
update fixture set legacy=:'id';

set local session authorization t0_upper_fixture_login;
set local role test_delete_server;
do $$
declare f record;
begin
  select * into f from fixture;
  begin
    perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'preview',
      'program',f.program,gen_random_uuid(),null,null);
    raise exception 'disabled admission accepted';
  exception when insufficient_privilege then null;
  end;
end $$;
reset session authorization;
reset role;

select private.disposal_configure(1,array['upper_location','upper_program','upper_site','upper_survey'],'t0_upper_fixture_login');
update fixture set config='{"version":1,"generation":"2","types":["upper_location","upper_program","upper_site","upper_survey"]}';
update fixture set edit_request=gen_random_uuid();

-- Preview and finalize are separate calls. Keep the session row intact while
-- the account is suspended; compare all affected records after the refusal.
create temp view suspension_state as
select jsonb_build_object(
  'survey',(select to_jsonb(s) from public.surveys s where s.id=f.survey),
  'memberships',(select jsonb_agg(to_jsonb(m) order by m.participant_id) from public.session_memberships m where m.survey_id=f.survey),
  'roles',(select jsonb_agg(to_jsonb(r) order by to_jsonb(r)::text) from public.site_roles r where r.site_id=f.survey_site),
  'membership_events',(select jsonb_agg(to_jsonb(e) order by to_jsonb(e)::text) from public.session_membership_events e where e.survey_id=f.survey),
  'creation',(select to_jsonb(o) from private.official_survey_create_operations o where o.survey_id=f.survey),
  'origin',(select to_jsonb(o) from private.upper_cleanup_origins o where o.kind='survey' and o.target_id=f.survey),
  'terminal',(select to_jsonb(t) from private.upper_cleanup_terminals t where t.kind='survey' and t.target_id=f.survey),
  'tombstones',(select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text) from private.test_delete_tombstones t where t.target_id=f.survey),
  'session',(select to_jsonb(s) from auth.sessions s where s.id=f.session)
) state from fixture f;
update fixture set suspended_request=gen_random_uuid();
set local session authorization t0_upper_fixture_login;
set local role test_delete_server;
update fixture set suspended_digest=private.upper_cleanup(subject,'2099-01-01',binding,session,
  'preview','survey',survey,suspended_request,null,config)->>'digest';
reset session authorization;
reset role;
update fixture set before_suspension=(select state from suspension_state);
update auth.users set banned_until=clock_timestamp()+interval '1 hour' where id=(select subject from fixture);
set local session authorization t0_upper_fixture_login;
set local role test_delete_server;
do $$
declare f record;
begin
  select * into f from fixture;
  if (f.suspended_digest ~ '^[a-f0-9]{64}$') is distinct from true then
    raise exception 'suspension case requires a successful preview';
  end if;
  begin
    perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,
      'confirm','survey',f.survey,f.suspended_request,f.suspended_digest,f.config);
    raise exception 'suspended account was permitted to finalize';
  exception when insufficient_privilege then null;
  end;
end $$;
reset session authorization;
reset role;
do $$
begin
  if (select state from suspension_state) is distinct from (select before_suspension from fixture) then
    raise exception 'refused finalization changed the session, parent, role, provenance or terminal';
  end if;
end $$;
update auth.users set banned_until=null where id=(select subject from fixture);

-- The eligible parent paths also run when A and the existing disposal types
-- are present in the same authority configuration.
select private.disposal_configure(2,array['migrated_empty_observation','migrated_media','mixed_observation',
  'owner_preview_only','retired_preview','upper_location','upper_program','upper_site','upper_survey'],
  't0_upper_fixture_login');
update fixture set config='{"version":1,"generation":"3","types":["migrated_empty_observation","migrated_media","mixed_observation","owner_preview_only","retired_preview","upper_location","upper_program","upper_site","upper_survey"]}';
set local session authorization t0_upper_fixture_login;
set local role test_delete_server;
update fixture set before_edit=private.upper_cleanup(subject,'2099-01-01',binding,session,
  'preview','site',site,edit_request,null,config)->>'digest';
reset session authorization;
reset role;
select set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role','authenticated','is_anonymous',false)::text,true) from fixture;
set local role authenticated;
select public.update_site_safe(site,'Renamed Site',null,'{}') from fixture;
reset role;

set local session authorization t0_upper_fixture_login;
set local role test_delete_server;
do $$
declare f record; t record; request uuid; result jsonb; digest text;
begin
  select * into f from fixture;
  if private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'confirm',
      'site',f.site,f.edit_request,f.before_edit,f.config)->>'status' is distinct from 'review_again'
  then raise exception 'target edit did not invalidate the preview'; end if;
  if private.upper_cleanup_programs(f.subject,'2099-01-01',f.binding,f.session,f.config)->>'status' <> 'programs'
  then raise exception 'authorized program list failed'; end if;
  for t in select * from (values ('location',f.location),('site',f.site),('survey',f.survey),('program',f.program)) a(kind,id)
  loop
    request:=gen_random_uuid();
    result:=private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'preview',
      t.kind,t.id,request,null,f.config);
    digest:=result->>'digest';
    if result->>'status' is distinct from 'preview' or digest !~ '^[a-f0-9]{64}$'
    then raise exception 'missing preview for %',t.kind; end if;
    result:=private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'confirm',
      t.kind,t.id,request,repeat('0',64),f.config);
    if result->>'status' is distinct from 'review_again' then raise exception 'stale digest accepted'; end if;
    result:=private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'confirm',
      t.kind,t.id,request,digest,f.config);
    if result->>'status' is distinct from 'done' then raise exception 'confirm failed for %',t.kind; end if;
    if private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'confirm',t.kind,t.id,
      request,digest,f.config) is distinct from result
    then raise exception 'same confirmation did not reuse its terminal'; end if;
    if private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'inspect',t.kind,t.id,
      request,null,null) is distinct from result
    then raise exception 'same-request read-back failed'; end if;
    begin
      perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,'inspect',
        t.kind,gen_random_uuid(),request,null,null);
      raise exception 'cross-target replay accepted';
    exception when insufficient_privilege then null;
    end;
  end loop;

  request:=gen_random_uuid();
  digest:=private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,
    'preview','site',f.rollback_site,request,null,f.config)->>'digest';
  begin
    perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,
      'confirm','site',f.rollback_site,request,digest,f.config);
    raise exception 'fixture should have failed after the history detach';
  exception when insufficient_privilege then null;
  end;
  if private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,
    'inspect','site',f.rollback_site,request,null,null)->>'status' is distinct from 'needs_check'
  then raise exception 'rolled-back request acquired a terminal'; end if;

  for t in select * from (values ('location',f.blocked),('program',f.legacy),
    ('program',f.survey_program),('survey',f.used_survey)) a(kind,id)
  loop
    begin
      perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,f.session,
        'preview',t.kind,t.id,gen_random_uuid(),null,f.config);
      raise exception 'protected closure accepted';
    exception when insufficient_privilege then null;
    end;
  end loop;
  begin
    perform private.upper_cleanup(f.subject,'2099-01-01',f.binding,gen_random_uuid(),
      'preview','location',f.blocked,gen_random_uuid(),null,f.config);
    raise exception 'invalid session accepted';
  exception when insufficient_privilege then null;
  end;
end $$;
reset session authorization;
reset role;

do $$
declare f record;
begin
  select * into f from fixture;
  if exists(select from public.programs where id=f.program)
    or exists(select from public.sites where id=f.site)
    or exists(select from public.surveys where id=f.survey)
    or exists(select from public.locations where id=f.location)
    or not exists(select from public.locations where id=f.blocked)
    or not exists(select from public.sites where id=f.survey_site)
    or not exists(select from public.sites where id=f.rollback_site)
    or not exists(select from public.site_roles where site_id=f.rollback_site)
    or not exists(select from public.site_role_events where live_site_id=f.rollback_site)
    or not exists(select from private.upper_cleanup_origins where kind='survey' and target_id=f.used_survey and used)
    or not exists(select from public.upper_fixture_dependency where location_id=f.blocked)
    or not exists(select from public.session_membership_events where survey_id=f.survey and live_survey_id is null)
    or not exists(select from public.site_role_events where site_id=f.site and live_site_id is null)
    or not exists(select from private.official_survey_create_operations where survey_id=f.survey and live_survey_id is null)
    or not exists(select from public.audit_events where target_type='program' and target_id=f.program
      and action='program_name_corrected' and actor_participant_id=f.actor)
    or (select count(*) from private.upper_cleanup_terminals where subject=f.subject)<>4
  then raise exception 'terminal and live/audit conservation failed'; end if;
end $$;
select set_config('request.jwt.claims',jsonb_build_object('sub',subject,'role','authenticated',
  'is_anonymous',false,'session_id',session,'exp',extract(epoch from now()+interval '1 hour'))::text,true) from fixture;
set local role authenticated;
do $$
declare f record;
begin
  select * into f from fixture;
  begin
    perform public.create_official_survey(f.survey_program,f.survey_site,null,null,'Asia/Tokyo',null,null,null,f.operation);
    raise exception 'official replay unexpectedly returned a live ID';
  exception when raise_exception then
    if sqlerrm<>'official_session_disposed' then raise; end if;
  end;
end $$;
reset role;
rollback;
\echo PASS upper management DB-only representative fixture
