begin;

-- Preserve 0023's correction, identity and edit checks for ordinary writes.
create or replace function private.guard_observation_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_survey public.surveys%rowtype;
  v_identity record;
  v_correction boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_correction := new.survey_id is distinct from old.survey_id;
    if v_correction and not private.observation_survey_gate_matches(
      new.id, old.survey_id, new.survey_id
    ) then
      raise exception 'observations.survey_id cannot be changed' using errcode = '23514';
    end if;
    if new.creator_participant_id <> old.creator_participant_id then
      raise exception 'observation_creator_participant_immutable' using errcode = '23514';
    end if;
  end if;
  v_survey := private.lock_survey_scope(new.survey_id);

  -- media_disposal_ui (confirm) and media_disposal_step (begin/finalize)
  -- validate and lock the live session and full binding in this transaction.
  -- Only owner_preview_disposal_apply marks the active A parent as executor
  -- after checking its fixed closure. Preflight rolls that marker back, and
  -- finalization clears it before returning. No client JWT is installed.
  if tg_op = 'UPDATE' and current_setting('role', true) = 'test_delete_server'
     and old.archived_at is null and new.archived_at is not null then
    perform private.test_delete_assert_caller();
    -- This is disposal, including on an ended official survey. The automatic
    -- updated_at trigger runs later, so no other column may change here.
    if v_survey.authz_version is distinct from 2
       or (to_jsonb(new) - 'archived_at') is distinct from (to_jsonb(old) - 'archived_at')
       or not exists (
         select 1 from private.test_delete_jobs j
         join private.test_delete_scopes s on s.id = j.scope_id
         where j.observation_id = old.id and j.auth_subject = old.owner_id
           and j.target_kind = 'owner_preview_only' and j.state = 'active'
           and j.parent_job_id is null and j.media_id is null
           and j.executor_backend = pg_backend_pid()
           and j.executor_xid = pg_current_xact_id_if_assigned()
           and s.review_observation_id = old.id and s.participant_id = old.creator_participant_id
           and s.auth_subject = j.auth_subject and s.survey_id = old.survey_id
           and s.scope_mode = 'native_media_disposal' and s.enabled
           and j.identity_manifest->>'scope_id' = s.id::text
           and j.identity_manifest->'scope' = private.test_delete_scope_snapshot(s)
           and j.identity_manifest->>'request_id' = j.request_id::text
           and j.identity_manifest @> private.owner_preview_disposal_owner(
             j.auth_subject, s.participant_id, old.id, false)
       ) then
      raise exception 'disposal_unavailable' using errcode = '42501';
    end if;
    return new;
  end if;

  select * into strict v_identity from private.current_identity();
  if tg_op = 'INSERT' then
    new.creator_participant_id := v_identity.participant_id;
  end if;
  if v_survey.authz_version = 1 then
    if v_identity.auth_kind <> 'permanent' or v_survey.owner_id <> auth.uid() then
      raise exception 'legacy_survey_owner_required' using errcode = '42501';
    end if;
  elsif v_survey.authz_version = 2 then
    if v_correction then
      raise exception 'v2_survey_correction_unavailable' using errcode = '42501';
    end if;
    if v_survey.ended_at is not null or v_survey.archived_at is not null
       or not private.has_session_membership(v_survey.id, true) then
      raise exception 'session_contributor_required' using errcode = '42501';
    end if;
  else
    raise exception 'unknown_survey_authz_version' using errcode = '42501';
  end if;
  return new;
end;
$$;

commit;
