import { beforeEach, expect, it, vi } from "vitest";
import { reviewSurveyTime, submitSurveyTime } from "./survey-time-actions";
import { verifySession } from "@/lib/auth/dal";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { V1_READ_ONLY_MESSAGE } from "./v1-read-only";
import type { Database } from "@/lib/supabase/database.types";
import type { SupabaseClient, User } from "@supabase/supabase-js";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ unstable_rethrow: vi.fn() }));
const surveyId = "11111111-1111-4111-8111-111111111111";
const requestId = "22222222-2222-4222-8222-222222222222";
const eventId = "33333333-3333-4333-8333-333333333333";
const input = {
  surveyId,
  requestId,
  startedWall: "2026-10-08T23:00:12",
  endedWall: "2026-10-09T01:00:45",
  timeZone: "Asia/Tokyo",
  reason: " 原記録と照合 \n",
};
const survey = {
  id: surveyId,
  owner_id: "owner",
  authz_version: 1,
  started_at: "2026-10-08T14:30:12.123456Z",
  ended_at: "2026-10-08T16:00:45.654321Z",
  time_zone: "Asia/Tokyo",
  archived_at: null,
};
const actor = {
  participant_id: "participant",
  binding_id: "binding",
  binding_epoch: 1,
  auth_kind: "permanent",
  origin_kind: "account",
  current_kind: "account",
};
const rpc = vi.fn();
const from = vi.fn();
const claims = vi.fn();
const query = { select: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn() };
const jar = new Map<string, string>();
const client = { from, rpc, auth: { getClaims: claims } } as unknown as SupabaseClient<Database>;
beforeEach(() => {
  vi.resetAllMocks();
  jar.clear();
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: (name: string, value: string) => jar.set(name, value),
  } as unknown as Awaited<ReturnType<typeof cookies>>);
  vi.mocked(verifySession).mockResolvedValue({ user: { id: "owner" } as User, supabase: client });
  claims.mockResolvedValue({
    data: { claims: { sub: "owner", session_id: "session-a" } },
    error: null,
  });
  query.select.mockReturnValue(query);
  query.eq.mockReturnValue(query);
  query.maybeSingle.mockResolvedValue({ data: survey, error: null });
  from.mockReturnValue(query);
  rpc.mockImplementation(async (name) => {
    if (name === "current_participant") return { data: [actor], error: null };
    if (name === "review_survey_time_v1")
      return {
        data: [
          {
            review_receipt: "a".repeat(64),
            outside_observation_count: 1,
            confirmation_required: true,
          },
        ],
        error: null,
      };
    return { data: eventId, error: null };
  });
});

it("G0 blocks time review before issuing a new receipt", async () => {
  expect(await reviewSurveyTime(input)).toEqual({
    status: "unavailable",
    error: V1_READ_ONLY_MESSAGE,
  });
  expect(rpc).not.toHaveBeenCalled();
  expect(jar.size).toBe(0);
});
it.each(["prior receipt", "timeout", "unknown result"])(
  "G0 never turns %s into a new correction success",
  async (token) => {
    expect(await submitSurveyTime({ input, token, confirmed: true })).toEqual({
      status: "unavailable",
      error: V1_READ_ONLY_MESSAGE,
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  },
);
it("keeps malformed requests and inaccessible targets bounded", async () => {
  expect(await reviewSurveyTime(null)).toMatchObject({ status: "editing" });
  query.maybeSingle.mockResolvedValue({ data: null, error: { message: "private" } });
  const result = await reviewSurveyTime(input);
  expect(result.status).toBe("unavailable");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(rpc).not.toHaveBeenCalled();
});
