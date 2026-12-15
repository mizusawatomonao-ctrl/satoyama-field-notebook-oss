-- 0004_storage_buckets
-- Private-storage strategy (DECISIONS §4, §8.1; CLAUDE.md security invariants).
--   * two PRIVATE buckets: media (photos/videos) and source-documents;
--   * objects live under `{owner_id}/...`; storage RLS keys on the first path
--     segment so a user can only see/upload/overwrite inside their own folder;
--   * no client DELETE policy (archive-first, DECISIONS B-12);
--   * file_size_limit is left NULL so the project-wide limit applies. The
--     limit is plan/config dependent (local: supabase/config.toml
--     [storage].file_size_limit = 50MiB; hosted Free plan: 50 MB). It is NOT
--     hard-coded to 200 MB (DECISIONS B-7). See docs/STORAGE_LIMITS.md.
--   * allowed_mime_types is enforced by the Storage API on upload.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  (
    'media',
    'media',
    false,
    null,
    array[
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/heic',
      'image/heif',
      'video/mp4',
      'video/webm'
    ]
  ),
  (
    'source-documents',
    'source-documents',
    false,
    null,
    array[
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/heic',
      'image/heif',
      'text/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    ]
  )
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- storage.objects already has RLS enabled on Supabase. Policies are additive
-- (PERMISSIVE), so only the folders granted below become accessible.
create policy "private_buckets_select_own_folder"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id in ('media', 'source-documents')
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create policy "private_buckets_insert_own_folder"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id in ('media', 'source-documents')
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

-- Update is needed for idempotent re-upload of the same path (upsert on retry).
create policy "private_buckets_update_own_folder"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id in ('media', 'source-documents')
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  )
  with check (
    bucket_id in ('media', 'source-documents')
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );
