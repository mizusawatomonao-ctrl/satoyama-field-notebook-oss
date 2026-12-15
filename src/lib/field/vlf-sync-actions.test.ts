import { beforeEach, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn(), getCurrentParticipant: vi.fn() }));
vi.mock("./session-place", () => ({ getSessionEntryPlaceCatalog: vi.fn() }));
vi.mock("./sync-actions", () => ({ syncObservation: vi.fn() }));
import { verifySession, getCurrentParticipant } from "@/lib/auth/dal";
import { getSessionEntryPlaceCatalog } from "./session-place";
import { syncObservation } from "./sync-actions";
import { syncVlfObservation, vlfSyncAvailable } from "./vlf-sync-actions";
import { TEST_NAMESPACE } from "@/lib/queue/test-fixtures";
const owner = { ...TEST_NAMESPACE, auth_kind: "permanent" as const };
const payload = {
  survey_id: crypto.randomUUID(),
  client_sync_id: crypto.randomUUID(),
  location_id: null,
  observed_at_source: "device_clock",
  observed_at: "2026-11-09T13:00",
  current_vernacular_name: null,
  current_scientific_name: null,
  taxonomic_group: null,
  presence: "present",
  count_value: null,
  count_basis: "not_counted",
  abundance_text: null,
  identification_status: "unidentified",
  location_visibility: "exact",
  notes: null,
};
const input = { owner, payload, server_id: null, inspect_only: false };
let context: Record<string, unknown>,
  survey: Record<string, unknown>,
  row: Record<string, unknown> | null;
const from = vi.fn((table: string) => {
  const q = {
    select: () => q,
    eq: () => q,
    maybeSingle: async () => ({ data: table === "surveys" ? survey : row, error: null }),
  };
  return q;
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
  context = { ...owner, context_state: "active" };
  survey = {
    id: payload.survey_id,
    authz_version: 2,
    time_zone: "Asia/Tokyo",
    ended_at: null,
    archived_at: null,
  };
  row = null;
  vi.mocked(verifySession).mockResolvedValue({
    user: { is_anonymous: false },
    supabase: { rpc: async () => ({ data: [context], error: null }), from },
  } as unknown as Awaited<ReturnType<typeof verifySession>>);
  vi.mocked(getCurrentParticipant).mockResolvedValue({
    ...owner,
    current_kind: "account",
  } as unknown as Awaited<ReturnType<typeof getCurrentParticipant>>);
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue({} as never);
  vi.mocked(syncObservation).mockImplementation(async () => {
    row = {
      ...payload,
      id: crypto.randomUUID(),
      observed_at: "2026-11-09T04:00:00Z",
      creator_participant_id: owner.participant_id,
      archived_at: null,
    };
    return { ok: true, id: row.id as string, created: true };
  });
});
it("uses normalized fixed payload and same client_sync_id; reads exact server proof after current authority", async () => {
  const r = await syncVlfObservation(input);
  expect(r).toEqual({ ok: true, id: row!.id });
  expect(syncObservation).toHaveBeenCalledWith(payload);
  const again = await syncVlfObservation({ ...input, server_id: row!.id, inspect_only: true });
  expect(again).toEqual(r);
  expect(syncObservation).toHaveBeenCalledTimes(1);
});
it("flag OFF and invalid input cannot reach Auth or writes", async () => {
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "false");
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(verifySession).not.toHaveBeenCalled();
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
  expect((await syncVlfObservation({ ...input, owner: { ...owner, binding_epoch: 0 } })).ok).toBe(
    false,
  );
  expect(verifySession).not.toHaveBeenCalled();
});
it.each([
  "installation_id",
  "auth_context_id",
  "participant_id",
  "binding_id",
  "binding_epoch",
  "auth_kind",
])("rejects mismatching %s before insert", async (key) => {
  context[key] = key === "binding_epoch" ? 99 : "different";
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(syncObservation).not.toHaveBeenCalled();
});
it.each(["ended_at", "archived_at"])("closed/archived Session %s cannot sync", async (key) => {
  survey[key] = new Date().toISOString();
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(syncObservation).not.toHaveBeenCalled();
});
it("revoked contributor and expired Auth fail closed", async () => {
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue(null);
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(syncObservation).not.toHaveBeenCalled();
  vi.mocked(verifySession).mockRejectedValue(new Error("expired"));
  expect((await syncVlfObservation(input)).ok).toBe(false);
});
it("Guest cannot use official B sync", async () => {
  vi.mocked(getCurrentParticipant).mockResolvedValue({
    ...owner,
    current_kind: "guest",
    auth_kind: "anonymous",
  } as never);
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(syncObservation).not.toHaveBeenCalled();
});
it.each(["creator_participant_id", "survey_id", "notes", "observed_at"])(
  "existing client_sync_id with different %s never overwritten",
  async (key) => {
    await syncVlfObservation(input);
    row![key] = "different";
    vi.mocked(syncObservation).mockClear();
    expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "CONFLICT" });
    expect(syncObservation).not.toHaveBeenCalled();
  },
);
it("Media inspect permits server-corrected observation fields without rewriting the original body", async () => {
  const received = await syncVlfObservation(input);
  expect(received.ok).toBe(true);
  const originalPayload = { ...payload };
  row!.current_vernacular_name = "セイヨウノダイコン";
  row!.notes = "Reviewed identification";
  row!.observed_at = "2026-11-09T04:05:00Z";
  row!.location_id = crypto.randomUUID();
  vi.mocked(syncObservation).mockClear();
  expect(
    await syncVlfObservation({
      ...input,
      server_id: received.ok ? received.id : null,
      inspect_only: true,
    }),
  ).toEqual(received);
  expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "CONFLICT" });
  expect(syncObservation).not.toHaveBeenCalled();
  expect(payload).toEqual(originalPayload);
});

it.each(["id", "client_sync_id", "survey_id", "creator_participant_id"])(
  "Media inspect rejects mismatched immutable parent binding: %s",
  async (field) => {
    const received = await syncVlfObservation(input);
    expect(received.ok).toBe(true);
    row![field] = crypto.randomUUID();
    expect(
      await syncVlfObservation({
        ...input,
        server_id: received.ok ? received.id : null,
        inspect_only: true,
      }),
    ).toEqual({ ok: false, reason: "CONFLICT" });
  },
);

it("Media inspect requires confirmed server ID and still denies revoked, closed or archived parents", async () => {
  const received = await syncVlfObservation(input);
  expect(received.ok).toBe(true);
  expect(await syncVlfObservation({ ...input, inspect_only: true })).toEqual({
    ok: false,
    reason: "CONFLICT",
  });
  const exact = {
    ...input,
    server_id: received.ok ? received.id : null,
    inspect_only: true,
  };
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue(null);
  expect((await syncVlfObservation(exact)).ok).toBe(false);
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue({} as never);
  survey.ended_at = new Date().toISOString();
  expect((await syncVlfObservation(exact)).ok).toBe(false);
  survey.ended_at = null;
  row!.archived_at = new Date().toISOString();
  expect((await syncVlfObservation(exact)).ok).toBe(false);
});

it("inspect-only cannot create parent, and stale parent ID cannot authorize Media", async () => {
  expect((await syncVlfObservation({ ...input, inspect_only: true })).ok).toBe(false);
  expect(syncObservation).not.toHaveBeenCalled();
  await syncVlfObservation(input);
  expect(
    (await syncVlfObservation({ ...input, server_id: crypto.randomUUID(), inspect_only: true })).ok,
  ).toBe(false);
});
it("body receipt remains readable after contributor loss without authorizing Media or another insert", async () => {
  vi.mocked(getSessionEntryPlaceCatalog)
    .mockResolvedValueOnce({} as never)
    .mockResolvedValueOnce(null);
  expect((await syncVlfObservation(input)).ok).toBe(true);
  const id = row!.id;
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue(null);
  expect(await syncVlfObservation(input)).toEqual({ ok: true, id });
  expect((await syncVlfObservation({ ...input, inspect_only: true })).ok).toBe(false);
  expect(syncObservation).toHaveBeenCalledTimes(1);
  row = null;
  expect((await syncVlfObservation(input)).ok).toBe(false);
  expect(syncObservation).toHaveBeenCalledTimes(1);
});

it("foreground availability is default OFF and never authorizes a Guest", async () => {
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "false");
  expect(await vlfSyncAvailable()).toBe(false);
  expect(verifySession).not.toHaveBeenCalled();
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
  expect(await vlfSyncAvailable()).toBe(true);
  vi.mocked(getCurrentParticipant).mockResolvedValue({
    ...owner,
    auth_kind: "anonymous",
    current_kind: "guest",
  } as never);
  expect(await vlfSyncAvailable()).toBe(false);
});
it.each(["ended_at", "archived_at"])(
  "ordinary RLS-visible receipt is read-only after Session %s",
  async (field) => {
    const result = await syncVlfObservation(input);
    expect(result.ok).toBe(true);
    survey[field] = new Date().toISOString();
    vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue(null);
    expect(await syncVlfObservation(input)).toEqual(result);
    expect(syncObservation).toHaveBeenCalledTimes(1);
    expect((await syncVlfObservation({ ...input, inspect_only: true })).ok).toBe(false);
    row = null;
    expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "UNAVAILABLE" });
    expect(syncObservation).toHaveBeenCalledTimes(1);
  },
);
it("missing post-write receipt is unknown, not a definite conflict", async () => {
  vi.mocked(syncObservation).mockResolvedValue({
    ok: true,
    id: crypto.randomUUID(),
    created: true,
  });
  expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "UNAVAILABLE" });
});
it("post-write read error preserves uncertainty even if the server accepted the body", async () => {
  const save = vi.mocked(syncObservation).getMockImplementation()!;
  vi.mocked(syncObservation).mockImplementation(async (...args) => {
    const result = await save(...args);
    from.mockImplementation(() => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: null, error: { code: "transport" } }),
      };
      return q as never;
    });
    return result;
  });
  expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "UNAVAILABLE" });
  expect(row).not.toBeNull();
});
it("a failed write acknowledgment can be replaced only by a matching ordinary SELECT receipt", async () => {
  const save = vi.mocked(syncObservation).getMockImplementation()!;
  vi.mocked(syncObservation).mockImplementation(async (...args) => {
    await save(...args);
    return { ok: false, category: "UNKNOWN", message: "acknowledgment lost" };
  });
  expect(await syncVlfObservation(input)).toEqual({ ok: true, id: row!.id });
});
it("hidden receipt plus revoked contributor remains unknown with no privileged read or insert", async () => {
  vi.mocked(getSessionEntryPlaceCatalog).mockResolvedValue(null);
  expect(await syncVlfObservation(input)).toEqual({ ok: false, reason: "UNAVAILABLE" });
  expect(syncObservation).not.toHaveBeenCalled();
});
it("archiving a received observation does not erase its receipt or permit Media attachment", async () => {
  const accepted = await syncVlfObservation(input);
  expect(accepted.ok).toBe(true);
  row!.archived_at = new Date().toISOString();
  expect(await syncVlfObservation(input)).toEqual(accepted);
  expect((await syncVlfObservation({ ...input, inspect_only: true })).ok).toBe(false);
  expect(syncObservation).toHaveBeenCalledTimes(1);
});
