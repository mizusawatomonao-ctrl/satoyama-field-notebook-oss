import { afterEach, expect, it, vi } from "vitest";
import LocalPhotosDevelopmentPage from "./page";

vi.mock("@/components/media/local-photo-rescue", () => ({ LocalPhotoRescueScreen: () => null }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
}));
afterEach(() => vi.unstubAllEnvs());
it.each(["production", "test"])("page itself denies %s independently of the proxy", (mode) => {
  vi.stubEnv("NODE_ENV", mode);
  expect(() => LocalPhotosDevelopmentPage()).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
});
it("only renders the private surface in local development", () => {
  vi.stubEnv("NODE_ENV", "development");
  expect(LocalPhotosDevelopmentPage()).toBeDefined();
});
