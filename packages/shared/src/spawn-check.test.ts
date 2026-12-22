import { describe, expect, test } from "vitest";
import { agentText, humanText, spawnCheck } from "./spawn-check.ts";

const base = {
  spawner: { harness: "claude" },
  profile: { name: "designer", harness: "claude" },
} as const;

describe("spawnCheck", () => {
  test("refuses a cross-harness profile with no credential, in both texts", () => {
    const refusal = spawnCheck({
      ...base,
      profile: { name: "designer-codex", harness: "codex" },
    });
    expect(refusal).toEqual({ kind: "no_credential", profile: "designer-codex", harness: "codex" });
    if (!refusal) throw new Error("expected a refusal");
    expect(agentText(refusal)).toBe(
      "Profile designer-codex has no credential for Codex. Set one on the profile.",
    );
    expect(humanText(refusal)).toBe(
      "Profile designer-codex has no credential yet. Set one on the profile before this agent can spawn it.",
    );
  });

  test.each([
    ["same harness without a profile credential", base],
    [
      "cross harness with a profile credential",
      { ...base, profile: { name: "p", harness: "codex", credential: "k" } },
    ],
    ["same harness with one", { ...base, profile: { ...base.profile, credential: "k" } }],
  ] as const)("allows %s", (_n, input) => {
    expect(spawnCheck(input as Parameters<typeof spawnCheck>[0])).toBeNull();
  });

  test("agentText can name a started agent instead of a profile", () => {
    expect(agentText({ kind: "no_credential", profile: "x", harness: "codex" }, "@bob")).toBe(
      "@bob has no credential for Codex. Set one on the profile.",
    );
  });
});
