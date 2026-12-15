import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { hostedEquivalentStorage } from "./storage-fixture";

export default async function resumeSetup() {
  assert.ok(process.env.DATABASE_URL && process.env.RLS_TEST_MODE);
  assert.match(new URL(process.env.DATABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  await hostedEquivalentStorage();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const exists = (
      await db.query("select to_regclass('private.media_upload_resume_permits') present")
    ).rows[0].present;
    if (!exists) {
      const snapshot = async () => {
        const rows = [];
        for (const table of [
          "public.observations",
          "public.media_assets",
          "private.media_upload_reservations",
          "private.media_upload_receipts",
          "private.media_creator_attributions",
          "private.protected_media_objects",
          "private.protected_media_object_keys",
        ])
          rows.push(
            (await db.query(`select to_jsonb(t) row from ${table} t order by to_jsonb(t)::text`))
              .rows,
          );
        return {
          rows,
          policies: (
            await db.query("select * from pg_policies order by schemaname,tablename,policyname")
          ).rows,
          roles: (await db.query("select * from pg_roles order by oid")).rows,
          helper: (
            await db.query(
              "select proowner,proacl from pg_proc where oid='media_upload.may_insert_reserved_object(text,text)'::regprocedure",
            )
          ).rows,
        };
      };
      const before = await snapshot();
      await db.query(
        await readFile("supabase/migrations/20261111234630_r3_expired_media_resume.sql", "utf8"),
      );
      assert.deepEqual(
        await snapshot(),
        before,
        "Resume migration changed old data, permissions, policies or roles",
      );
      assert.equal(
        (await db.query("select count(*)::int n from private.media_upload_resume_permits")).rows[0]
          .n,
        0,
      );
      console.log(
        "[resume] original data/IDs/expiries/receipts/policies/roles preserved; zero permits after migration",
      );
    }
  } finally {
    await db.end();
  }
}
