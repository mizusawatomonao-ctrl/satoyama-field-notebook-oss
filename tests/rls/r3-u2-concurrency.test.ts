import type { PoolClient } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { admin, closeDb } from "../fixtures/m4-delivery";
import {
  finalizationFixture,
  evidence,
  finishSql,
  type FinalizationFixture,
} from "../fixtures/r3-finalization";
import { cleanupFinalizationFixture, dedicatedUploadCaller } from "../fixtures/r3-server";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";
afterAll(closeDb);
async function committed(run: (f: FinalizationFixture) => Promise<void>) {
  const db = await admin.connect();
  let f: FinalizationFixture | undefined;
  try {
    await db.query("begin");
    f = await finalizationFixture(db);
    await db.query("commit");
    await run(f);
  } finally {
    await db.query("rollback");
    db.release();
    if (f) await cleanupFinalizationFixture(f);
  }
}
async function waiting(pid: number, blocker: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = (await admin.query("select $2=any(pg_blocking_pids($1)) blocked", [pid, blocker]))
      .rows[0];
    if (row.blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("expected explicit DB lock barrier");
}
async function revoke(db: PoolClient, f: FinalizationFixture) {
  await db.query(
    "update public.session_memberships set status='revoked',revoked_at=clock_timestamp(),revoked_by_participant_id=$2,revoke_reason='concurrency fixture' where survey_id=$1 and participant_id=$2",
    [f.survey, f.actors.creator.participant],
  );
}
describe("native finalization lock ordering", () => {
  it("sees a revocation committed before finalization obtains the Survey lock", async () => {
    const caller = await dedicatedUploadCaller();
    try {
      await committed(async (f) => {
        const intent = {
          observationId: f.observation,
          operationId: crypto.randomUUID(),
          size: originalBytes.length,
          mime: "image/jpeg",
          sha256: originalDigest,
        };
        const r = await caller.db.reserve(f.actor, intent, AbortSignal.timeout(5000));
        await admin.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [
          r.storage_path,
        ]);
        const blocker = await admin.connect(),
          final = caller.client();
        let pending: Promise<unknown> | undefined;
        try {
          await blocker.query("begin");
          await blocker.query("select id from public.surveys where id=$1 for update", [f.survey]);
          await final.connect();
          await final.query("begin");
          await final.query("set local role media_upload_server");
          const pid = (await final.query("select pg_backend_pid() pid")).rows[0].pid;
          pending = final
            .query(finishSql, [
              ...evidence(f.actor),
              r.id,
              r.operation_id,
              "matched",
              originalBytes.length,
              "image/jpeg",
              originalDigest,
            ])
            .then(
              () => "unexpected success",
              (e) => e.code,
            );
          await waiting(pid, (await blocker.query("select pg_backend_pid() pid")).rows[0].pid);
          await revoke(blocker, f);
          await blocker.query("commit");
          expect(await pending).toBe("42501");
          expect(
            (
              await admin.query("select state from private.media_upload_reservations where id=$1", [
                r.id,
              ])
            ).rows[0].state,
          ).toBe("reserved");
        } finally {
          await blocker.query("rollback");
          blocker.release();
          await final.end();
          await pending;
        }
      });
    } finally {
      await caller.close();
    }
  });
  it("holds authorization and atomic facts through COMMIT; failed transaction leaves no receipt", async () => {
    const caller = await dedicatedUploadCaller();
    try {
      await committed(async (f) => {
        const r = await caller.db.reserve(
          f.actor,
          {
            observationId: f.observation,
            operationId: crypto.randomUUID(),
            size: originalBytes.length,
            mime: "image/jpeg",
            sha256: originalDigest,
          },
          AbortSignal.timeout(5000),
        );
        await admin.query("insert into storage.objects(bucket_id,name) values('v2-media',$1)", [
          r.storage_path,
        ]);
        const final = caller.client(),
          revoker = await admin.connect();
        let pending: Promise<unknown> | undefined;
        try {
          await final.connect();
          await final.query("begin");
          await final.query("set local role media_upload_server");
          const pid = (await final.query("select pg_backend_pid() pid")).rows[0].pid;
          await final.query(finishSql, [
            ...evidence(f.actor),
            r.id,
            r.operation_id,
            "matched",
            originalBytes.length,
            "image/jpeg",
            originalDigest,
          ]);
          await revoker.query("begin");
          const revokerPid = (await revoker.query("select pg_backend_pid() pid")).rows[0].pid;
          pending = revoker.query("select id from public.surveys where id=$1 for update", [
            f.survey,
          ]);
          await waiting(revokerPid, pid);
          expect(
            (
              await admin.query(
                "select count(*)::int n from private.media_upload_receipts where reservation_id=$1",
                [r.id],
              )
            ).rows[0].n,
          ).toBe(0);
          await final.query("rollback");
          await pending;
          await revoke(revoker, f);
          await revoker.query("commit");
          expect(
            (
              await admin.query(
                "select count(*)::int n from private.media_upload_receipts where reservation_id=$1",
                [r.id],
              )
            ).rows[0].n,
          ).toBe(0);
          await expect(
            caller.db.finish(
              f.actor,
              { reservationId: r.id, operationId: r.operation_id },
              {
                outcome: "matched",
                size: originalBytes.length,
                mime: "image/jpeg",
                sha256: originalDigest,
              },
              AbortSignal.timeout(5000),
            ),
          ).rejects.toThrow("native_media_unavailable");
        } finally {
          await final.end();
          await revoker.query("rollback");
          revoker.release();
          await pending;
        }
      });
    } finally {
      await caller.close();
    }
  });
});
