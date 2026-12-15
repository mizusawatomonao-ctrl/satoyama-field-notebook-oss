-- Dormant OP-1 identity. Credentials and LOGIN activation are a separate operation.
-- No PUBLIC/general-role revocation, producer grant, membership or RLS bypass.
-- 2026-11-01 Accepted option A: all rows/columns of these eight tables only,
-- retaining fixed ACCESS SHARE locks. This is an OP-1 least-privilege exception.
-- Merge automatically applies Hosted DDL and requires a separate decision;
-- LOGIN, credentials and end-of-use revocation/session closeout are separate.
begin;

do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='op1_cutover_reader') then
    raise exception 'op1_reader_role_conflict';
  end if;
end $$;
create role op1_cutover_reader nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
do $$ begin
  execute pg_catalog.format('grant connect on database %I to op1_cutover_reader',current_database());
end $$;
grant usage on schema public,private to op1_cutover_reader;
grant select on public.surveys,public.audit_events,
  private.media_cutover_target_registrations,private.media_cutover_approval_audits,
  private.media_storage_seals,private.m6_selected_seal_receipts,
  private.cutover_readiness_artifacts,private.legacy_survey_cutover_completions
  to op1_cutover_reader;

create policy op1_reader_select on public.surveys as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on public.audit_events as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.media_cutover_target_registrations as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.media_cutover_approval_audits as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.media_storage_seals as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.m6_selected_seal_receipts as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.cutover_readiness_artifacts as permissive for select to op1_cutover_reader using(true);
create policy op1_reader_select on private.legacy_survey_cutover_completions as permissive for select to op1_cutover_reader using(true);

commit;
