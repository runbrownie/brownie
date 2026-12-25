import type { HarnessId } from "@brownie/shared";
import { expect, test } from "vitest";
import { defaultHarness } from "./default-harness.ts";

const registry = (installed: HarnessId[]) => ({
  installed: (id: HarnessId) => installed.includes(id),
});

test("default harness: claude, then codex, then antigravity, by installed + usable credential", () => {
  const all: HarnessId[] = ["claude", "codex", "antigravity"];
  const creds =
    (...have: HarnessId[]) =>
    (id: HarnessId) =>
      have.includes(id);

  expect(defaultHarness(registry(all), creds("claude", "codex", "antigravity"))).toBe("claude");
  expect(defaultHarness(registry(all), creds("codex", "antigravity"))).toBe("codex");
  expect(defaultHarness(registry(all), creds("antigravity"))).toBe("antigravity");
  // Installed but no credential, or a credential but not installed: skipped.
  expect(defaultHarness(registry(["codex", "antigravity"]), creds("claude", "antigravity"))).toBe(
    "antigravity",
  );
  expect(defaultHarness(registry(all), creds())).toBe("claude");
  expect(defaultHarness(registry([]), creds("antigravity"))).toBe("claude");
});
