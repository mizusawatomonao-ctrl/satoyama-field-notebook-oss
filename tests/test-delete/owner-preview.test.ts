import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { finalizationFixture, evidence, reserveSql, inspectSql } from "../fixtures/r3-finalization";
import { originalBytes, originalDigest } from "../fixtures/r3-upload";

afterAll(closeDb);
it("orders closed original admission, recovery, owner preview receipts and revocation", async () => {
  const db = await admin.connect();
  const denied = async (sql: string, args: unknown[] = []) => {
    await db.query("savepoint refuse");
    try {
      await expect(db.query(sql, args)).rejects.toThrow();
    } finally {
      await db.query("rollback to savepoint refuse");
    }
  };
  try {
    await db.query("begin");
    const f = await finalizationFixture(db);
    const session = randomUUID();
    await db.query("reset role");
    await db.query("insert into auth.sessions(id,user_id) values ($1,$2)", [
      session,
      f.actor.subject,
    ]);
    const r = f.reservation,
      id = randomUUID(),
      operation = randomUUID();
    const intent = {
      mediaId: id,
      operationId: operation,
      sourceId: randomUUID(),
      sourceSize: originalBytes.length,
      sourceMime: "image/jpeg",
      sourceSha: originalDigest,
      profile: "photo-webp-v1",
      size: 32,
      width: 4,
      height: 3,
      sha256: "cd".repeat(32),
    };
    const sql = "select private.owner_preview_operation($1,$2,$3,$4,$5,$6,$7) result";
    const args = (action: string, data: unknown = intent) => [
      ...evidence(f.actor),
      session,
      f.observation,
      action,
      data,
    ];
    const run = async (action: string, data?: unknown) =>
      (await db.query(sql, args(action, data))).rows[0].result;
    await denied(sql, args("prepare"));
    expect((await db.query("select mode from private.native_media_admission")).rows[0].mode).toBe(
      "accept_original",
    );
    const expired: { id: string; operation_id: string; storage_path: string }[] = [];
    for (let i = 0; i < 2; i++) {
      await db.query("set local role media_upload_server");
      const { payload } = (
        await db.query(reserveSql, [
          ...evidence(f.actor),
          f.observation,
          randomUUID(),
          originalBytes.length,
          "image/jpeg",
          originalDigest,
        ])
      ).rows[0];
      await db.query("reset role");
      await db.query("set local session_replication_role='replica'");
      await db.query(
        "update private.media_upload_reservations set created_at=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()-interval '1 minute',state='uncertain' where id=$1",
        [payload.id],
      );
      await db.query("set local session_replication_role='origin'");
      expired.push(payload);
    }
    const resume = "select private.resume_native_media_upload($1,$2,$3,$4,$5,$6,$7) payload";
    const permitArgs = (index: number) => [
      ...evidence(f.actor),
      expired[index].id,
      expired[index].operation_id,
      randomUUID(),
      session,
    ];
    await db.query("set local role media_upload_server");
    expect((await db.query(resume, permitArgs(0))).rows[0].payload.resume_permit.id).toBeTruthy();
    await db.query("reset role");
    await db.query("update private.native_media_admission set mode='preview_only'");
    await db.query("set local role media_upload_server");
    await denied(resume, permitArgs(1));
    await denied(reserveSql, [
      ...evidence(f.actor),
      f.observation,
      randomUUID(),
      originalBytes.length,
      "image/jpeg",
      originalDigest,
    ]);
    expect(
      (await db.query(inspectSql, [...evidence(f.actor), r.id, r.operation_id])).rows[0].payload
        .reservation.id,
    ).toBe(r.id);
    const prepared = await run("prepare");
    expect(prepared).toEqual({ path: id + "/" + operation + ".webp", receipt: null });
    await denied(sql, args("finish"));
    await denied(sql, args("prepare", { ...intent, operationId: randomUUID() }));
    await db.query("reset role");
    await denied("insert into storage.objects(bucket_id,name) values ('v2-media',$1)", [
      expired[0].storage_path,
    ]);
    await denied("insert into storage.objects(bucket_id,name) values ('v2-media',$1)", [
      r.storage_path,
    ]);
    await db.query(
      "insert into storage.objects(bucket_id,name,metadata) values ('v2-previews',$1,$2)",
      [prepared.path, { size: 32, mimetype: "image/webp" }],
    );
    await db.query("set local role media_upload_server");
    expect((await run("inspect")).receipt).toBeNull();
    const receipt = (await run("finish")).receipt;
    expect(receipt).toMatchObject({
      state: "preview_finalized",
      mediaId: id,
      observationId: f.observation,
      operationId: operation,
      sha256: intent.sha256,
    });
    expect((await run("finish")).receipt).toEqual(receipt);
    expect(await run("list", {})).toEqual([{ mediaId: id, profile: "photo-webp-v1" }]);
    expect((await run("release", { mediaId: id })).receipt).toEqual(receipt);
    const inventory = "select private.owner_original_custody_inventory($1,$2,$3,$4,$5,$6) payload";
    const inventoryArgs = [...evidence(f.actor), session, f.survey, null];
    await denied(inventory, inventoryArgs);
    await db.query("set local role media_delivery_server");
    const snapshot = (await db.query(inventory, inventoryArgs)).rows[0].payload;
    expect(snapshot.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          lineage: "preview_only",
          availability: "not_received",
          sha256: null,
        }),
        expect.objectContaining({ id: expired[0].id, lineage: "unresolved", sha256: null }),
      ]),
    );
    expect(JSON.stringify(snapshot)).not.toContain(intent.sourceSha);
    expect(JSON.stringify(snapshot)).not.toContain(prepared.path);
    await db.query("reset role");
    await denied("select private.test_delete_bundle_rows($1,$2,'[]')", [
      f.observation,
      f.actor.subject,
    ]);
    await db.query("set local role media_upload_server");
    await denied(sql, [...evidence(f.actor), session, randomUUID(), "read", { mediaId: id }]);
    const changed = JSON.parse(f.actor.binding);
    changed[4]++;
    await denied(sql, [
      f.actor.subject,
      f.actor.expiresAt,
      JSON.stringify(changed),
      session,
      f.observation,
      "read",
      { mediaId: id },
    ]);
    for (const label of ["viewer", "other"] as const) {
      const identity = await f.identity(label);
      await db.query("reset role");
      const auth = randomUUID();
      await db.query("insert into auth.sessions(id,user_id) values ($1,$2)", [
        auth,
        identity.subject,
      ]);
      await db.query("set local role media_upload_server");
      await denied(sql, [...evidence(identity), auth, f.observation, "read", { mediaId: id }]);
      await db.query("set local role media_delivery_server");
      expect(
        (await db.query(inventory, [...evidence(identity), auth, f.survey, null])).rows[0].payload,
      ).toEqual(label === "viewer" ? null : { rows: [], next: null });
    }
    await db.query("reset role");
    expect(
      (
        await db.query(
          "select count(*)::int n from private.media_upload_receipts where media_asset_id=$1",
          [id],
        )
      ).rows[0].n,
    ).toBe(0);
    await db.query("set local role authenticated");
    expect(
      (await db.query("select id from storage.objects where bucket_id='v2-previews'")).rowCount,
    ).toBe(0);
    await denied("insert into storage.objects(bucket_id,name) values ('v2-previews',$1)", [
      randomUUID(),
    ]);
    await denied(sql, args("read"));
    await db.query("reset role");
    await db.query("set local session_replication_role='replica'");
    await db.query(
      "update public.session_memberships set generation=generation+1 where survey_id=$1 and participant_id=$2",
      [f.survey, f.actors.creator.participant],
    );
    await db.query("set local session_replication_role='origin'");
    await db.query("set local role media_upload_server");
    await denied(sql, args("read"));
  } finally {
    await db.query("rollback");
    db.release();
  }
});
