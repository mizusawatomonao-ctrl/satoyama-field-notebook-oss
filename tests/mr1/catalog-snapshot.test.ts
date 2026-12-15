import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, it } from "vitest";
import { DATABASE_URL } from "../rls/config";
import {
  PG_CLASS_PHYSICAL_FIELDS,
  PRESERVATION_CATALOGS,
  preservationSnapshot,
} from "./global-setup";

assert.ok(process.env.DATABASE_URL, "explicit disposable database required");
assert.ok(["127.0.0.1", "localhost"].includes(new URL(DATABASE_URL).hostname));
const db = new Client({ connectionString: DATABASE_URL });
const schema = `mr1_snapshot_${randomBytes(8).toString("hex")}`;
const tables = [{ schemaname: schema, tablename: "science" }];
type Snapshot = Awaited<ReturnType<typeof preservationSnapshot>>;
type DefinitionRow = { definition: Record<string, unknown> };
let originals: Map<string, string[]>, outsideIds: Map<string, string[]>;
let outsideTables: { schemaname: string; tablename: string }[], outside: Snapshot;
let schemaOid: number | undefined, tableOid: string;
async function identities() {
  const ids = new Map<string, string[]>();
  for (const catalog of PRESERVATION_CATALOGS) {
    const key =
      catalog === "pg_attribute" ? "attrelid" : catalog === "pg_index" ? "indexrelid" : "oid";
    ids.set(
      catalog,
      (await db.query(`select distinct ${key}::text id from pg_catalog.${catalog}`)).rows.map(
        (r) => r.id,
      ),
    );
  }
  return ids;
}
const snapshot = () => preservationSnapshot(db, tables, originals);
const definitions = (s: Snapshot, catalog: (typeof PRESERVATION_CATALOGS)[number]) =>
  s[tables.length + PRESERVATION_CATALOGS.indexOf(catalog)] as DefinitionRow[];
const check = (title: string, run: () => Promise<void>) =>
  it(title, async () => {
    try {
      await run();
    } catch {
      throw new Error("M-R1 snapshot regression failed; private details withheld");
    }
  });

beforeAll(async () => {
  try {
    await db.connect();
    outsideTables = (
      await db.query(
        "select schemaname,tablename from pg_tables where schemaname in('public','private','storage') order by 1,2",
      )
    ).rows;
    outsideIds = await identities();
    outside = await preservationSnapshot(db, outsideTables, outsideIds);
    // Owned synthetic objects only. No application row, real role, membership,
    // production grant, migration or DB guard is changed by these regressions.
    // Disable background maintenance only on this new fixture so the explicit
    // VACUUM below deterministically changes estimates; the source DB and the
    // actual M-R1 migration preservation gate keep their normal autovacuum.
    await db.query(`create schema ${schema};
      create table ${schema}.science(id integer primary key,note text not null,
        constraint science_note_nonempty check(length(note)>0)) with(autovacuum_enabled=false);
      insert into ${schema}.science select n,repeat('x',120) from generate_series(1,200) n;
      create index science_note_idx on ${schema}.science(note);
      alter table ${schema}.science enable row level security;
      create policy science_read on ${schema}.science using(true);
      create function ${schema}.keep_row() returns trigger language plpgsql as $$begin return new; end$$;
      create trigger science_keep before update on ${schema}.science for each row execute function ${schema}.keep_row()`);
    const identity = (
      await db.query(
        `select n.oid::integer schema_oid,c.oid::text table_oid from pg_namespace n
      join pg_class c on c.relnamespace=n.oid where n.nspname=$1 and c.relname='science'`,
        [schema],
      )
    ).rows[0];
    schemaOid = identity.schema_oid;
    tableOid = identity.table_oid;
    originals = await identities();
  } catch {
    throw new Error("M-R1 snapshot fixture setup failed; private details withheld");
  }
});
afterAll(async () => {
  try {
    await db.query("rollback");
    if (schemaOid !== undefined) {
      assert.equal(
        (await db.query("select oid::integer oid from pg_namespace where nspname=$1", [schema]))
          .rows[0]?.oid,
        schemaOid,
      );
      await db.query(`drop schema ${schema} cascade`);
    }
    if (outside)
      assert.deepEqual(await preservationSnapshot(db, outsideTables, outsideIds), outside);
  } catch {
    throw new Error("M-R1 snapshot fixture/source preservation failed");
  } finally {
    await db.end();
  }
});

check(
  "excludes exactly the five observed pg_class fields and retains every other Catalog field",
  async () => {
    assert.deepEqual(PG_CLASS_PHYSICAL_FIELDS, [
      "relpages",
      "reltuples",
      "relallvisible",
      "relfrozenxid",
      "relminmxid",
    ]);
    const observed = await snapshot();
    for (const catalog of PRESERVATION_CATALOGS) {
      const key =
        catalog === "pg_attribute" ? "attrelid" : catalog === "pg_index" ? "indexrelid" : "oid";
      const raw = (
        await db.query(
          `select to_jsonb(t) definition from pg_catalog.${catalog} t
      where ${key}=any($1::oid[])`,
          [originals.get(catalog)],
        )
      ).rows as DefinitionRow[];
      // The complete JSONB row must survive for every non-pg_class Catalog.
      const expected = raw.map(({ definition }) => ({
        definition:
          catalog === "pg_class"
            ? Object.fromEntries(
                Object.entries(definition).filter(
                  ([k]) => !PG_CLASS_PHYSICAL_FIELDS.some((f) => f === k),
                ),
              )
            : definition,
      }));
      // Object key insertion order is not a logical definition; compare rows by OID
      // and, for pg_attribute, the column number (all fields still compared).
      const rowKey = (r: DefinitionRow) =>
        JSON.stringify([
          r.definition.oid,
          r.definition.attrelid,
          r.definition.attnum,
          r.definition.indexrelid,
        ]);
      const actualByKey = new Map(definitions(observed, catalog).map((r) => [rowKey(r), r]));
      assert.equal(actualByKey.size, expected.length);
      for (const row of expected) assert.deepEqual(actualByKey.get(rowKey(row)), row);
    }
  },
);
check(
  "VACUUM ANALYZE changes physical estimates without changing the preservation snapshot",
  async () => {
    const physical = async () =>
      (
        await db.query(
          "select relpages,reltuples,relallvisible,relfrozenxid,relminmxid from pg_class where oid=$1::oid",
          [tableOid],
        )
      ).rows[0];
    const beforePhysical = await physical(),
      before = await snapshot();
    await db.query(`vacuum (analyze) ${schema}.science`);
    assert.notDeepEqual(await physical(), beforePhysical);
    assert.deepEqual(await snapshot(), before);
  },
);
check(
  "scientific rows, ACL, RLS, policy, constraints, triggers, functions and indexes still FAIL on drift",
  async () => {
    for (const change of [
      `update ${schema}.science set note='changed scientific fixture' where id=1`,
      `revoke update on ${schema}.science from current_user`,
      `alter table ${schema}.science disable row level security`,
      `alter table ${schema}.science force row level security`,
      `alter policy science_read on ${schema}.science using(false)`,
      `alter table ${schema}.science drop constraint science_note_nonempty`,
      `alter table ${schema}.science disable trigger science_keep`,
      `create or replace function ${schema}.keep_row() returns trigger language plpgsql as $$begin return null; end$$`,
      `drop index ${schema}.science_note_idx`,
    ]) {
      const before = await snapshot();
      await db.query("begin");
      try {
        await db.query(change);
        const changed = await snapshot();
        assert.throws(() => assert.deepEqual(changed, before), { code: "ERR_ASSERTION" });
      } finally {
        await db.query("rollback");
      }
      assert.deepEqual(await snapshot(), before);
    }
  },
);
check(
  "owner and unapproved physical fields remain mandatory without changing real ownership",
  async () => {
    const before = await snapshot();
    for (const field of ["relowner", "relfilenode"]) {
      const drift = structuredClone(before);
      const row = definitions(drift, "pg_class").find(
        (r) => String(r.definition.oid) === tableOid,
      )!;
      assert.ok(Object.hasOwn(row.definition, field));
      row.definition[field] = String(Number(row.definition[field]) + 1);
      assert.throws(() => assert.deepEqual(drift, before), { code: "ERR_ASSERTION" });
    }
  },
);
