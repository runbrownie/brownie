import { describe, expect, test } from "vitest";
import { ApiError } from "../errors.ts";
import { isCredentialPath, parseDrivePath } from "./drive-files.ts";

describe("parseDrivePath", () => {
  test.each(["/etc", "a/../b", "..", "./a", "a//b", "a/", "a\0b"])(
    "%j is refused as invalid_path",
    (raw) => {
      let caught: unknown;
      try {
        parseDrivePath(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect(caught).toMatchObject({ status: 400, code: "invalid_path" });
    },
  );

  test.each([
    ["", []],
    ["projects/brownie/a b#1%.md", ["projects", "brownie", "a b#1%.md"]],
    [".claude-config", [".claude-config"]],
  ])("%j parses to its segments", (raw, segments) => {
    expect(parseDrivePath(raw)).toEqual(segments);
  });
});

describe("isCredentialPath", () => {
  test.each([
    "/agents/abc/.codex-home/auth.json",
    "/agents/abc/.codex-home-s1/auth.json",
    "/accounts/chatgpt/acme/auth.json",
    "/accounts",
  ])("%s is a credential", (p) => expect(isCredentialPath(p)).toBe(true));

  test.each([
    "/agents/abc/auth.json",
    "/agents/abc/.codex-home/config.toml",
    "/agents/abc/notes/.codex-home/other/auth.json",
    "/team/accounts/x",
  ])("%s is not", (p) => expect(isCredentialPath(p)).toBe(false));
});

describe("the Antigravity token link (spec §16 M7)", () => {
  test("Files lists the token link as a credential file", () => {
    for (const p of [
      "/agents/abc/.agy-home/antigravity-cli/antigravity-oauth-token-unified",
      "/agents/abc/.agy-home-s1/antigravity-cli/antigravity-oauth-token-unified",
      "/accounts/antigravity/0123456789abcdef/.gemini/antigravity-cli/antigravity-oauth-token-unified",
    ])
      expect(isCredentialPath(p), p).toBe(true);
    for (const p of [
      "/agents/abc/.agy-home/antigravity-cli/settings.json",
      "/agents/abc/antigravity-cli/antigravity-oauth-token-unified",
      "/agents/abc/notes/.agy-home/x/antigravity-cli/antigravity-oauth-token-unified",
    ])
      expect(isCredentialPath(p), p).toBe(false);
  });
});
