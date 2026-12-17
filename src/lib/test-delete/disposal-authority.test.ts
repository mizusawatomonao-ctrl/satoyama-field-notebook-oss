import { expect, test, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { readDisposalAuthority } from "./disposal-authority";

const configured = { version: 1, generation: "2", types: ["migrated_empty_observation"] };

test("the versioned authority preserves M1 and accepts only canonical implemented types", () => {
  expect(readDisposalAuthority(JSON.stringify(configured))).toEqual(configured);
  const media = {
    ...configured,
    types: ["migrated_empty_observation", "migrated_media", "mixed_observation", "retired_preview"],
  };
  expect(readDisposalAuthority(JSON.stringify(media))).toEqual(media);
  for (const value of [
    undefined,
    "",
    "{}",
    "true",
    JSON.stringify({ ...configured, version: 2 }),
    JSON.stringify({ ...configured, generation: 2 }),
    JSON.stringify({ ...configured, generation: "0" }),
    JSON.stringify({ ...configured, types: [] }),
    JSON.stringify({ ...configured, types: ["migrated_*"] }),
    JSON.stringify({ ...configured, types: ["native_video"] }),
    JSON.stringify({ ...configured, types: ["a_preview_only"] }),
    JSON.stringify({ ...configured, types: [...configured.types, ...configured.types] }),
    JSON.stringify({ ...configured, types: [...media.types].reverse() }),
    JSON.stringify({ ...configured, alsoEnabled: true }),
    '{"version":2,"version":1,"generation":"2","types":["migrated_empty_observation"]}',
  ])
    expect(readDisposalAuthority(value)).toBeNull();
});
