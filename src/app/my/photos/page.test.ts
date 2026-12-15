import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MyPhotosPage from "./page";
import HomePage from "@/app/page";
import manifest from "@/app/manifest";
import { cacheRouteDecision } from "@/lib/pwa/cache-policy";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), participant: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/dal", () => ({
  verifySession: mocks.verify,
  getCurrentParticipant: mocks.participant,
  getCurrentProfile: async () => null,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/components/media/local-photo-rescue", () => ({
  LocalPhotoRescueScreen: () => "PHOTO_SCREEN",
}));
vi.mock("@/components/auth/logout-guard", () => ({ LogoutGuard: () => null }));
vi.mock("@/lib/field/site-access", () => ({ listSites: async () => [] }));
vi.mock("@/lib/field/session-route-access", () => ({ listHomeSessions: async () => [] }));
vi.mock("@/lib/field/session-management", () => ({
  listActiveLeaderProgramsSafe: async () => [],
  listLeaderProgramsForSessionManagementSafe: async () => [],
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PHOTO_CUSTODY_TRIAL_ENABLED", "true");
  mocks.verify.mockResolvedValue({
    user: { is_anonymous: false, email: "self@test" },
    supabase: {},
  });
  mocks.participant.mockResolvedValue({ auth_kind: "permanent", current_kind: "account" });
});
afterEach(() => vi.unstubAllEnvs());

it("OFF denies before identity work and hides the Home entry", async () => {
  vi.stubEnv("PHOTO_CUSTODY_TRIAL_ENABLED", undefined);
  vi.stubEnv("NEXT_PUBLIC_PHOTO_CUSTODY_TRIAL_ENABLED", "true");
  await expect(MyPhotosPage()).rejects.toThrow("NOT_FOUND");
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.participant).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(await HomePage())).not.toContain('href="/my/photos"');
});

it("ON verifies Auth and canonical Account before rendering, and links from Home", async () => {
  expect(renderToStaticMarkup(await MyPhotosPage())).toContain("PHOTO_SCREEN");
  expect(mocks.verify).toHaveBeenCalled();
  expect(mocks.participant).toHaveBeenCalled();
  const home = renderToStaticMarkup(await HomePage());
  expect(home).toContain('href="/my/photos"');
  expect(home).toContain("写真を保管する");
});

it("unauthenticated and expired server verification never render the screen", async () => {
  mocks.verify.mockRejectedValue(new Error("LOGIN_REDIRECT"));
  await expect(MyPhotosPage()).rejects.toThrow("LOGIN_REDIRECT");
  expect(mocks.participant).not.toHaveBeenCalled();
});

it.each([
  { auth_kind: "anonymous", current_kind: "guest" },
  { auth_kind: "permanent", current_kind: "guest" },
  { auth_kind: "anonymous", current_kind: "account" },
])("rejects an ineligible canonical participant: %j", async (participant) => {
  mocks.participant.mockResolvedValue(participant);
  await expect(MyPhotosPage()).rejects.toThrow("NOT_FOUND");
  expect(renderToStaticMarkup(await HomePage())).not.toContain('href="/my/photos"');
});

it("refuses anonymous Auth or unknown canonical identity without disclosing errors", async () => {
  mocks.verify.mockResolvedValue({ user: { is_anonymous: true }, supabase: {} });
  await expect(MyPhotosPage()).rejects.toThrow("NOT_FOUND");
  expect(mocks.participant).not.toHaveBeenCalled();
  mocks.verify.mockResolvedValue({ user: { is_anonymous: false }, supabase: {} });
  mocks.participant.mockRejectedValue(new Error("PRIVATE_BINDING_DETAILS"));
  await expect(MyPhotosPage()).rejects.toThrow("NOT_FOUND");
  expect(renderToStaticMarkup(await HomePage())).not.toContain('href="/my/photos"');
});

it("keeps the route inside standalone scope and outside shared PWA caches", () => {
  expect(manifest()).toMatchObject({ start_url: "/", scope: "/", display: "standalone" });
  for (const hasRscHeader of [false, true])
    expect(
      cacheRouteDecision({
        sameOrigin: true,
        pathname: "/my/photos",
        method: "GET",
        mode: "cors",
        destination: "",
        hasRscHeader,
      }),
    ).toBe("network-only");
});
