import { readFile } from "node:fs/promises";
import { Client } from "pg";
import setupRls from "../rls/global-setup";
import { DATABASE_URL, RLS_TEST_MODE } from "../rls/config";

// Raw SQL fixtures have no migration ledger. 0023 and the archive migration
// define the same signature, so compare the complete dollar-quoted bodies.
function observationGuardBody(sql: string) {
  const matches = [
    ...sql
      .replaceAll("\r\n", "\n")
      .matchAll(
        /create or replace function private\.guard_observation_mutation\(\)\s+returns trigger language plpgsql security definer set search_path = '' as \$\$([\s\S]*?)\$\$;/g,
      ),
  ];
  if (matches.length !== 1) throw new Error("Expected one observation guard in the migration");
  return matches[0][1];
}

async function ensureArchiveAuthorization(db: Client) {
  const migration = await readFile(
    "supabase/migrations/20261218142958_owner_preview_archive_authorization.sql",
    "utf8",
  );
  const expected = observationGuardBody(migration);
  const installed = async () => {
    const { rows } = await db.query<{ prosrc: string }>(
      `select p.prosrc from pg_proc p join pg_language l on l.oid = p.prolang
       where p.oid = to_regprocedure('private.guard_observation_mutation()')
         and p.prorettype = 'trigger'::regtype and l.lanname = 'plpgsql'
         and p.provolatile = 'v' and not p.proisstrict and p.prosecdef
         and p.proconfig = array['search_path=""']::text[]`,
    );
    return rows[0]?.prosrc.replaceAll("\r\n", "\n");
  };
  const current = await installed();
  if (current === expected) return;
  const previous = observationGuardBody(
    await readFile("supabase/migrations/0023_v1_observation_survey_correction.sql", "utf8"),
  );
  if (current !== previous)
    throw new Error(
      "Missing or unexpected private.guard_observation_mutation() before 20261218142958",
    );
  await db.query(migration);
  if ((await installed()) !== expected)
    throw new Error("20261218142958 did not install the expected observation guard");
}

export default async function setup() {
  if (!/^(localhost|127\.0\.0\.1)$/.test(new URL(DATABASE_URL).hostname))
    throw new Error("test-delete tests require a disposable loopback database");
  let db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  const empty = !(await db.query("select to_regclass('public.observations') t")).rows[0].t;
  await db.end();
  if (empty) {
    if (RLS_TEST_MODE !== "shim") throw new Error("Reset the disposable stack first");
    await setupRls();
  }
  db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    const hasRetirement = !!(await db.query("select to_regclass('private.original_retirements') t"))
      .rows[0].t;
    // CI deliberately stages historical RLS -> G0/G1 -> M-R1 -> M6-D.
    // Bring that disposable DB to the current M6/M7 baseline before PR1,
    // including removal of 0040's retired fixed real-Survey cohort CHECK.
    // Fresh latest-migration local stacks already have these objects.
    if (!(await db.query("select to_regclass('private.m6_selected_seal_receipts') t")).rows[0].t) {
      for (const file of [
        "20261027002550_m6_d1_private_approval_preflight.sql",
        "20261027005036_m6_d_atomic_approval_writer.sql",
        "20261027035631_m6_m7_selected_survey_cutover.sql",
        "20261028163551_m_r0_v02_derivative_evidence.sql",
        "20261031110724_op1_dedicated_reader.sql",
      ])
        await db.query(await readFile(`supabase/migrations/${file}`, "utf8"));
    }
    if (!(await db.query("select to_regclass('private.test_delete_jobs') t")).rows[0].t)
      await db.query(
        await readFile(
          "supabase/migrations/20261113060524_test_delete_no_media_engine.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile("supabase/migrations/20261113095153_test_delete_owner_ui.sql", "utf8"),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_ui_scope(uuid,uuid,uuid,uuid)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261113151043_test_delete_self_scope_pagination.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.native_v2_thumbnail_source(uuid,timestamptz,jsonb,uuid,uuid)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile("supabase/migrations/20261116144731_native_v2_list_thumbnail.sql", "utf8"),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_photo_target(uuid,timestamptz,jsonb,uuid,uuid)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261117015500_owner_trial_photo_delete_target.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_photo_internal(uuid,text,jsonb)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261117031544_owner_trial_photo_delete_engine.sql",
          "utf8",
        ),
      );
    // CI stages older schemas. Exercise the later video/poster replacement too:
    // photo source and registration must retain the common M4 target fence.
    await db.query(
      await readFile("supabase/migrations/20261117092013_native_v2_video_posters.sql", "utf8"),
    );
    if (
      !(
        await db.query("select to_regprocedure('private.test_delete_bundle_internal(uuid,text)') t")
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261119141523_owner_trial_observation_delete.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.confirm_owner_observation_list(uuid,timestamptz,jsonb,uuid,uuid,jsonb,jsonb,boolean)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261121221020_owner_observation_list_resume.sql",
          "utf8",
        ),
      );
    if (!hasRetirement)
      await db.query(
        await readFile(
          "supabase/migrations/20261122120000_owner_observation_media_confirmation.sql",
          "utf8",
        ),
      );
    if (!(await db.query("select to_regclass('private.owner_preview_receipts') t")).rows[0].t) {
      await db.query(
        await readFile("supabase/migrations/20261124130846_v2_owner_preview_sync.sql", "utf8"),
      );
    }
    if (!hasRetirement)
      await db.query(
        await readFile(
          "supabase/migrations/20261201035410_restore_migrated_owner_media.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.owner_original_custody_inventory(uuid,timestamptz,jsonb,uuid,uuid,uuid)') t",
        )
      ).rows[0].t
    ) {
      await db.query(
        await readFile(
          "supabase/migrations/20261201064250_owner_original_custody_inventory.sql",
          "utf8",
        ),
      );
    }
    if (!hasRetirement)
      await db.query(
        await readFile("supabase/migrations/20261208003508_owner_original_retirement.sql", "utf8"),
      );
    await db.query(
      await readFile(
        "supabase/migrations/20261212161851_owner_preview_storage_readback.sql",
        "utf8",
      ),
    );
    if (!(await db.query("select to_regclass('private.test_delete_owner_accounts') t")).rows[0].t)
      await db.query(
        await readFile(
          "supabase/migrations/20261214035639_t0_ux1_owner_observation_cleanup.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_bundle_ui_fixed(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261214135702_t0_observation_cleanup_history.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_closed_observation_target(uuid,uuid,uuid,uuid,boolean)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261214151613_t0_native_closed_observation.sql",
          "utf8",
        ),
      );
    for (const [relation, file] of [
      ["private.disposal_authority", "20261215043135_remaining_disposal_authority.sql"],
      [
        "private.migrated_disposal_tombstones",
        "20261215043354_migrated_empty_observation_disposal.sql",
      ],
    ])
      if (!(await db.query("select to_regclass($1) t", [relation])).rows[0].t)
        await db.query(await readFile(`supabase/migrations/${file}`, "utf8"));
    if (
      !(
        await db.query(
          "select to_regprocedure('private.test_delete_bundle_ui_before_display(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)') t",
        )
      ).rows[0].t
    )
      await db.query(
        await readFile(
          "supabase/migrations/20261215084555_observation_cleanup_display.sql",
          "utf8",
        ),
      );
    if (!(await db.query("select to_regclass('private.media_disposal_claims') t")).rows[0].t)
      await db.query(
        await readFile("supabase/migrations/20261215085133_migrated_media_disposal.sql", "utf8"),
      );
    // C tests use the final entry point after all of its A/T0 dependencies.
    await db.query(
      await readFile(
        "supabase/migrations/20261217055156_owner_original_retirement_target_drain.sql",
        "utf8",
      ),
    );
    if (!(await db.query("select to_regclass('private.owner_preview_attempts') t")).rows[0].t)
      await db.query(
        await readFile(
          "supabase/migrations/20261217153403_owner_preview_only_disposal.sql",
          "utf8",
        ),
      );
    if (!(await db.query("select to_regclass('private.upper_cleanup_terminals') t")).rows[0].t)
      await db.query(
        await readFile(
          "supabase/migrations/20261217230311_t0_upper_management_disposal.sql",
          "utf8",
        ),
      );
    if (
      !(
        await db.query(
          "select to_regprocedure('private.owner_preview_disposal_archived_history(private.test_delete_jobs)') t",
        )
      ).rows[0].t
    ) {
      await db.query(
        await readFile("supabase/migrations/20261218091602_hold_01_03_disposal.sql", "utf8"),
      );
    }
    await ensureArchiveAuthorization(db);
    // The staged shim does not maintain the Supabase migration ledger.
    if (RLS_TEST_MODE === "shim") {
      await db.query(
        await readFile(
          "supabase/migrations/20261220003837_observation_cleanup_eligibility.sql",
          "utf8",
        ),
      );
    }
    if (
      RLS_TEST_MODE === "shim" &&
      !(
        await db.query(
          "select to_regprocedure('private.search_own_observations_without_attachments(uuid,timestamptz,jsonb,uuid,uuid,timestamptz,timestamptz,boolean,timestamptz,uuid)') t",
        )
      ).rows[0].t
    ) {
      await db.query(
        await readFile(
          "supabase/migrations/20261220041529_observation_attachment_search.sql",
          "utf8",
        ),
      );
    }
  } finally {
    await db.end();
  }
}
