import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../src/lib/supabase/database.types";
import { creatorSafeMediaSchema } from "../../src/lib/media/creator-safe-media-contract";
import { labels, mediaFixture, type Label } from "../fixtures/m3-media";
import { admin, closeDb, deleteTestUsers, type TestUser } from "../rls/db";
import { DATABASE_URL } from "../rls/config";
import { STACK_AVAILABLE, SUPABASE_ANON_KEY, SUPABASE_URL } from "./config";

describe.skipIf(!STACK_AVAILABLE)("M3 RPC through real authenticated PostgREST clients", () => {
  const clients = {} as Record<Label, SupabaseClient<Database>>;
  const users = {} as Record<Label, TestUser>;
  let f: Awaited<ReturnType<typeof mediaFixture>> | undefined;
  beforeAll(async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    expect(new URL(DATABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    for (const label of labels) {
      const client = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const email = `m3-${label}-${randomUUID()}@stack-test.local`;
      const { data, error } = await client.auth.signUp({ email, password: "Passw0rd!stack-test" });
      if (error || !data.session || !data.user) throw new Error("local test sign-up failed");
      users[label] = { id: data.user.id, email };
      clients[label] = client;
    }
    const db = await admin.connect();
    try {
      await db.query("begin");
      f = await mediaFixture(db, users);
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
  });
  afterAll(async () => {
    // Private immutable fixture facts must be removed before generic FK teardown.
    if (f) {
      const db = await admin.connect();
      try {
        await db.query("begin");
        await db.query("set local session_replication_role='replica'");
        await db.query(
          "delete from private.media_creator_attributions where participant_id=any($1::uuid[])",
          [Object.values(f.actors).map((a) => a.participant)],
        );
        await db.query("commit");
      } catch (error) {
        await db.query("rollback");
        throw error;
      } finally {
        db.release();
      }
    }
    for (const client of Object.values(clients)) await client.auth.signOut();
    await deleteTestUsers(Object.values(users));
    await closeDb();
  });
  it("creator contributor receives the exact safe payload", async () => {
    const { data, error } = await clients.creator.rpc("get_observation_media_creator_safe", {
      p_observation_id: f!.observation,
    });
    expect(error).toBeNull();
    expect(creatorSafeMediaSchema.parse(data)).toEqual(f!.expected);
    for (const secret of f!.secrets) expect(JSON.stringify(data)).not.toContain(secret);
  });
  it.each(["other", "legacyOwner"] as Label[])(
    "%s contributor receives [] with no other participant Media",
    async (label) => {
      const { data, error } = await clients[label].rpc("get_observation_media_creator_safe", {
        p_observation_id: f!.observation,
      });
      expect(error).toBeNull();
      expect(data).toEqual([]);
    },
  );
  it.each([
    "viewer",
    "leader",
    "siteViewer",
    "siteSteward",
    "administrator",
    "outsider",
    "expired",
    "revoked",
    "scheduled",
  ] as Label[])("%s is rejected without an existence oracle", async (label) => {
    for (const id of [f!.observation, randomUUID()]) {
      const { data, error } = await clients[label].rpc("get_observation_media_creator_safe", {
        p_observation_id: id,
      });
      expect(data).toBeNull();
      expect(error).toMatchObject({ code: "42501", message: "observation_media_unavailable" });
    }
  });
  it.each(["creator", "other", "viewer"] as Label[])(
    "%s cannot select populated raw Media through Data API",
    async (label) => {
      const results = await Promise.all([
        clients[label].from("media_assets").select("*").eq("observation_id", f!.observation),
        clients[label].from("media_derivatives").select("*").eq("media_asset_id", f!.own[0]),
        clients[label]
          .from("media_metadata_extractions")
          .select("*")
          .eq("media_asset_id", f!.own[0]),
      ]);
      for (const { data, error } of results) {
        expect(error).toBeNull();
        expect(data).toEqual([]);
      }
    },
  );
  it("anon cannot execute the RPC", async () => {
    const anon = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
    });
    const { data, error } = await anon.rpc("get_observation_media_creator_safe", {
      p_observation_id: f!.observation,
    });
    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
  });
});
