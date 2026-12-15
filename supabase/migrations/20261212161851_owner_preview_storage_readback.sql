begin;

-- Hosted Storage checks the exact object's metadata before serving private bytes.
alter policy owner_preview_storage_read on storage.objects
  using (bucket_id='v2-previews' and private.owner_preview_worker_key(name)
    and (storage.allow_only_operation('storage.object.get_authenticated')
      or storage.allow_only_operation('object.get_authenticated_info')
      or storage.allow_only_operation('storage.object.upload')));

commit;
