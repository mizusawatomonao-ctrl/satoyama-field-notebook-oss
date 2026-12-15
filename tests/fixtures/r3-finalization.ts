import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Identity } from "../../src/lib/media/delivery/protocol";
import { claims, type Label } from "./m3-media";
import { uploadFixture } from "./r3-upload";
import type { TestUser } from "../rls/db";

export const reserveSql =
  "select private.reserve_native_media_upload($1,$2,$3,$4,$5,$6,$7,$8) payload";
export const inspectSql = "select private.inspect_native_media_upload($1,$2,$3,$4,$5) payload";
export const finishSql =
  "select private.finish_native_media_upload($1,$2,$3,$4,$5,$6,$7,$8,$9) payload";
export async function finalizationFixture(
  db: PoolClient,
  supplied?: Partial<Record<Label, TestUser>>,
) {
  const f = await uploadFixture(db, supplied);
  const identity = async (label: Label = "creator"): Promise<Identity> => {
    await db.query("reset role");
    await claims(db, f.actors[label]);
    const installation = randomUUID();
    const c = (
      await db.query("select * from public.ensure_device_installation_context($1)", [installation])
    ).rows[0];
    return {
      subject: f.actors[label].id,
      anonymous: false,
      expiresAt: "2099-01-01T00:00:00.000Z",
      binding: JSON.stringify([
        c.installation_id,
        c.auth_context_id,
        c.participant_id,
        c.binding_id,
        Number(c.binding_epoch),
        c.auth_kind,
      ]),
    };
  };
  return { ...f, identity, actor: await identity() };
}
export const evidence = (i: Identity) => [i.subject, i.expiresAt, i.binding];
export type FinalizationFixture = Awaited<ReturnType<typeof finalizationFixture>>;
