// Real PostgreSQL lifecycle regressions, restricted to the preceding local CI
// service. Never accept a Hosted DSN or create/reset the source database here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import {
  clusterSnapshot,
  dedicatedSqlUrl,
  dropOwnedRole,
  runSqlTests,
  sourceSnapshot,
  withSqlDatabase,
} from "./m6-local-sql-ci.mjs";

const source = process.env.DATABASE_URL;
dedicatedSqlUrl(source, "m6_local_sql_0000000000000000_test");
const connect = async (url) => {
  const db = new Client({ connectionString: url });
  await db.connect();
  return db;
};
// Discard driver/assertion objects; credentials and private child output must
// never become node:test failure diagnostics or Actions artifacts.
const check = (title, action) =>
  test(title, async () => {
    try {
      await action();
    } catch {
      throw new Error("M6 SQL cleanup regression failed; private details withheld");
    }
  });

check(
  "same service runs all 23 SQL assertions twice, with no source or cluster residue",
  async () => {
    const db = await connect(source);
    try {
      const before = await sourceSnapshot(db),
        roles = await clusterSnapshot(db);
      await withSqlDatabase(source, runSqlTests);
      await withSqlDatabase(source, runSqlTests);
      assert.ok((await sourceSnapshot(db)) === before);
      assert.ok((await clusterSnapshot(db)) === roles);
      assert.equal(
        (
          await db.query(
            "select count(*)::int n from pg_database where datname like 'm6_local_sql_%'",
          )
        ).rows[0].n,
        0,
      );
    } finally {
      await db.end();
    }
  },
);

check("failure during fixture work cleans up and the next lifecycle succeeds", async () => {
  await assert.rejects(
    withSqlDatabase(source, async (target) => {
      const db = await connect(target);
      try {
        await db.query("select 1 from private.media_cutover_approval_audits");
      } finally {
        await db.end();
      }
      throw new Error("intentional fixture failure");
    }),
    /m6_sql_run_or_cleanup_failed/,
  );
  await withSqlDatabase(source, async (target) => {
    const db = await connect(target);
    try {
      assert.equal(
        (await db.query("select count(*)::int n from private.media_cutover_approval_audits"))
          .rows[0].n,
        0,
      );
    } finally {
      await db.end();
    }
  });
});

check(
  "preexisting writer, reader or test-delete name and its membership are refused without modification",
  async () => {
    for (const reserved of ["m6_approval_writer", "op1_cutover_reader", "test_delete_server"]) {
      const db = await connect(source),
        member = `m6_cleanup_member_${randomBytes(8).toString("hex")}`;
      let roleOid, memberOid;
      try {
        assert.equal(
          (await db.query("select 1 from pg_roles where rolname=$1", [reserved])).rowCount,
          0,
        );
        await db.query(`create role ${reserved} nologin noinherit`);
        roleOid = (await db.query("select oid from pg_roles where rolname=$1", [reserved])).rows[0]
          .oid;
        await db.query(`create role ${member} nologin; grant ${reserved} to ${member}`);
        memberOid = (await db.query("select oid from pg_roles where rolname=$1", [member])).rows[0]
          .oid;
        const before = await clusterSnapshot(db);
        let called = false;
        await assert.rejects(
          withSqlDatabase(source, async () => {
            called = true;
          }),
        );
        assert.equal(called, false);
        assert.ok((await clusterSnapshot(db)) === before);
      } finally {
        // These are explicit test-fixture creations, not adopted preexisting roles.
        // Verify their exact OIDs before removing them; never use IF EXISTS.
        if (memberOid) {
          assert.equal(
            (await db.query("select oid from pg_roles where rolname=$1", [member])).rows[0]?.oid,
            memberOid,
          );
          await db.query(`drop role ${member}`);
        }
        if (roleOid) {
          assert.equal(
            (await db.query("select oid from pg_roles where rolname=$1", [reserved])).rows[0]?.oid,
            roleOid,
          );
          await db.query(`drop role ${reserved}`);
        }
        await db.end();
      }
    }
  },
);

check(
  "OID, creator, provenance and dependency mismatch all refuse the actual DROP path",
  async () => {
    await withSqlDatabase(source, async (target, proof) => {
      const db = await connect(target);
      try {
        await assert.rejects(
          dropOwnedRole(db, { ...proof, creator_oid: proof.creator_oid + 1 }, proof),
          /provenance_mismatch/,
        );
        await assert.rejects(
          dropOwnedRole(db, { ...proof, nonce: "not-this-run" }, proof),
          /provenance_mismatch/,
        );
        const wrongOid = { ...proof, role_oid: proof.role_oid + 1 };
        await assert.rejects(dropOwnedRole(db, wrongOid, wrongOid), /identity_mismatch/);
        await db.query("alter role m6_approval_writer connection limit 1");
        try {
          await assert.rejects(dropOwnedRole(db, proof, proof), /identity_mismatch/);
        } finally {
          await db.query("alter role m6_approval_writer connection limit -1");
        }
        const member = `m6_cleanup_member_${randomBytes(8).toString("hex")}`;
        await db.query(`create role ${member} nologin; grant m6_approval_writer to ${member}`);
        const memberOid = (await db.query("select oid from pg_roles where rolname=$1", [member]))
          .rows[0].oid;
        try {
          await assert.rejects(dropOwnedRole(db, proof, proof), /membership_conflict/);
        } finally {
          assert.equal(
            (await db.query("select oid from pg_roles where rolname=$1", [member])).rows[0]?.oid,
            memberOid,
          );
          await db.query(`drop role ${member}`);
        }
        // Its own target still exists: the real pg_shdepend references make the
        // post-DROP-DATABASE path refuse deletion, without changing any other DB.
        await assert.rejects(dropOwnedRole(db, proof, proof), /dependency_conflict/);
        assert.equal(
          (await db.query("select oid from pg_roles where rolname='m6_approval_writer'")).rows[0]
            .oid,
          proof.role_oid,
        );
      } finally {
        await db.end();
      }
    });
  },
);

check("a concurrent runner cannot enter the same service lifecycle", async () => {
  await withSqlDatabase(source, async () => {
    let called = false;
    await assert.rejects(
      withSqlDatabase(source, async () => {
        called = true;
      }),
    );
    assert.equal(called, false);
  });
});
