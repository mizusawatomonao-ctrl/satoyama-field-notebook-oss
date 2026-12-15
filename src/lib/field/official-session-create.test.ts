import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import {
  getOfficialCreationLocations,
  listOfficialCreationSites,
  submitOfficialCreation,
} from "./official-session-create";
import { createOfficialSession } from "./official-session-create-actions";
import { operationFormData, readSavedCreateOperation } from "./official-session-create-contract";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  auth: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({
  verifySession: async () => {
    mocks.auth();
    return { supabase: mocks };
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
const client = mocks as unknown as SupabaseClient<Database>;
const site = {
  id: randomUUID(),
  name: "安全サイト",
  description: "PRIVATE description",
  habitat_types: ["PRIVATE habitat"],
  archived_at: null,
  created_at: "2026-01-01",
  updated_at: "2026-01-01",
};
const location = {
  id: randomUUID(),
  site_id: site.id,
  parent_location_id: randomUUID(),
  name: "安全地点",
  code: "A",
  location_type: "area",
  archived_at: null,
  created_at: "2026-01-01",
  updated_at: "2026-01-01",
};
const input = {
  program_id: randomUUID(),
  site_id: site.id,
  location_id: "",
  client_sync_id: randomUUID(),
  start_mode: "server_time",
  started_at: "",
  time_zone: "Asia/Tokyo",
  weather: " 晴れ ",
  air_temperature_c: "18.25",
  notes: "",
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.from.mockImplementation(() => {
    throw new Error("raw forbidden");
  });
});

describe("G2 bounded server-only creation adapters", () => {
  it("projects only active Site IDs/names and rejects malformed/error/duplicate responses", async () => {
    mocks.rpc.mockResolvedValue({
      data: [site, { ...site, id: randomUUID(), archived_at: "2026-01-01" }],
      error: null,
    });
    expect(await listOfficialCreationSites(client)).toEqual([{ id: site.id, name: site.name }]);
    expect(mocks.rpc).toHaveBeenCalledWith("list_accessible_sites_safe");
    for (const data of [
      null,
      [site, site],
      [{ ...site, id: "bad" }],
      [{ ...site, actor_id: "PRIVATE" }],
    ]) {
      mocks.rpc.mockResolvedValue({ data, error: null });
      expect(await listOfficialCreationSites(client)).toBeNull();
    }
    mocks.rpc.mockResolvedValue({ data: [site], error: { message: "PRIVATE" } });
    expect(await listOfficialCreationSites(client)).toBeNull();
    mocks.rpc.mockRejectedValue(new Error("PRIVATE"));
    expect(await listOfficialCreationSites(client)).toBeNull();
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("loads only the selected Site catalog and reduces active Locations to ID/label", async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        site,
        locations: [location, { ...location, id: randomUUID(), archived_at: "2026-01-01" }],
      },
      error: null,
    });
    expect(await getOfficialCreationLocations(client, site.id)).toEqual([
      { id: location.id, label: "安全地点 ・ A ・ エリア" },
    ]);
    expect(mocks.rpc).toHaveBeenCalledWith("get_site_safe_catalog", { p_site_id: site.id });
    for (const catalog of [
      { site: { ...site, id: randomUUID() }, locations: [] },
      { site: { ...site, archived_at: "2026-01-01" }, locations: [] },
      { site, locations: [{ ...location, site_id: randomUUID() }] },
      { site, locations: [location, location] },
      { site, locations: [{ ...location, geometry_note: "PRIVATE" }] },
    ]) {
      mocks.rpc.mockResolvedValue({ data: catalog, error: null });
      expect(await getOfficialCreationLocations(client, site.id)).toBeNull();
    }
    mocks.rpc.mockClear();
    expect(await getOfficialCreationLocations(client, "bad")).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("authenticates, preserves null/server-time and normalizes bounded fields with the supplied fixed UUID", async () => {
    const id = randomUUID();
    mocks.rpc.mockResolvedValue({ data: id, error: null });
    const result = await createOfficialSession(
      operationFormData({ id: input.client_sync_id, values: input }),
    );
    expect(mocks.auth).toHaveBeenCalledOnce();
    expect(result).toEqual({ surveyId: id, redirectTo: `/management/sessions/${id}?created=1` });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("create_official_survey", {
      p_program_id: input.program_id,
      p_site_id: site.id,
      p_location_id: null,
      p_started_at: null,
      p_time_zone: "Asia/Tokyo",
      p_weather: "晴れ",
      p_air_temperature_c: 18.25,
      p_notes: null,
      p_client_sync_id: input.client_sync_id,
    });
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("converts the exact explicit instant without introducing a past-age limit, and leaves future rejection to the DB", async () => {
    mocks.rpc.mockResolvedValue({ data: randomUUID(), error: null });
    await submitOfficialCreation(client, {
      ...input,
      start_mode: "explicit",
      started_at: "2001-01-01T09:10:11",
      location_id: location.id,
    });
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({
      p_started_at: "2001-01-01T00:10:11.000Z",
      p_location_id: location.id,
    });
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "22023", message: "official_session_start_in_future PRIVATE" },
    });
    expect(
      await submitOfficialCreation(client, {
        ...input,
        start_mode: "explicit",
        started_at: "2099-01-01T09:00",
      }),
    ).toMatchObject({ kind: "invalid" });
    expect(mocks.rpc.mock.calls[1][1].p_started_at).toBe("2099-01-01T00:00:00.000Z");
  });
  it.each([
    { client_sync_id: "" },
    { program_id: "bad" },
    { location_id: "bad" },
    { start_mode: "planned" },
    { time_zone: "Invalid/Zone" },
    { air_temperature_c: "1000" },
    { start_mode: "explicit", started_at: "2026-02-30T09:00" },
    { notes: "x".repeat(4001) },
  ])("rejects malformed input before invoking RPC: %j", async (change) => {
    expect(await submitOfficialCreation(client, { ...input, ...change })).toMatchObject({
      kind: "invalid",
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it.each([
    ["42501", "PRIVATE revoked Site/leader", "denied"],
    ["22023", "official_session_idempotency_conflict", "conflict"],
    ["22023", "PRIVATE invalid location", "invalid"],
    ["500", "PRIVATE network", "uncertain"],
  ])("maps %s to bounded %s without fallback or error detail", async (code, message, kind) => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code, message, details: "PRIVATE" } });
    const result = await submitOfficialCreation(client, input);
    expect(result).toMatchObject({ kind });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(mocks.rpc).toHaveBeenCalledOnce();
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("treats transport exceptions and malformed success identities as uncertain", async () => {
    mocks.rpc.mockRejectedValue(new Error("PRIVATE"));
    expect(await submitOfficialCreation(client, input)).toMatchObject({ kind: "uncertain" });
    mocks.rpc.mockResolvedValue({ data: "PRIVATE", error: null });
    expect(await submitOfficialCreation(client, input)).toMatchObject({ kind: "uncertain" });
  });
  it("restores only a bounded exact submitted operation and reuses its ID/content for retry", async () => {
    const saved = { id: input.client_sync_id, values: input };
    expect(readSavedCreateOperation(JSON.stringify(saved))).toEqual(saved);
    const data = operationFormData(readSavedCreateOperation(JSON.stringify(saved))!);
    const id = randomUUID();
    mocks.rpc.mockResolvedValue({ data: id, error: null });
    const first = await createOfficialSession(data);
    expect(await createOfficialSession(data)).toEqual(first);
    expect(mocks.rpc.mock.calls[0]).toEqual(mocks.rpc.mock.calls[1]);
    for (const raw of [
      "bad-json",
      JSON.stringify({ ...saved, id: randomUUID() }),
      JSON.stringify({ ...saved, roles: "PRIVATE" }),
    ])
      expect(readSavedCreateOperation(raw)).toBeNull();
  });
});
