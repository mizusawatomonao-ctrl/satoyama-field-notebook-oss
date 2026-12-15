import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn(), getCurrentParticipant: vi.fn() }));
import { verifySession, getCurrentParticipant } from "../../src/lib/auth/dal";
import * as database from "../../src/lib/media/native-v2/db";
import { POST } from "../../src/app/api/media/native-v2/route";
import { uploadResultSchema } from "../../src/lib/media/native-v2/contract";
import { SplitSync } from "../../src/lib/local-drafts/split-sync";
import { syncVlfObservation } from "../../src/lib/field/vlf-sync-actions";
import { getCapturedSync } from "../../src/lib/local-drafts/split-sync-store";
import { V2Recorder } from "../../src/lib/local-drafts/v2-recorder";
import { activateTestNamespace } from "../../src/lib/queue/test-fixtures";
import {
  getQueueDb,
  closeQueueDatabasesForTests,
  type ActiveNamespace,
} from "../../src/lib/queue/db";
import { installationRuntime } from "../../src/lib/installation/runtime";
import { admin, closeDb } from "../fixtures/m4-delivery";
import { labels, type Label } from "../fixtures/m3-media";
import { finalizationFixture, type FinalizationFixture } from "../fixtures/r3-finalization";
import { dedicatedUploadCaller, cleanupFinalizationFixture } from "../fixtures/r3-server";
import { dedicatedDeliveryCaller } from "../fixtures/m4b-server";
import { createIdentityVerifier } from "../../src/lib/media/delivery/identity";
import { createStoragePreparer } from "../../src/lib/media/delivery/storage";
import { deliver } from "../../src/lib/media/delivery/protocol";
import { registerDelivery } from "../../src/lib/media/delivery/control";
import { STACK_AVAILABLE, SUPABASE_URL, SUPABASE_ANON_KEY } from "./config";
import type { TestUser } from "../rls/db";
afterAll(closeDb);
describe.skipIf(!STACK_AVAILABLE)("VLF-B real local Auth / body / Vault / R3 / M4", () => {
  it("body-only idempotent sync then explicit JPEG/MP4, same parent and immutable bytes delivered only to owner", async () => {
    expect(new URL(SUPABASE_URL).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const users = {} as Record<Label, TestUser>,
      clients = {} as Record<Label, SupabaseClient>;
    const upload = await dedicatedUploadCaller(),
      delivery = await dedicatedDeliveryCaller();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
    const storageAdmin = createClient(SUPABASE_URL, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    let f: FinalizationFixture | undefined, owner: ActiveNamespace | undefined;
    const paths: string[] = [];
    try {
      for (const label of labels) {
        const c = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const email = `vlfb-${label}-${randomUUID()}@stack-test.local`;
        const { data, error } = await c.auth.signUp({ email, password: "Passw0rd!vlfb-local" });
        if (error || !data.user || !data.session) throw new Error("local signup");
        users[label] = { id: data.user.id, email };
        clients[label] = c;
      }
      const conn = await admin.connect();
      try {
        await conn.query("begin");
        f = await finalizationFixture(conn, users);
        await conn.query("commit");
      } catch (e) {
        await conn.query("rollback");
        throw e;
      } finally {
        conn.release();
      }
      const context = await clients.creator.rpc("ensure_device_installation_context", {
        p_installation_id: randomUUID(),
      });
      expect(context.error).toBeNull();
      const c = context.data[0];
      owner = {
        installation_id: c.installation_id,
        auth_context_id: c.auth_context_id,
        participant_id: c.participant_id,
        binding_id: c.binding_id,
        binding_epoch: Number(c.binding_epoch),
        auth_kind: c.auth_kind,
      };
      activateTestNamespace(owner);
      const user = (await clients.creator.auth.getUser()).data.user!;
      vi.mocked(verifySession).mockResolvedValue({ user, supabase: clients.creator } as never);
      const participant = await clients.creator.rpc("current_participant");
      expect(participant.error).toBeNull();
      vi.mocked(getCurrentParticipant).mockResolvedValue(participant.data[0]);
      vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_DATABASE_URL", upload.config.connectionString);
      vi.stubEnv("NATIVE_MEDIA_UPLOAD_STORAGE_KEY", key);
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL);
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", SUPABASE_ANON_KEY);
      vi.spyOn(database, "uploadDbConfig").mockReturnValue(upload.config);
      const content = {
        survey_id: f.survey,
        session_id: null,
        form_values: {
          location_id: "",
          observed_at: "2026-11-09T13:00",
          current_vernacular_name: "",
          current_scientific_name: "",
          taxonomic_group: "",
          presence: "present",
          count_value: "",
          count_basis: "not_counted",
          abundance_text: "",
          identification_status: "unidentified",
          location_visibility: "exact",
          notes: "VLF-B local acceptance",
        },
      };
      const files = [
        new File(["VLF-B JPEG original"], "field.jpg", { type: "image/jpeg" }),
        new File([new Uint8Array(1024 * 1024 + 17).fill(71)], "field.mp4", { type: "video/mp4" }),
      ];
      const recorder = new V2Recorder(owner, f.survey);
      await recorder.receive(files, "capture_input", content);
      await recorder.save(content);
      const draft = recorder.getSnapshot().draft!;
      const token = installationRuntime.capture(owner)!;
      const credential = (await clients.creator.auth.getSession()).data.session!.access_token;
      const headers = {
        authorization: `Bearer ${credential}`,
        "x-installation-id": owner.installation_id,
        "x-auth-context-id": owner.auth_context_id,
      };
      const call = vi.fn(async (input: unknown) => {
        const response = await POST(
          new Request("http://local/api/media/native-v2", {
            method: "POST",
            headers,
            body: JSON.stringify(input),
          }),
        );
        expect(response.status).toBe(200);
        const result = uploadResultSchema.parse(await response.json());
        if (result.status === "reserved") paths.push(result.reservation.storage_path);
        return result;
      });
      let loseAcknowledgment = true;
      const dependencies = {
        verify: async () => owner!,
        body: async (input: unknown): ReturnType<typeof syncVlfObservation> => {
          const receipt = await syncVlfObservation(input);
          if (receipt.ok && loseAcknowledgment) {
            loseAcknowledgment = false;
            return { ok: false, reason: "UNAVAILABLE" };
          }
          return receipt;
        },
        media: () => ({
          assertCurrent: () => {
            expect(installationRuntime.isCurrent(token)).toBe(true);
          },
          call,
          storage: clients.creator.storage,
        }),
        lock: async <T>(_name: string, work: () => Promise<T>) => work(),
      };
      let service = new SplitSync(owner, dependencies);
      await service.syncBody(draft.draft_id);
      expect((await getCapturedSync(owner, token, draft.draft_id)).sync?.body_state).toBe(
        "uncertain",
      );
      closeQueueDatabasesForTests();
      service = new SplitSync(owner, dependencies);
      await service.syncBody(draft.draft_id);
      expect(call).not.toHaveBeenCalled();
      let row = (await getCapturedSync(owner, token, draft.draft_id)).sync!;
      expect(row.body_state).toBe("synced");
      expect(row.media.every((m) => m.consented_at === null)).toBe(true);
      const parents = await clients.creator
        .from("observations")
        .select("id")
        .eq("client_sync_id", draft.v2_capture!.observation_local_id);
      expect(parents.data).toEqual([{ id: row.observation_server_id }]);
      // Cleanup helper scopes protected media to this newly-created parent.
      f.observation = row.observation_server_id!;
      closeQueueDatabasesForTests();
      await service.sendMedia(
        draft.draft_id,
        row.media.map((m) => m.link_operation_id),
      );
      row = (await getCapturedSync(owner, token, draft.draft_id)).sync!;
      expect(row.media.every((m) => m.state === "finalized")).toBe(true);
      const verify = createIdentityVerifier(SUPABASE_URL, SUPABASE_ANON_KEY),
        prepare = createStoragePreparer(SUPABASE_URL, key);
      const foreignContext = await clients.other.rpc("ensure_device_installation_context", {
        p_installation_id: randomUUID(),
      });
      expect(foreignContext.error).toBeNull();
      const foreignHeaders = {
        authorization: `Bearer ${(await clients.other.auth.getSession()).data.session!.access_token}`,
        "x-installation-id": foreignContext.data[0].installation_id,
        "x-auth-context-id": foreignContext.data[0].auth_context_id,
      };
      for (const [i, m] of row.media.entries()) {
        const asset = (
          await admin.query(
            "select observation_id,mime_type,file_size_bytes from public.media_assets where id=$1",
            [m.receipt!.media_asset_id],
          )
        ).rows[0];
        expect(asset.observation_id).toBe(row.observation_server_id);
        expect(m.receipt!.verified_sha256).toBe(m.original.checksum_sha256);
        expect(asset.mime_type).toBe(files[i].type);
        expect(Number(asset.file_size_bytes)).toBe(files[i].size);
        const denied = await deliver(
          new Request("http://local/api/media/delivery?class=original", {
            headers: foreignHeaders,
          }),
          m.receipt!.media_asset_id,
          {
            db: delivery.db,
            verify,
            accountActive: verify.accountActive,
            prepare,
            register: registerDelivery,
          },
        );
        expect(denied.status).toBe(503); // Existing opaque M4 DB denial contract.
        expect(await denied.text()).toBe("");
        const response = await deliver(
          new Request("http://local/api/media/delivery?class=original", { headers }),
          m.receipt!.media_asset_id,
          {
            db: delivery.db,
            verify,
            accountActive: verify.accountActive,
            prepare,
            register: registerDelivery,
          },
        );
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          Buffer.from(await files[i].arrayBuffer()),
        );
      }
      expect(await getQueueDb(owner).original_blobs.count()).toBe(2);
      expect(await getQueueDb(owner).queue_items.count()).toBe(0);
      const ended = await clients.leader.rpc("end_official_survey", {
        p_survey_id: f.survey,
        p_field_end_mode: "unknown",
        p_field_ended_at: null,
        p_field_end_unknown_reason: "AUD-01 isolated receipt test",
        p_reason: "AUD-01 isolated test",
        p_operation_id: randomUUID(),
      });
      expect(ended.error).toBeNull();
      const bodyInput = {
        owner,
        payload: {
          ...draft.v2_capture!.commit!.payload,
          client_sync_id: draft.v2_capture!.observation_local_id,
        },
        server_id: row.observation_server_id,
        inspect_only: false,
      };
      expect(await syncVlfObservation(bodyInput)).toEqual({
        ok: true,
        id: row.observation_server_id,
      });
      expect((await syncVlfObservation({ ...bodyInput, inspect_only: true })).ok).toBe(false);
      const newId = randomUUID();
      expect(
        (
          await syncVlfObservation({
            ...bodyInput,
            payload: { ...bodyInput.payload, client_sync_id: newId },
            server_id: null,
          })
        ).ok,
      ).toBe(false);
      const direct = await clients.creator.from("observations").insert({
        ...bodyInput.payload,
        client_sync_id: newId,
        observed_at: "2026-11-09T04:00:00Z",
      });
      expect(direct.error).not.toBeNull();
      expect(
        (await clients.creator.from("observations").select("id").eq("client_sync_id", newId)).data,
      ).toEqual([]);
      expect(
        (
          await clients.creator
            .from("observations")
            .select("id")
            .eq("client_sync_id", draft.v2_capture!.observation_local_id)
        ).data,
      ).toEqual([{ id: row.observation_server_id }]);
    } finally {
      if (paths.length) await storageAdmin.storage.from("v2-media").remove(paths);
      if (owner) {
        await getQueueDb(owner).delete();
        closeQueueDatabasesForTests();
      }
      if (f) await cleanupFinalizationFixture(f);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await upload.close();
      await delivery.close();
    }
  });
});
