-- M5-G1: temporary, bucket-wide legacy JWT embargo. No object/data mutation.
-- Existing PERMISSIVE grants remain: (any applicable allow) AND each restriction.
-- BYPASSRLS/server capabilities and already-issued bearer URLs are separate gates.
begin;

do $$
begin
  if not (select relrowsecurity from pg_class where oid = 'storage.objects'::regclass)
     or exists (select 1 from pg_roles where rolname in ('anon', 'authenticated') and rolbypassrls)
     or (select count(*) from storage.buckets
         where id in ('media', 'source-documents', 'v2-media') and not public) <> 3 then
    raise exception 'm5_g1_storage_security_prerequisite_failed';
  end if;
end;
$$;

create policy m5_g1_media_select_embargo on storage.objects
  as restrictive for select to authenticated
  using (bucket_id <> 'media');

create policy m5_g1_media_insert_embargo on storage.objects
  as restrictive for insert to authenticated
  with check (bucket_id <> 'media');

create policy m5_g1_media_update_embargo on storage.objects
  as restrictive for update to authenticated
  using (bucket_id <> 'media') with check (bucket_id <> 'media');

create policy m5_g1_media_delete_embargo on storage.objects
  as restrictive for delete to authenticated
  using (bucket_id <> 'media');

commit;
