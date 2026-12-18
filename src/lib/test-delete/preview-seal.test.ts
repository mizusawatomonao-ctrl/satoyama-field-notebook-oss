import { randomUUID } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createPreviewSeal, createUpperPreviewSeal, manifestDigest } from "./preview-seal";
import { testDeleteUiEnabled, upperCleanupEnabled } from "./features";
const identity = {
  subject: randomUUID(),
  anonymous: false,
  expiresAt: "2099-01-01T00:00:00Z",
  binding: JSON.stringify([randomUUID(), randomUUID(), randomUUID(), randomUUID(), 1, "permanent"]),
  authSessionId: randomUUID(),
};
const url = `postgresql://dedicated:${randomUUID()}@localhost/postgres`;
describe("server-owned destructive preview seal", () => {
  test("opaque fingerprint binds actor, all six binding fields, Session, target and request", () => {
    const seal = createPreviewSeal(url),
      observation = randomUUID(),
      request = randomUUID();
    const manifest = {
      scope_id: randomUUID(),
      scope: { review_sha256: "PRIVATE_REVIEW", enabled: true },
      observation_id: observation,
    };
    const token = seal.seal(identity, observation, request, manifest);
    expect(token).not.toContain("PRIVATE_REVIEW");
    expect(Buffer.from(token, "base64url").toString()).not.toContain("PRIVATE_REVIEW");
    expect(seal.open(token, identity)).toMatchObject({
      observationId: observation,
      requestId: request,
      digest: manifestDigest(manifest),
    });
    for (const changed of [
      { ...identity, subject: randomUUID() },
      { ...identity, binding: identity.binding.replace(",1,", ",2,") },
      { ...identity, authSessionId: randomUUID() },
    ])
      expect(() => seal.open(token, changed)).toThrow();
    expect(() =>
      createPreviewSeal(url.replace(new URL(url).password, randomUUID())).open(token, identity),
    ).toThrow();
    const bytes = Buffer.from(token, "base64url");
    bytes[30] ^= 1;
    expect(() => seal.open(bytes.toString("base64url"), identity)).toThrow();
  });
  test("expiry and credential rotation require a new confirmation", () => {
    const seal = createPreviewSeal(url),
      token = seal.seal(identity, randomUUID(), randomUUID(), { scope_id: randomUUID() });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    expect(() => seal.open(token, identity)).toThrow();
    vi.restoreAllMocks();
    expect(() => createPreviewSeal("postgresql://dedicated:short@localhost/postgres")).toThrow();
  });
  test("canonical fingerprint covers nested scope and dependency changes", () => {
    expect(manifestDigest({ b: 1, a: { y: 2, x: 3 } })).toBe(
      manifestDigest({ a: { x: 3, y: 2 }, b: 1 }),
    );
    expect(manifestDigest({ scope: { enabled: true } })).not.toBe(
      manifestDigest({ scope: { enabled: false } }),
    );
  });
  test("neither gate enables the feature on its own", () => {
    expect(testDeleteUiEnabled({})).toBe(false);
    expect(testDeleteUiEnabled({ TEST_DELETE_UI_ENABLED: "true" })).toBe(false);
    expect(testDeleteUiEnabled({ TEST_DELETE_NO_MEDIA_ENABLED: "true" })).toBe(false);
    expect(
      testDeleteUiEnabled({ TEST_DELETE_UI_ENABLED: "true", TEST_DELETE_NO_MEDIA_ENABLED: "true" }),
    ).toBe(true);
  });
  test("upper confirmation requires its own flag and an unexpired exact-target proof", () => {
    const base = { TEST_DELETE_UI_ENABLED: "true", TEST_DELETE_NO_MEDIA_ENABLED: "true" };
    expect(upperCleanupEnabled(base)).toBe(false);
    expect(upperCleanupEnabled({ ...base, TEST_DELETE_UPPER_ENABLED: "true" })).toBe(true);
    const seal = createUpperPreviewSeal(url, identity);
    const target = { kind: "site" as const, targetId: randomUUID(), requestId: randomUUID() };
    const digest = "a".repeat(64);
    const proof = seal.seal(target, digest);
    expect(seal.open({ ...target, proof })).toBe(digest);
    expect(() => seal.open({ ...target, kind: "location", proof })).toThrow();
    expect(() => seal.open({ ...target, targetId: randomUUID(), proof })).toThrow();
    expect(() => seal.open({ ...target, requestId: randomUUID(), proof })).toThrow();
    const newSession = createUpperPreviewSeal(url, { ...identity, authSessionId: randomUUID() });
    expect(() => newSession.open({ ...target, proof })).toThrow();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      expect(() => seal.open({ ...target, proof })).toThrow();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
