import type { profileSummarySchema } from "@brownie/shared";
import { expect, test } from "vitest";
import type { z } from "zod";
import { dockerRunner, hostRunner, sshHostRunner } from "@/test/session-fixtures";
import { consentNote } from "./consent-note";

type Summary = z.infer<typeof profileSummarySchema>;
const p = (over: Partial<Summary> = {}): Summary => ({
  name: "designer",
  displayName: "Designer",
  description: "",
  harness: "claude",
  runner: dockerRunner,
  permissionMode: "auto",
  errors: 0,
  warnings: 0,
  spawnableBy: 0,
  secretEnvNames: [],
  ...over,
});
const SECRETS = "Spawned agents get designer's secrets: FIGMA_TOKEN.";
const CODEX =
  "They run on Codex, with no approval prompts. Its limits are its container and the profile's forbidden commands.";
const LOCAL =
  "They run on Codex directly on this machine, with full access and no approval prompts.";

test.each<[string, Summary, string | undefined, string | null]>([
  ["secrets only", p({ secretEnvNames: ["FIGMA_TOKEN"] }), undefined, SECRETS],
  [
    "secrets and a credential",
    p({ secretEnvNames: ["FIGMA_TOKEN"], credential: "team-key" }),
    undefined,
    `${SECRETS} They use credential team-key.`,
  ],
  [
    "a Codex profile",
    p({
      harness: "codex",
      permissionMode: undefined,
      secretEnvNames: ["FIGMA_TOKEN"],
      credential: "team-key",
    }),
    undefined,
    `${SECRETS} They use credential team-key. ${CODEX}`,
  ],
  [
    "a Codex profile on a Host runner replaces the container sentence",
    p({ harness: "codex", permissionMode: undefined, runner: hostRunner }),
    undefined,
    LOCAL,
  ],
  [
    "a Claude Code bypass profile",
    p({ permissionMode: "bypass", secretEnvNames: ["FIGMA_TOKEN"] }),
    undefined,
    `${SECRETS} They run without permission checks (bypass mode).`,
  ],
  [
    "a Claude Code bypass profile, spawner on another harness",
    p({ permissionMode: "bypass" }),
    "codex",
    "They run on Claude Code without permission checks (bypass mode).",
  ],
  ["an auto Claude Code profile with nothing else", p(), undefined, null],
])("consentNote: %s", (_n, profile, spawner, want) => {
  expect(consentNote(profile, spawner as "codex" | undefined)).toBe(want);
});

test("a Codex profile on an SSH Host runner names the host and user, not this machine", () => {
  expect(
    consentNote(p({ harness: "codex", permissionMode: undefined, runner: sshHostRunner })),
  ).toBe("They run on Codex on gpu-box as ubuntu, with full access and no approval prompts.");
});

test.each([
  [
    "Docker",
    dockerRunner,
    "They run on Antigravity, with no approval prompts. Its limits are its container and the profile's deny rules.",
  ],
  [
    "Host",
    hostRunner,
    "They run on Antigravity on the host, with no approval prompts. Their only limits are the profile's deny rules.",
  ],
  [
    "SSH Host (names the host and user, as Codex's does)",
    sshHostRunner,
    "They run on Antigravity on gpu-box as ubuntu, with no approval prompts. Their only limits are the profile's deny rules.",
  ],
])("an Antigravity profile on %s", (_n, runner, want) => {
  expect(consentNote(p({ harness: "antigravity", permissionMode: undefined, runner }))).toBe(want);
});

test("every sentence starts Spawned agents or They (the container sentence's second half is Its limits), one paragraph with no bullets", () => {
  const note = consentNote(
    p({ harness: "codex", permissionMode: undefined, credential: "k", secretEnvNames: ["A_B"] }),
  ) as string;
  expect(note).not.toMatch(/\n|•/);
  for (const s of note.split(/(?<=\.) /))
    expect(s).toMatch(/^(Spawned agents|They|Its limits are) /);
});
