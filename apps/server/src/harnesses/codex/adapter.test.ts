import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CODEX } from "@brownie/shared";
import { describe, expect, it } from "vitest";
import { buildInstructions } from "../../workspace/instructions.ts";
import {
  classifyCodexCredentialError,
  codexCredentialHooks,
  codexInstructionNotes,
} from "./adapter.ts";
import { codexContextFile } from "./workspace.ts";

describe("codex adapter pieces", () => {
  it("puts the instructions in CODEX_HOME/AGENTS.md", () => {
    expect(codexContextFile("/w/.codex-home")).toBe("/w/.codex-home/AGENTS.md");
  });

  it("adds the policy and request_user_input lines, and no CronCreate", () => {
    const text = buildInstructions(
      {
        self: { ref: "a1b2c3d4", handle: "dev" },
        displayName: "Dev",
        description: "d",
        persona: "Be brief.",
        manager: { kind: "human", ref: "h1", handle: "or", name: "Or" },
        workdir: "/w",
        notes: { path: "/w/AGENTS.md" },
        projects: [],
        secretNames: [],
        peers: [],
        reports: [],
        humans: [],
        kind: "persistent",
        spawner: null,
        spawning: false,
        chiefOfStaff: null,
        scheduling: null,
        descriptionWrittenBy: null,
      },
      { label: CODEX.label, caps: CODEX.capabilities, notes: codexInstructionNotes },
    );
    expect(text).toContain(
      "Some commands are blocked by policy; if you need one, ask your manager.",
    );
    expect(text).toContain(
      "No one can answer here. Use send_message to ask your manager, or decide yourself.",
    );
    expect(text).toContain("Be brief.");
    expect(text).not.toContain("CronCreate");
  });
});

describe("codex credential hooks (spec §8)", () => {
  const e = (code: string, fix?: "credentials") =>
    ({
      type: "error",
      source: "api",
      message: "raw text sk-test-FAKE",
      code,
      ...(fix ? { fix } : {}),
    }) as never;

  it("a spend limit gets the exact copy with the handle and does not mark the credential rejected", () => {
    for (const code of [
      "apiKeySpendLimitExceeded",
      "projectSpendLimitExceeded",
      "organizationSpendLimitExceeded",
    ])
      expect(classifyCodexCredentialError(e(code, "credentials"), { handle: "dev" })).toEqual({
        message:
          "OpenAI spend limit reached for this key. Raise it on platform.openai.com, then restart @dev.",
        rejected: false,
      });
  });

  it("auth gets 'OpenAI rejected this key.' and marks the credential rejected", () => {
    expect(classifyCodexCredentialError(e("auth", "credentials"), { handle: "dev" })).toEqual({
      message: "OpenAI rejected this key.",
      rejected: true,
    });
  });

  it("a rate limit, an unknown code and an error without fix:credentials are ordinary errors", () => {
    expect(classifyCodexCredentialError(e("rateLimitExceeded"), { handle: "dev" })).toBeUndefined();
    expect(classifyCodexCredentialError(e("auth"), { handle: "dev" })).toBeUndefined();
    expect(
      classifyCodexCredentialError(e("other", "credentials"), { handle: "dev" }),
    ).toBeUndefined();
  });

  it("deliver writes the key file in the owner's keys/ and mounts that folder at <workdir>/.bwn-keys; release empties then removes it", async () => {
    const state = path.join(mkdtempSync(path.join(tmpdir(), "codex-hooks-")), "state");
    const hooks = codexCredentialHooks({ stateDir: state });
    const d = hooks.deliverCredential(
      { kind: "api_key", value: "sk-test-FAKE-hooks" },
      {
        ref: "r9",
        ownerRef: "r9",
        workdir: "/fh/agents/r9/workspace",
        processDir: "/fh/agents/r9/workspace/.codex-home",
      },
    );
    const file = path.join(state, "workspaces", "r9", "keys", "r9.json");
    expect(d.files).toEqual([
      {
        hostPath: path.dirname(file),
        mountTarget: "/fh/agents/r9/workspace/.bwn-keys",
        readOnly: true,
        keys: { file: "r9.json", link: "/fh/agents/r9/workspace/.codex-home/auth.json" },
      },
    ]);
    expect(readFileSync(file, "utf8")).toContain("sk-test-FAKE-hooks");
    await hooks.releaseCredential?.({ ref: "r9", ownerRef: "r9", how: "stop" });
    expect(readFileSync(file, "utf8")).toBe("");
    await hooks.releaseCredential?.({ ref: "r9", ownerRef: "r9", how: "remove" });
    expect(existsSync(file)).toBe(false);
    expect(() =>
      hooks.deliverCredential(
        { kind: "oauth_token", value: "x" },
        { ref: "r9", ownerRef: "r9", workdir: "/w", processDir: "/w/.codex-home" },
      ),
    ).toThrow();
    rmSync(path.dirname(state), { recursive: true, force: true });
  });
});
