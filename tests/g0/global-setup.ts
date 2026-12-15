import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { DATABASE_URL } from "../rls/config";

/** The previous contract runs first; this required stage applies the freeze. */
export default async function setup() {
  // Unlike ordinary fixture setup this stage installs a global write freeze.
  // Never inherit config.ts's convenient default operator-stack connection.
  if (!process.env.DATABASE_URL || !process.env.RLS_TEST_MODE)
    throw new Error("G0 tests require an explicit isolated DATABASE_URL and RLS_TEST_MODE");
  if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(DATABASE_URL).hostname))
    throw new Error("G0 tests require an isolated loopback database");
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    const installed = (
      await db.query("select to_regprocedure('private.guard_g0_v1_write()') is not null installed")
    ).rows[0].installed;
    if (!installed) {
      // A real pre-freeze synthetic record makes the before/after comparison
      // non-vacuous. Never point this stage at Hosted or an operator's stack.
      const id = randomUUID();
      await db.query("begin");
      await db.query(
        `insert into auth.users(id,email,email_confirmed_at,is_anonymous,raw_user_meta_data,raw_app_meta_data,aud,role)
        values($1,$2,now(),false,'{}','{"provider":"email"}','authenticated','authenticated')`,
        [id, `g0-preservation-${id}@test.local`],
      );
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        JSON.stringify({ sub: id, role: "authenticated", is_anonymous: false }),
      ]);
      const site = (
        await db.query(
          "insert into public.sites(name) values('G0 pre-migration evidence') returning id",
        )
      ).rows[0].id;
      const survey = (
        await db.query("insert into public.surveys(site_id) values($1) returning id", [site])
      ).rows[0].id;
      const observation = (
        await db.query(
          "insert into public.observations(survey_id,notes) values($1,'unaltered scientific evidence') returning id",
          [survey],
        )
      ).rows[0].id;
      await db.query(
        "insert into public.media_assets(observation_id,client_sync_id,media_type,storage_path,mime_type,file_size_bytes,checksum_sha256) values($1,$2,'image',$3,'image/jpeg',3,$4)",
        [observation, randomUUID(), `${id}/original.jpg`, "a".repeat(64)],
      );
      await db.query("commit");
      const tables = [
        "surveys",
        "observations",
        "media_assets",
        "media_derivatives",
        "media_metadata_extractions",
        "place_change_events",
        "observation_time_change_events",
        "observation_survey_change_events",
        "v1_archive_state_events",
        "survey_time_change_events",
      ];
      const snapshot = async () => {
        const result: unknown[] = [];
        for (const table of tables) {
          result.push(
            (
              await db.query(
                `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb) rows from public.${table} t`,
              )
            ).rows[0].rows,
          );
        }
        return result;
      };
      const before = await snapshot();
      const storage = (
        await db.query(
          "select * from pg_policies where schemaname='storage' order by tablename,policyname",
        )
      ).rows;
      await db.query(
        await readFile("supabase/migrations/20261024052828_m5_g0_v1_read_only.sql", "utf8"),
      );
      if (JSON.stringify(await snapshot()) !== JSON.stringify(before))
        throw new Error("G0 mutated scientific records/history");
      if (
        JSON.stringify(
          (
            await db.query(
              "select * from pg_policies where schemaname='storage' order by tablename,policyname",
            )
          ).rows,
        ) !== JSON.stringify(storage)
      )
        throw new Error("G0 changed Storage policies");
      console.log(
        "[g0] pre/post scientific IDs, rows, keys/digests, history and Storage policies identical",
      );
    }
    const triggers = (
      await db.query(
        "select count(*)::int n from pg_trigger where tgname like '%_g0_%' and not tgisinternal and tgenabled='O'",
      )
    ).rows[0].n;
    if (triggers !== 12) throw new Error(`G0 expected 12 active guards, found ${triggers}`);
    console.log(
      "[g0] current freeze installed; all 12 guards active; historical write expectations are not current permissions",
    );
  } finally {
    await db.end();
  }
}
