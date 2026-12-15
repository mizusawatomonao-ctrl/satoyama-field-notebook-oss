import { beforeEach, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import { updateSite } from "./actions";
import { addLocation } from "./site-access";
import {
  hasVisibleV1SiteReference,
  SITE_EDIT_REFUSED_MESSAGE,
  SITE_SAVE_FAILED_MESSAGE,
  SITE_V1_REFERENCE_MESSAGE,
} from "./site-edit-access";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  unstable_rethrow: vi.fn(),
}));
const id = "11111111-1111-4111-8111-111111111111";
const site = {
  id,
  name: "Site",
  description: null,
  habitat_types: [],
  archived_at: null,
  created_at: "2026-10-01",
  updated_at: "2026-10-01",
};
let version: 1 | 2;
let visibleReference: "survey" | "survey_history" | "observation_history" | null;
let catalogVisible: boolean;
let writeError: { code: string; message: string } | null;
let zeroRows: boolean;
const writes = vi.fn();
const filters = vi.fn();
const rpc = vi.fn(async (name: string) => {
  if (name === "get_site_safe_catalog")
    return { data: catalogVisible && version === 2 ? { site, locations: [] } : null, error: null };
  writes(name);
  return { data: null, error: writeError };
});
function from(table: string) {
  let selection = "",
    writing = false;
  const query = {
    select: (value: string) => {
      selection = value;
      return query;
    },
    eq: (key: string, value: unknown) => {
      filters(table, key, value);
      return query;
    },
    or: (value: string) => {
      filters(table, "or", value);
      return query;
    },
    is: async () => ({ data: [], error: null }),
    limit: async () => ({
      data:
        (table === "surveys" && visibleReference === "survey") ||
        (selection.includes("observations!inner")
          ? visibleReference === "observation_history"
          : table === "place_change_events" && visibleReference === "survey_history")
          ? [{ id }]
          : [],
      error: null,
    }),
    update: (input: unknown) => {
      writes(table, input);
      writing = true;
      return query;
    },
    insert: async (input: unknown) => {
      writes(table, input);
      return { data: null, error: null };
    },
    maybeSingle: async () =>
      writing
        ? { data: !writeError && !zeroRows ? { id } : null, error: writeError }
        : {
            data: catalogVisible && version === 1 ? { ...site, authz_version: 1 } : null,
            error: null,
          },
  };
  return query;
}
const client = { from, rpc } as unknown as SupabaseClient<Database>;
function form() {
  const data = new FormData();
  data.set("site_id", id);
  data.set("name", "Edited Site");
  data.set("description", "retained input");
  return data;
}
beforeEach(() => {
  vi.clearAllMocks();
  version = 1;
  visibleReference = null;
  catalogVisible = true;
  writeError = null;
  zeroRows = false;
  vi.mocked(verifySession).mockResolvedValue({ supabase: client } as Awaited<
    ReturnType<typeof verifySession>
  >);
});

it.each(["survey", "survey_history", "observation_history"] as const)(
  "rejects readable %s before a write or redirect",
  async (reference) => {
    visibleReference = reference;
    expect(await updateSite({}, form())).toEqual({ error: SITE_V1_REFERENCE_MESSAGE });
    expect(writes).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  },
);
it("queries only caller-readable direct and historical v1 relationships without an archive filter", async () => {
  expect(await hasVisibleV1SiteReference(client, id)).toBe(false);
  expect(filters).toHaveBeenCalledWith("surveys", "authz_version", 1);
  expect(filters).toHaveBeenCalledWith("place_change_events", "surveys.authz_version", 1);
  expect(filters).toHaveBeenCalledWith(
    "place_change_events",
    "observations.surveys.authz_version",
    1,
  );
});
it.each([1, 2] as const)("retains the existing non-protected v%s save route", async (v) => {
  version = v;
  await expect(updateSite({}, form())).rejects.toThrow(`redirect:/sites/${id}`);
  expect(writes).toHaveBeenCalledWith(
    v === 2 ? "update_site_safe" : "sites",
    ...(v === 1 ? [expect.objectContaining({ name: "Edited Site" })] : []),
  );
});
it.each([1, 2] as const)(
  "does not reveal a hidden reference or raw DB error when v%s save is denied",
  async (v) => {
    version = v;
    writeError = { code: "42501", message: "legacy_v1_parent_read_only SECRET-SURVEY" };
    expect(await updateSite({}, form())).toEqual({ error: SITE_EDIT_REFUSED_MESSAGE });
    expect(revalidatePath).not.toHaveBeenCalled();
  },
);
it("does not report a zero-row update as saved", async () => {
  zeroRows = true;
  expect(await updateSite({}, form())).toEqual({ error: SITE_EDIT_REFUSED_MESSAGE });
  expect(revalidatePath).not.toHaveBeenCalled();
});
it("does not disclose protected-reference state without a readable Site catalog", async () => {
  catalogVisible = false;
  visibleReference = "survey";
  expect(await updateSite({}, form())).toEqual({ error: SITE_SAVE_FAILED_MESSAGE });
  expect(filters).not.toHaveBeenCalledWith("surveys", "authz_version", 1);
  expect(writes).not.toHaveBeenCalled();
});
it.each([1, 2] as const)("does not freeze the existing v%s Location-addition route", async (v) => {
  version = v;
  visibleReference = "survey";
  expect(
    await addLocation(client, {
      site_id: id,
      name: "Additional",
      code: null,
      location_type: "area",
      parent_location_id: null,
    }),
  ).toMatchObject({ error: null });
  expect(writes).toHaveBeenCalledWith(
    v === 2 ? "create_location_v2" : "locations",
    ...(v === 1 ? [expect.any(Object)] : []),
  );
});
