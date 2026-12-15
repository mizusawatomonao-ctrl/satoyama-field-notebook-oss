import { afterEach, expect, it, vi } from "vitest";
import { getCurrentParticipant, verifySession } from "@/lib/auth/dal";
import { canUseLocalOriginalCustody } from "./custody-features";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({ verifySession: vi.fn(), getCurrentParticipant: vi.fn() }));

const account = {
  participant_id: "participant",
  binding_id: "binding",
  binding_epoch: 1,
  auth_kind: "permanent",
  origin_kind: "account",
  current_kind: "account",
} as const;

function session(isAnonymous: boolean) {
  vi.mocked(verifySession).mockResolvedValue({
    user: { is_anonymous: isAnonymous },
  } as Awaited<ReturnType<typeof verifySession>>);
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each([undefined, "false", "TRUE"])("fails closed with flag %s", async (value) => {
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_ENABLED", value);
  await expect(canUseLocalOriginalCustody()).resolves.toBe(false);
  expect(verifySession).not.toHaveBeenCalled();
});

it("accepts a canonical permanent Account with neither legacy allowlist configured", async () => {
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_ENABLED", "true");
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_ACCOUNT_SHA256", undefined);
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_INSTALLATION_SHA256", undefined);
  session(false);
  vi.mocked(getCurrentParticipant).mockResolvedValue(account);
  await expect(canUseLocalOriginalCustody()).resolves.toBe(true);
});

it("rejects anonymous sessions before resolving the participant", async () => {
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_ENABLED", "true");
  session(true);
  await expect(canUseLocalOriginalCustody()).resolves.toBe(false);
  expect(getCurrentParticipant).not.toHaveBeenCalled();
});

it("propagates the normal unauthenticated redirect and rejects an unavailable Account", async () => {
  vi.stubEnv("LOCAL_ORIGINAL_CUSTODY_ENABLED", "true");
  const redirect = new Error("NEXT_REDIRECT");
  vi.mocked(verifySession).mockRejectedValueOnce(redirect);
  await expect(canUseLocalOriginalCustody()).rejects.toBe(redirect);

  session(false);
  vi.mocked(getCurrentParticipant).mockRejectedValue(new Error("no current participant"));
  await expect(canUseLocalOriginalCustody()).resolves.toBe(false);
});
