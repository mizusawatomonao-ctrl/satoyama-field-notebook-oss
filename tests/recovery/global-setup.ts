import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Client } from "pg";

/** Also run by the required m6d stage after its unchanged preservation checks. */
export default async function recoverySetup() {
  assert.ok(process.env.DATABASE_URL && process.env.RLS_TEST_MODE);
  assert.match(new URL(process.env.DATABASE_URL).hostname, /^(localhost|127\.0\.0\.1)$/);
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    // Never reapply an older function replacement over a later forward gate.
    if (
      (await db.query("select to_regclass('private.media_upload_resume_permits') present")).rows[0]
        .present
    )
      return;
    // Function replacement must retain owners/ACLs; Storage policies and every
    // existing reservation/receipt/Media row must be byte-for-byte unchanged.
    const snapshot = async () => {
      const rows = [];
      for (const table of [
        "private.media_upload_reservations",
        "private.media_upload_receipts",
        "public.observations",
        "public.media_assets",
        "private.media_creator_attributions",
        "private.protected_media_objects",
        "private.protected_media_object_keys",
      ])
        rows.push(
          (await db.query(`select to_jsonb(t) row from ${table} t order by to_jsonb(t)::text`))
            .rows,
        );
      return {
        functions: (
          await db.query(`select oid,proowner,proacl,prosecdef,proconfig from pg_proc
        where pronamespace in ('private'::regnamespace,'media_upload'::regnamespace) order by oid`)
        ).rows,
        policies: (
          await db.query("select * from pg_policies order by schemaname,tablename,policyname")
        ).rows,
        roles: (await db.query("select * from pg_roles order by oid")).rows,
        rows,
      };
    };
    const before = await snapshot();
    await db.query(
      await readFile("supabase/migrations/20261111164657_r3_media_recovery.sql", "utf8"),
    );
    assert.deepEqual(
      await snapshot(),
      before,
      "Recovery changed existing data, owners, ACLs, roles or policies",
    );
    console.log("[recovery] existing data/IDs/receipts/ACLs/roles/Storage policies unchanged");
  } finally {
    await db.end();
  }
}
