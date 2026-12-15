import { afterEach, expect, it, vi } from "vitest";
import { vaultFirstCaptureEnabled } from "./v2-features";
vi.mock("server-only", () => ({}));
afterEach(() => vi.unstubAllEnvs());
it("defaults OFF independently of R3, LF trial and NEXT_PUBLIC values", () => {
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", undefined);
  vi.stubEnv("NATIVE_MEDIA_UPLOAD_ENABLED", "true");
  vi.stubEnv("PHOTO_CUSTODY_TRIAL_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
  expect(vaultFirstCaptureEnabled()).toBe(false);
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "true");
  expect(vaultFirstCaptureEnabled()).toBe(true);
  vi.stubEnv("V2_VAULT_FIRST_CAPTURE_ENABLED", "false");
  expect(vaultFirstCaptureEnabled()).toBe(false);
});
