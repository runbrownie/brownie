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

  const chatgpt = (o: { marked?: boolean; fileUnusable?: boolean } = {}) => ({
    handle: "dev",
    credential: {
      kind: "chatgpt",
      name: "team-chatgpt",
      account: { key: "acct-1", marked: false, fileUnusable: false, ...o },
    },
  });
  const signInAgain = "Codex credential team-chatgpt needs you to sign in again.";

  it.each([
    [
      "Codex says the refresh token was reused",
      e("auth", "credentials"),
      chatgpt(),
      "refresh_token_reused",
    ],
    [
      "the server's refresh marked it lost",
      e("auth", "credentials"),
      chatgpt({ marked: true }),
      "",
    ],
    [
      "its account file is empty or won't parse",
      e("auth", "credentials"),
      chatgpt({ fileUnusable: true }),
      "",
    ],
  ])("a ChatGPT 401 when %s is a lost sign-in, never retried", (_why, base, who, detail) => {
    const err = detail ? { ...(base as object), detail } : base;
    expect(classifyCodexCredentialError(err as never, who)).toEqual({
      message: signInAgain,
      rejected: true,
      lostSignIn: "acct-1",
    });
  });

  it("any other ChatGPT 401 restarts once before asking to sign in again", () => {
    expect(classifyCodexCredentialError(e("auth", "credentials"), chatgpt())).toEqual({
      message: signInAgain,
      rejected: true,
      retryOnce: true,
    });
  });

  it("a rate limit, an unknown code and an error without fix:credentials are ordinary errors", () => {
    expect(classifyCodexCredentialError(e("rateLimitExceeded"), { handle: "dev" })).toBeUndefined();
    expect(classifyCodexCredentialError(e("auth"), { handle: "dev" })).toBeUndefined();
    expect(
      classifyCodexCredentialError(e("other", "credentials"), { handle: "dev" }),
    ).toBeUndefined();
  });

  it("a credential kind Codex doesn't take is refused before anything reaches the process", () => {
    const hooks = codexCredentialHooks({});
    expect(() => hooks.deliverCredential({ kind: "oauth_token", value: "x" })).toThrow(
      "Codex has no oauth_token credentials.",
    );
  });
});

describe("Codex instruction notes", () => {
  it("tell the agent never to run codex logout", () => {
    expect(codexInstructionNotes).toContain(
      "- Never run `codex logout`: it signs out every agent on the account.",
    );
  });
});
