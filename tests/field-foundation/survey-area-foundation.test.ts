import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claims } from "../fixtures/m3-media";
import { admin as fixtureAdmin, closeDb } from "../fixtures/m4-delivery";
import { DATABASE_URL, RLS_TEST_MODE } from "../rls/config";
import { admin, createTestUser, deleteTestUsers, queryAs, type TestUser } from "../rls/db";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "../stack/config";

const tables = {
  survey_area_schemes: "id",
  survey_area_scheme_versions: "id",
  survey_areas: "id",
  survey_area_location_links: "area_id",
};
const apiRoles = ["anon", "authenticated", "service_role"];
const privateRoles = [
  "authenticator",
  "m6_approval_writer",
  "media_delivery_server",
  "media_storage_classifier",
  "media_upload_policy_reader",
  "media_upload_server",
  "op1_cutover_reader",
  "test_delete_server",
];

const insertVersion = `insert into private.survey_area_scheme_versions(scheme_id, revision_no, edition_label)
  values ($1, $2, 'Draft') returning id`;
const insertArea = `insert into private.survey_areas(scheme_version_id, code, label, area_type, display_order)
  values ($1, $2, 'Synthetic area', 'section', 0) returning id`;
const insertLink = `insert into private.survey_area_location_links(area_id, location_id, relation)
  values ($1, $2, 'contains')`;
const publish = `update private.survey_area_scheme_versions set state = 'published',
  published_by = $2, published_at = clock_timestamp(), effective_from = date '2026-01-01',
  change_reason = 'Synthetic publication' where id = $1`;
const retire = `update private.survey_area_scheme_versions set state = 'retired',
  retired_by = $2, retired_at = clock_timestamp(), retired_reason = 'Superseded' where id = $1`;

const users: TestUser[] = [];
const committedSchemes: string[] = [];
let owner: TestUser;
let outsider: TestUser;
let participant: string;
let program: string;
let anotherProgram: string;
let field: string;
let anotherField: string;
let location: string;
let secondLocation: string;
let foreignLocation: string;

beforeAll(async () => {
  const db = new URL(DATABASE_URL);
  if (
    !["127.0.0.1", "localhost"].includes(db.hostname) ||
    !(RLS_TEST_MODE === "shim"
      ? db.pathname.endsWith("_test")
      : process.env.PREVIEW_DISPOSABLE_STACK === "true")
  ) {
    throw new Error("F1 tests require a disposable local database");
  }

  // The existing CI regression job stages historical migrations before its current tests.
  const { rows } = await admin.query("select to_regclass('private.survey_areas') as f1");
  if (!rows[0].f1) {
    await admin.query(
      await readFile("supabase/migrations/20261201024529_f1_survey_area_foundation.sql", "utf8"),
    );
  }

  users.push((owner = await createTestUser("f1-owner")));
  users.push((outsider = await createTestUser("f1-outsider")));
  participant = (
    await admin.query(
      "select participant_id from public.participant_auth_bindings where auth_subject = $1",
      [owner.id],
    )
  ).rows[0].participant_id;
  [program, anotherProgram] = (
    await admin.query<{ id: string }>(
      `insert into public.programs(name, created_by_participant_id)
       values ('F1 Program', $1), ('F1 Second Program', $1) returning id`,
      [participant],
    )
  ).rows.map(({ id }) => id);
  field = (await queryAs(owner, "select public.create_site_v2('F1 Field') as id")).rows[0].id;
  anotherField = (await queryAs(owner, "select public.create_site_v2('F1 Other Field') as id"))
    .rows[0].id;
  const createLocation = async (site: string, name: string) =>
    (
      await queryAs(owner, "select public.create_location_v2($1, null, 'route', null, $2) as id", [
        site,
        name,
      ])
    ).rows[0].id as string;
  location = await createLocation(field, "F1 Location");
  secondLocation = await createLocation(field, "F1 Second Location");
  foreignLocation = await createLocation(anotherField, "F1 Other Location");
});

afterAll(async () => {
  try {
    if (committedSchemes.length) {
      const db = await fixtureAdmin.connect();
      try {
        await db.query("begin");
        // As in the existing append-only fixture cleanup, bypass guards only
        // for teardown of the exact synthetic rows committed for the lock tests.
        await db.query("set local session_replication_role = 'replica'");
        await db.query(
          `delete from private.survey_area_location_links where area_id in (
             select a.id from private.survey_areas a join private.survey_area_scheme_versions v
               on v.id = a.scheme_version_id where v.scheme_id = any($1::uuid[]))`,
          [committedSchemes],
        );
        await db.query(
          `delete from private.survey_areas where scheme_version_id in (
             select id from private.survey_area_scheme_versions where scheme_id = any($1::uuid[]))`,
          [committedSchemes],
        );
        await db.query(
          "delete from private.survey_area_scheme_versions where scheme_id = any($1::uuid[])",
          [committedSchemes],
        );
        await db.query("delete from private.survey_area_schemes where id = any($1::uuid[])", [
          committedSchemes,
        ]);
        await db.query("commit");
      } finally {
        await db.query("rollback");
        db.release();
      }
    }
    await deleteTestUsers(users);
  } finally {
    await closeDb();
  }
});

async function inTransaction(run: (db: PoolClient) => Promise<void>) {
  const db = await admin.connect();
  try {
    await db.query("begin");
    await run(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}

async function rejected(
  db: PoolClient,
  code: string,
  sql: string,
  values: string[] = [],
  message?: string,
) {
  await db.query("savepoint f1_rejection");
  try {
    await expect(db.query(sql, values)).rejects.toMatchObject(
      message ? { code, message } : { code },
    );
  } finally {
    await db.query("rollback to savepoint f1_rejection");
    await db.query("release savepoint f1_rejection");
  }
}

async function createScheme(db: PoolClient, siteId = field) {
  return (
    await db.query<{ id: string }>(
      `insert into private.survey_area_schemes(program_id, site_id, creator_participant_id, name)
       values ($1, $2, $3, 'Synthetic scheme') returning id`,
      [program, siteId, participant],
    )
  ).rows[0].id;
}

const version = async (db: PoolClient, scheme: string, revision: number) =>
  (await db.query<{ id: string }>(insertVersion, [scheme, revision])).rows[0].id;
const area = async (db: PoolClient, versionId: string, code: string) =>
  (await db.query<{ id: string }>(insertArea, [versionId, code])).rows[0].id;

it("creates four empty owner-only tables with RLS and no policies", async () => {
  const result = await admin.query(
    `select c.relname, c.relrowsecurity, c.relowner::regrole::text as owner,
       exists (select 1 from pg_policy p where p.polrelid = c.oid) as has_policy,
       exists (select 1 from aclexplode(c.relacl) a where a.grantee <> c.relowner) as extra_grantee
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'private' and c.relname = any($1::text[])`,
    [Object.keys(tables)],
  );
  expect(result.rows).toHaveLength(4);
  for (const row of result.rows) {
    expect(row).toMatchObject({
      relrowsecurity: true,
      owner: "postgres",
      has_policy: false,
      extra_grantee: false,
    });
    expect((await admin.query(`select 1 from private.${row.relname} limit 1`)).rows).toEqual([]);
  }
  const { rows } = await admin.query(
    `select r.rolname, c.relname, has_schema_privilege(r.oid, c.relnamespace, 'USAGE') as schema_usage,
       has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as access,
       pg_has_role(r.oid, c.relowner, 'SET') as can_assume_owner
     from pg_roles r cross join pg_class c
     where r.rolname = any($1::text[]) and c.relnamespace = 'private'::regnamespace
       and c.relname = any($2::text[])`,
    [[...apiRoles, ...privateRoles], Object.keys(tables)],
  );
  expect(rows.length).toBeGreaterThanOrEqual(4 * apiRoles.length);
  for (const row of rows) {
    expect(row).toMatchObject({ access: false, can_assume_owner: false });
    if (apiRoles.includes(row.rolname)) expect(row.schema_usage).toBe(false);
  }

  const db = await fixtureAdmin.connect();
  try {
    const roles = [...apiRoles, "media_delivery_server"];
    for (const role of roles) {
      await db.query("begin");
      await db.query(`set local role ${role}`);
      for (const [table, key] of Object.entries(tables)) {
        const target = `private.${table}`;
        for (const sql of [
          `select * from ${target}`,
          `insert into ${target} default values`,
          `update ${target} set ${key} = null where false`,
          `delete from ${target} where false`,
          `truncate ${target}`,
        ]) {
          await rejected(db, "42501", sql);
        }
      }
      await db.query("rollback");
    }
  } finally {
    await db.query("rollback");
    db.release();
  }
});

it("allows editable drafts, optional and many-to-many links, and same-Field reparenting", async () => {
  await inTransaction(async (db) => {
    const scheme = await createScheme(db);
    const sameFieldScheme = await createScheme(db);
    const a = await version(db, scheme, 1);
    const b = await version(db, sameFieldScheme, 1);
    const firstArea = await area(db, a, "A");
    const secondArea = await area(db, b, "B");
    const unusedArea = await area(db, b, "A");
    await db.query("delete from private.survey_areas where id = $1", [unusedArea]);
    await db.query(insertLink, [firstArea, location]);
    await db.query(insertLink, [firstArea, secondLocation]);
    await db.query(insertLink, [secondArea, location]);
    await db.query(
      "update private.survey_areas set scheme_version_id = $2, label = 'Edited' where id = $1",
      [firstArea, b],
    );
    await db.query(
      `update private.survey_area_location_links set area_id = $3, relation = 'intersects'
       where area_id = $1 and location_id = $2`,
      [firstArea, secondLocation, secondArea],
    );
    expect(
      (
        await db.query(
          "select site_id, relation from private.survey_area_location_links where area_id = $1 and location_id = $2",
          [secondArea, secondLocation],
        )
      ).rows,
    ).toEqual([{ site_id: field, relation: "intersects" }]);
    await db.query(
      "delete from private.survey_area_location_links where area_id = $1 and location_id = $2",
      [secondArea, secondLocation],
    );
    expect(
      (await db.query("select count(*)::int n from private.survey_area_location_links")).rows[0].n,
    ).toBe(2);
  });
});

it("rejects invalid parents, duplicate keys, and every path to a cross-Field link", async () => {
  await inTransaction(async (db) => {
    const scheme = await createScheme(db);
    const foreignScheme = await createScheme(db, anotherField);
    const draft = await version(db, scheme, 1);
    const foreignDraft = await version(db, foreignScheme, 1);
    const a = await area(db, draft, "A");
    const unlinked = await area(db, draft, "unlinked");
    const missing = randomUUID();
    await db.query(insertLink, [a, location]);

    for (const [column, other] of [
      ["program_id", anotherProgram],
      ["site_id", anotherField],
    ]) {
      await rejected(
        db,
        "23514",
        `update private.survey_area_schemes set ${column} = $2 where id = $1`,
        [scheme, other],
      );
    }
    await rejected(
      db,
      "23514",
      "update private.survey_area_scheme_versions set scheme_id = $2 where id = $1",
      [draft, foreignScheme],
    );
    await rejected(
      db,
      "23514",
      "update private.survey_area_scheme_versions set revision_no = 2 where id = $1",
      [draft],
    );
    await rejected(db, "23514", "delete from private.survey_area_scheme_versions where id = $1", [
      draft,
    ]);
    await rejected(db, "23505", insertVersion.replace("$2", "1"), [scheme]);
    await rejected(db, "23503", insertVersion.replace("$2", "2"), [missing]);
    await rejected(db, "23505", insertArea, [draft, "A"]);
    await rejected(db, "23503", insertArea, [missing, "X"]);
    await rejected(db, "23505", insertLink.replace("contains", "intersects"), [a, location]);
    await rejected(db, "23503", insertLink, [missing, location]);
    await rejected(db, "23503", insertLink, [a, missing]);
    await rejected(
      db,
      "23514",
      insertLink,
      [a, foreignLocation],
      "survey_area_location_field_mismatch",
    );
    await rejected(
      db,
      "23514",
      `update private.survey_area_location_links set location_id = $2 where area_id = $1`,
      [a, foreignLocation],
    );
    await rejected(
      db,
      "23503",
      `update private.survey_areas set scheme_version_id = $2 where id = $1`,
      [a, foreignDraft],
    );
    await rejected(
      db,
      "23514",
      `update public.locations set site_id = $2 where id = $1`,
      [location, anotherField],
      "location_site_immutable",
    );
    await rejected(db, "23503", "delete from public.locations where id = $1", [location]);
    await rejected(db, "23503", "delete from private.survey_area_schemes where id = $1", [scheme]);
    await rejected(db, "23503", "delete from public.programs where id = $1", [program]);
    for (const parents of [
      [missing, field, participant],
      [program, missing, participant],
      [program, field, missing],
    ]) {
      await rejected(
        db,
        "23503",
        `insert into private.survey_area_schemes(program_id,site_id,creator_participant_id,name)
        values ($1,$2,$3,'Invalid parent')`,
        parents,
      );
    }

    await db.query("update private.survey_areas set scheme_version_id = $2 where id = $1", [
      unlinked,
      foreignDraft,
    ]);
    await rejected(db, "23514", insertLink, [unlinked, location]);
    await db.query(insertLink, [unlinked, foreignLocation]);
    await rejected(
      db,
      "23514",
      `update private.survey_area_location_links set area_id = $2 where area_id = $1`,
      [a, unlinked],
    );
  });
});

it("enforces the state machine, canonical actors, dates, and reasons", async () => {
  await inTransaction(async (db) => {
    const scheme = await createScheme(db);
    const draft = await version(db, scheme, 1);
    for (const state of ["published", "retired"]) {
      await rejected(
        db,
        "23514",
        `insert into private.survey_area_scheme_versions(scheme_id,revision_no,edition_label,state)
        values ($1,2,'Direct creation',$2)`,
        [scheme, state],
        "survey_area_version_must_start_draft",
      );
    }
    const update = "update private.survey_area_scheme_versions set";
    for (const patch of [
      "published_at = now()",
      "retired_reason = 'premature'",
      "state = 'retired'",
      "state = 'published'",
    ]) {
      await rejected(db, "23514", `${update} ${patch} where id = $1`, [draft]);
    }
    await rejected(db, "23514", publish.replace("date '2026-01-01'", "null"), [draft, participant]);
    await rejected(db, "23514", publish.replace("Synthetic publication", " "), [
      draft,
      participant,
    ]);
    await rejected(db, "23503", publish, [draft, randomUUID()]);
    await db.query(publish, [draft, participant]);
    await rejected(db, "23514", `${update} state = 'draft' where id = $1`, [draft]);
    await rejected(
      db,
      "23514",
      retire.replace("clock_timestamp()", "published_at - interval '1 second'"),
      [draft, participant],
    );
    await rejected(db, "23514", retire.replace("Superseded", " "), [draft, participant]);
    await rejected(db, "23503", retire, [draft, randomUUID()]);
    await db.query(retire, [draft, participant]);
    await rejected(db, "23514", publish, [draft, participant]);
    await rejected(db, "23514", `${update} state = 'draft' where id = $1`, [draft]);
  });
});

it("freezes a published or retired version and its entire child set", async () => {
  await inTransaction(async (db) => {
    const scheme = await createScheme(db);
    const frozen = await version(db, scheme, 1);
    const draft = await version(db, scheme, 2);
    const target = await area(db, frozen, "A");
    const editable = await area(db, draft, "B");
    await db.query(insertLink, [target, location]);
    await db.query(insertLink, [editable, secondLocation]);
    await db.query(publish, [frozen, participant]);

    for (const state of ["published", "retired"]) {
      if (state === "retired") {
        await rejected(
          db,
          "23514",
          retire.replace("where id", ", edition_label = 'Edited' where id"),
          [frozen, participant],
        );
        await rejected(
          db,
          "23514",
          retire.replace(
            "where id",
            ", published_at = published_at - interval '1 second' where id",
          ),
          [frozen, participant],
        );
        await db.query(retire, [frozen, participant]);
      }
      await rejected(
        db,
        "23514",
        "update private.survey_area_scheme_versions set source_ref = 'Edited' where id = $1",
        [frozen],
      );
      await rejected(db, "23514", "delete from private.survey_area_scheme_versions where id = $1", [
        frozen,
      ]);
      await rejected(db, "23514", insertArea, [frozen, "new"]);
      await rejected(db, "23514", insertLink, [target, secondLocation]);
      await rejected(
        db,
        "23514",
        "update private.survey_areas set label = 'Edited' where id = $1",
        [target],
      );
      await rejected(db, "23514", "delete from private.survey_areas where id = $1", [target]);
      await rejected(
        db,
        "23514",
        "update private.survey_area_location_links set relation = 'intersects' where area_id = $1",
        [target],
      );
      await rejected(
        db,
        "23514",
        "delete from private.survey_area_location_links where area_id = $1",
        [target],
      );
      for (const [oldArea, newArea, newVersion] of [
        [target, editable, draft],
        [editable, target, frozen],
      ]) {
        await rejected(
          db,
          "23514",
          "update private.survey_areas set scheme_version_id = $2 where id = $1",
          [oldArea, newVersion],
        );
        await rejected(
          db,
          "23514",
          "update private.survey_area_location_links set area_id = $2 where area_id = $1",
          [oldArea, newArea],
        );
      }
    }
    for (const table of Object.keys(tables)) {
      await rejected(
        db,
        "23514",
        `truncate private.${table} cascade`,
        [],
        "survey_area_truncate_forbidden",
      );
    }
  });
});

it("atomically retires and publishes, restoring the old publication when the new one fails", async () => {
  await withRace(async (writer, observer, old, next) => {
    await writer.query(publish, [old, participant]);
    await expect(writer.query(publish, [next, participant])).rejects.toMatchObject({
      code: "23505",
    });
    const states = async () =>
      (
        await observer.query(
          "select state from private.survey_area_scheme_versions where id in ($1, $2) order by revision_no",
          [old, next],
        )
      ).rows.map(({ state }) => state);

    await writer.query("begin");
    await writer.query(retire, [old, participant]);
    await expect(writer.query(publish, [next, randomUUID()])).rejects.toMatchObject({
      code: "23503",
    });
    await writer.query("rollback");
    expect(await states()).toEqual(["published", "draft"]);

    await writer.query("begin");
    await writer.query(retire, [old, participant]);
    await writer.query(publish, [next, participant]);
    expect(await states()).toEqual(["published", "draft"]);
    await writer.query("commit");
    expect(await states()).toEqual(["retired", "published"]);
  });
});

it("keeps the safe Field catalog and raw Location RLS unchanged with F1 rows present", async () => {
  const catalog = () =>
    queryAs(owner, "select public.get_site_safe_catalog($1) as catalog", [field]);
  const before = (await catalog()).rows;
  await inTransaction(async (db) => {
    // Read in this transaction so the safe function sees the new relation rows.
    const scheme = await createScheme(db);
    const draft = await version(db, scheme, 1);
    const linked = await area(db, draft, "SECRET-F1-CODE");
    await db.query(insertLink, [linked, location]);
    await db.query(publish, [draft, participant]);
    await claims(db, owner);
    await db.query("set local role authenticated");
    expect(
      (await db.query("select public.get_site_safe_catalog($1) as catalog", [field])).rows,
    ).toEqual(before);
  });
  expect(
    (await queryAs(outsider, "select id from public.locations where id = $1", [location])).rows,
  ).toEqual([]);
  await expect(
    queryAs(outsider, "select public.get_site_safe_catalog($1)", [field]),
  ).rejects.toMatchObject({ code: "42501" });
});

async function withRace(
  run: (blocker: PoolClient, waiter: PoolClient, first: string, next: string) => Promise<void>,
  nextField = field,
) {
  const blocker = await admin.connect();
  const waiter = await admin.connect();
  try {
    await blocker.query("begin");
    const scheme = await createScheme(blocker);
    const first = await version(blocker, scheme, 1);
    const nextScheme = nextField === field ? scheme : await createScheme(blocker, nextField);
    const next = await version(blocker, nextScheme, 2);
    await blocker.query("commit");
    committedSchemes.push(...new Set([scheme, nextScheme]));
    await run(blocker, waiter, first, next);
  } finally {
    await blocker.query("rollback");
    await waiter.query("rollback");
    blocker.release();
    waiter.release();
  }
}

async function requireLockWait(blocker: PoolClient, waiterPid: number) {
  const blockerPid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await admin.query("select $2 = any(pg_blocking_pids($1)) as blocked", [
      waiterPid,
      blockerPid,
    ]);
    if (rows[0].blocked) return;
    await delay(20);
  }
  throw new Error("Expected a verified F1 database lock wait");
}

async function startWaiter(db: PoolClient) {
  await db.query("begin isolation level read committed");
  await db.query("set local statement_timeout = '10s'");
  return (await db.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
}

it("rechecks the parent version after a publication blocks an area write", async () => {
  await withRace(async (blocker, waiter, first) => {
    await blocker.query("begin");
    await blocker.query(publish, [first, participant]);
    const waiterPid = await startWaiter(waiter);
    const pending = waiter.query(insertArea, [first, "too-late"]).catch((error) => error);
    await requireLockWait(blocker, waiterPid);
    await blocker.query("commit");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "survey_area_version_children_frozen",
    });
    expect(
      (
        await admin.query("select id from private.survey_areas where scheme_version_id = $1", [
          first,
        ])
      ).rows,
    ).toEqual([]);
  });
});

it("rechecks a link's destination version after the area is moved and published while it waits", async () => {
  await withRace(async (blocker, waiter, first, next) => {
    const editable = await area(blocker, first, "editable");
    const destination = await area(blocker, first, "destination");
    await blocker.query(insertLink, [editable, location]);
    await blocker.query("begin");
    await blocker.query("update private.survey_areas set scheme_version_id = $2 where id = $1", [
      destination,
      next,
    ]);
    await blocker.query(publish, [next, participant]);

    const waiterPid = await startWaiter(waiter);
    const pending = waiter
      .query("update private.survey_area_location_links set area_id = $2 where area_id = $1", [
        editable,
        destination,
      ])
      .catch((error) => error);
    await requireLockWait(blocker, waiterPid);
    await blocker.query("commit");
    expect(await pending).toMatchObject({
      code: "23514",
      message: "survey_area_version_children_frozen",
    });
    expect(
      (
        await admin.query(
          "select area_id from private.survey_area_location_links where area_id in ($1, $2)",
          [editable, destination],
        )
      ).rows,
    ).toEqual([{ area_id: editable }]);
  });
});

it("waits for an in-flight child change before publishing its final contents", async () => {
  await withRace(async (blocker, waiter, first) => {
    await blocker.query("begin");
    const created = await area(blocker, first, "in-flight");
    await blocker.query(insertLink, [created, location]);
    const waiterPid = await startWaiter(waiter);
    const pending = waiter.query(publish, [first, participant]).catch((error) => error);
    await requireLockWait(blocker, waiterPid);
    await blocker.query("commit");
    expect(await pending).toMatchObject({ rowCount: 1 });
    await waiter.query("commit");
    expect(
      (
        await admin.query(
          `select v.state,l.area_id from private.survey_area_scheme_versions v
      join private.survey_areas a on a.scheme_version_id = v.id
      join private.survey_area_location_links l on l.area_id = a.id where v.id = $1`,
          [first],
        )
      ).rows,
    ).toEqual([{ state: "published", area_id: created }]);
  });
});

it("serializes concurrent publication attempts through the unique index", async () => {
  await withRace(async (blocker, waiter, first, next) => {
    await blocker.query("begin");
    await blocker.query(publish, [first, participant]);
    const waiterPid = await startWaiter(waiter);
    const pending = waiter.query(publish, [next, participant]).catch((error) => error);
    await requireLockWait(blocker, waiterPid);
    await blocker.query("commit");
    expect(await pending).toMatchObject({
      code: "23505",
      constraint: "survey_area_one_published_version",
    });
    expect(
      (
        await admin.query("select state from private.survey_area_scheme_versions where id = $1", [
          next,
        ])
      ).rows,
    ).toEqual([{ state: "draft" }]);
  });
});

it("rejects a concurrent cross-Field area move after the link commits", async () => {
  await withRace(async (blocker, waiter, first, next) => {
    const linked = await area(blocker, first, "cross-field-race");
    await blocker.query("begin");
    await blocker.query(insertLink, [linked, location]);
    const waiterPid = await startWaiter(waiter);
    const pending = waiter
      .query("update private.survey_areas set scheme_version_id = $2 where id = $1", [linked, next])
      .catch((error) => error);
    await requireLockWait(blocker, waiterPid);
    await blocker.query("commit");
    expect(await pending).toMatchObject({
      code: "23503",
      constraint: "survey_area_location_links_area_id_site_id_fkey",
    });
    expect(
      (
        await admin.query(
          "select scheme_version_id, site_id from private.survey_areas where id = $1",
          [linked],
        )
      ).rows,
    ).toEqual([{ scheme_version_id: first, site_id: field }]);
  }, anotherField);
});

it.skipIf(RLS_TEST_MODE === "shim")(
  "keeps all four tables outside the local Data API for every API role",
  async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!SUPABASE_ANON_KEY || !serviceKey) throw new Error("Expected local Data API test keys");
    const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = `f1-${randomUUID()}@stack-test.local`;
    const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!f1-fixture" });
    if (data.user) users.push({ id: data.user.id, email });
    if (error || !data.session) throw new Error("F1 local sign-up failed");

    const site = await client.rpc("create_site_v2", { p_name: "F1 HTTP fixture" });
    expect(site.error).toBeNull();
    const catalog = await client.rpc("get_site_safe_catalog", { p_site_id: site.data });
    expect(catalog).toMatchObject({ error: null, data: { locations: [] } });
    for (const [key, token] of [
      [SUPABASE_ANON_KEY, null],
      [SUPABASE_ANON_KEY, data.session.access_token],
      [serviceKey, serviceKey],
    ] as const) {
      const headers: Record<string, string> = { apikey: key };
      if (token) headers.authorization = `Bearer ${token}`;
      for (const table of Object.keys(tables)) {
        const url = new URL(`/rest/v1/${table}`, SUPABASE_URL);
        const publicRead = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
        expect(publicRead.status).toBe(404);
        const privateRead = await fetch(url, {
          headers: { ...headers, "Accept-Profile": "private" },
          signal: AbortSignal.timeout(5000),
        });
        expect(privateRead.status).toBe(406);
        expect(await privateRead.json()).toMatchObject({ code: "PGRST106" });
        const privateWrite = await fetch(url, {
          method: "POST",
          headers: { ...headers, "Content-Profile": "private", "Content-Type": "application/json" },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
        expect(privateWrite.status).toBe(406);
      }
    }
  },
);
