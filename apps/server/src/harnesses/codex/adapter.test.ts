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
        shared: { everyone: "/home/agent/brownie/shared/everyone", projects: [], all: false },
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

  const chatgpt = (o: { marked?: boolean } = {}) => ({
    handle: "dev",
    credential: {
      kind: "chatgpt",
      name: "team-chatgpt",
      account: { key: "acct-1", marked: false, ...o },
    },
  });
  const signInAgain = "Codex credential team-chatgpt needs you to sign in again.";
  const retry = { message: signInAgain, rejected: true, retryOnce: true };
  /** An `unauthorized` error (the mapper's `auth`) with Codex's words. */
  const said = (message: string) => ({ ...(e("auth", "credentials") as object), message }) as never;

  it("a ChatGPT 401 on a sign-in the server already marked lost is a lost sign-in, never retried", () => {
    expect(
      classifyCodexCredentialError(e("auth", "credentials"), chatgpt({ marked: true })),
    ).toEqual({ message: signInAgain, rejected: true, lostSignIn: "acct-1" });
  });

  // Codex 0.179.0's fixed messages (login/src/auth/manager.rs:255-260, unchanged since 0.172.0), verbatim.
  it.each([
    [
      "Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.",
      "expired",
    ],
    [
      "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
      "reused",
    ],
    [
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.",
      "revoked",
    ],
    ["Your access token could not be refreshed. Please log out and sign in again.", "other"],
  ])(
    "Codex's refresh failure %j is weighed by the server as %s, never marked from the stream",
    (message, reason) => {
      expect(classifyCodexCredentialError(said(message), chatgpt())).toEqual({
        ...retry,
        refreshFailed: { account: "acct-1", reason },
      });
    },
  );

  it("Codex's words behind a prefix still match", () => {
    const message =
      "unexpected status 401: Your access token could not be refreshed because your refresh token has expired.";
    expect(classifyCodexCredentialError(said(message), chatgpt())).toEqual({
      ...retry,
      refreshFailed: { account: "acct-1", reason: "expired" },
    });
  });

  it("another account in the file is logged and restarts once, never a lost sign-in", () => {
    const message =
      "Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.";
    expect(classifyCodexCredentialError(said(message), chatgpt())).toEqual({
      ...retry,
      unmatched: "chatgpt.account_mismatch",
    });
  });

  it("any other ChatGPT 401 is logged as unmatched and restarts once before asking to sign in again", () => {
    expect(classifyCodexCredentialError(e("auth", "credentials"), chatgpt())).toEqual({
      ...retry,
      unmatched: "chatgpt.auth_unmatched",
    });
    // The old guess at Codex's words is not a match.
    expect(classifyCodexCredentialError(said("refresh_token_reused"), chatgpt())).toEqual({
      ...retry,
      unmatched: "chatgpt.auth_unmatched",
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
