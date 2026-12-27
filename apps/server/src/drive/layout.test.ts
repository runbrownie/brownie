import { expect, test } from "vitest";
import {
  AGY_TOKEN_FILE,
  agyAccountFolder,
  agyAccountTokenFile,
  agyHomeFolder,
  agyHomeOf,
  holdsGeneratedFiles,
  isGeneratedFile,
} from "./layout.ts";

test("an Antigravity home's generated files are Brownie's; its own files aren't", () => {
  expect(isGeneratedFile(".agy-home/config/hooks.json")).toBe(true);
  expect(isGeneratedFile(".agy-home-s1/config/hooks.json")).toBe(true);
  expect(isGeneratedFile(".agy-home/AGENTS.md")).toBe(true);
  expect(isGeneratedFile(".agy-home/antigravity-cli/settings.json")).toBe(true);
  expect(isGeneratedFile(".agy-home/config/agents/x.md")).toBe(false);
});

test("only the folders that hold generated files are looked through", () => {
  for (const at of [
    ".agy-home/config",
    ".agy-home-s1/antigravity-cli",
    ".codex-home/rules",
    ".codex-home-s1/rules/a/b",
  ])
    expect(holdsGeneratedFiles(at), at).toBe(true);
  for (const at of [
    ".agy-home/config/skills",
    ".agy-home/antigravity-cli/brain",
    ".agy-home/rules",
    ".codex-home/sessions",
    ".claude-config/projects",
    "config",
  ])
    expect(holdsGeneratedFiles(at), at).toBe(false);
});

test("an Antigravity agent's home and account paths", () => {
  expect(agyHomeFolder("a1")).toBe("/agents/a1/.agy-home");
  expect(agyHomeFolder("a1", "s1")).toBe("/agents/a1/.agy-home-s1");
  expect(agyHomeOf("/w", "s1", true)).toBe("/w/.agy-home");
  expect(agyHomeOf("/w", "s1", false)).toBe("/w/.agy-home-s1");
  expect(agyAccountFolder("k1")).toBe("/accounts/antigravity/k1");
  expect(agyAccountTokenFile("k1")).toBe(`/accounts/antigravity/k1/.gemini/${AGY_TOKEN_FILE}`);
});
