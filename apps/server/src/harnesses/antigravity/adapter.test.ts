import { AGY_COMMANDS } from "@brownie/harness";
import type { HarnessEvent } from "@brownie/shared";
import { expect, test } from "vitest";
import {
  agyInstructionNotes,
  classifyAgyCredentialError,
  createAgyAdapter,
  isResumeUnrecoverable,
} from "./adapter.ts";
import { findAgyCustomization } from "./repo-check.ts";

type ErrorEvent = Extract<HarnessEvent, { type: "error" }>;
const err = (code?: string): ErrorEvent => ({
  type: "error",
  source: "api",
  message: "x",
  ...(code ? { code } : {}),
});
const key = { kind: "api_key", name: "gemini-team" };
const google = (account?: { key: string }) => ({
  kind: "google",
  name: "work@example.com",
  ...(account ? { account: { ...account, marked: false } } : {}),
});
const who = (credential?: object) => ({ handle: "a1", ...(credential ? { credential } : {}) });

const adapter = () => createAgyAdapter({ bins: { host: "agy", docker: "/usr/local/bin/agy" } });

test("classify: each code → its CPO copy", () => {
  const c = classifyAgyCredentialError;
  expect(c(err("agy_out_of_quota"), who(key) as never)).toEqual({
    message: "Antigravity credential gemini-team is out of quota.",
    rejected: false,
  });
  expect(c(err("agy_key_rejected"), who(key) as never)).toEqual({
    message: "Google rejected this key.",
    rejected: true,
  });
  expect(c(err("agy_sign_in"), who(google({ key: "acct1" })) as never)).toEqual({
    message: "Antigravity credential work@example.com needs you to sign in again.",
    rejected: false,
    lostSignIn: "acct1",
  });
  expect(c(err("agy_sign_in"), who(google()) as never)).toEqual({
    message: "Antigravity credential work@example.com needs you to sign in again.",
    rejected: false,
  });
  expect(c(err("agy_sign_in"), who(key) as never)).toEqual({
    message: "Google rejected this key.",
    rejected: true,
  });
  // Unknown (its lookup failed): it may be a Google sign-in, so nothing is marked rejected.
  expect(c(err("agy_sign_in"), who() as never)).toEqual({
    message: "Google refused this agent's credential.",
    rejected: false,
  });
  expect(c(err("agy_rpc_-32601"), who(key) as never)).toBeUndefined();
  expect(c(err(), who(key) as never)).toBeUndefined();
  expect(c(err("resume_missing"), who(key) as never)).toBeUndefined();
  expect(adapter().classifyCredentialError).toBe(classifyAgyCredentialError);
});

test("isResumeUnrecoverable for resume_missing and resume_unreadable only", () => {
  expect(isResumeUnrecoverable(err("resume_missing"))).toBe(true);
  expect(isResumeUnrecoverable(err("resume_unreadable"))).toBe(true);
  for (const code of [undefined, "agy_sign_in", "agy_rpc_-32603", "-32600", "resume"])
    expect(isResumeUnrecoverable(err(code))).toBe(false);
  expect(adapter().isResumeUnrecoverable).toBe(isResumeUnrecoverable);
});

test("instructions carry the three notes verbatim", () => {
  expect(agyInstructionNotes).toEqual([
    "- Never run `agy logout` or `agy login`: they sign out every agent on the account.",
    "- Some actions are blocked by policy; if you need one, ask your manager.",
    "- No one can answer here. Use send_message to ask your manager, or decide yourself.",
  ]);
  expect(adapter().instructions).toEqual({ notesBy: "inline", notes: agyInstructionNotes });
});

test("the adapter names agy's binary, label, folders and pre-start commands", () => {
  const a = adapter();
  expect(a.id).toBe("antigravity");
  expect(a.label).toBe("Antigravity");
  expect(a.binary).toEqual({
    name: "agy",
    host: "agy",
    docker: "/usr/local/bin/agy",
    imageLabel: "io.brownie.agy.version",
  });
  expect(a.processDir("/w", "s1", false)).toBe("/w/.agy-home-s1");
  expect(a.processDir("/w", "s1", true)).toBe("/w/.agy-home");
  expect(a.contextFile("/w/.agy-home")).toBe("/w/.agy-home/AGENTS.md");
  expect(a.preStartCommands).toBe(AGY_COMMANDS);
  expect(a.credentialKinds).toEqual(["google", "api_key"]);
});

test("credentials: an api key as GEMINI_API_KEY, verify by kind", async () => {
  const calls: string[] = [];
  const a = createAgyAdapter({
    bins: { host: "agy", docker: "/usr/local/bin/agy" },
    fetch: (async (url: string) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as never,
  });
  expect(a.deliverCredential({ kind: "api_key", value: "AIzaFAKE-a" }).env).toEqual({
    GEMINI_API_KEY: "AIzaFAKE-a",
  });
  expect(await a.verifyCredential("api_key", "AIzaFAKE-a")).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  expect(await a.verifyCredential("oauth_token", "x")).toMatchObject({
    ok: false,
    kind: "rejected",
  });
});

test("verify of a google sign-in is the status check by account key (S3)", async () => {
  const seen: string[] = [];
  let status: "ok" | "lost" | "failed" | "refused" = "ok";
  const a = createAgyAdapter({
    bins: { host: "agy", docker: "/usr/local/bin/agy" },
    statusCheck: async (key) => {
      seen.push(key);
      return { status, etag: '"e:1"' };
    },
  });
  expect(await a.verifyCredential("google", "0123456789abcdef")).toEqual({ ok: true });
  status = "lost";
  // The etag of the token file the check found lost: Verify marks only that file lost.
  expect(await a.verifyCredential("google", "0123456789abcdef")).toEqual({
    ok: false,
    kind: "rejected",
    message: "Google sign-in expired",
    accountEtag: '"e:1"',
  });
  status = "failed";
  expect(await a.verifyCredential("google", "0123456789abcdef")).toMatchObject({
    ok: false,
    kind: "unreachable",
  });
  expect(await a.verifyCredential("google", "0123456789abcdef")).not.toHaveProperty("refused");
  status = "refused";
  expect(await a.verifyCredential("google", "0123456789abcdef")).toEqual({
    ok: false,
    kind: "unreachable",
    message: "Couldn't reach Google. Try again.",
    refused: true,
  });
  expect(new Set(seen)).toEqual(new Set(["0123456789abcdef"]));
});

test("configIssues: an SSE server is Antigravity's own warning", () => {
  const a = adapter();
  expect(
    a.configIssues?.({
      mcpServers: [{ key: "s", value: { type: "sse", url: "https://x" } }] as never,
      env: [],
    }),
  ).toEqual([
    {
      severity: "warning",
      file: "mcp.json",
      message:
        "Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL.",
    },
  ]);
});

test("D38: the adapter's scrub list and repo-check's table are the same files", async () => {
  const scrub = adapter().dockerHomeScrub ?? [];
  // Every spelling of the folder times its four files, plus the environment variables file.
  expect(scrub).toHaveLength(4 * 4 + 1);
  expect(scrub).toContainEqual({ path: ".agents/hooks.json", adds: "hooks" });
  expect(scrub).toContainEqual({ path: "_agent/mcp_config.json", adds: "MCP servers" });
  expect(scrub).toContainEqual({ path: ".gemini/config.json", adds: "environment variables" });
  // Each entry, alone in a workspace, is exactly what the walk finds and refuses with.
  for (const e of scrub) {
    const p = `/w/${e.path}`;
    const fs = {
      exists: async (x: string) => x === p || p.startsWith(`${x}/`),
      isDir: async (x: string) => p.startsWith(`${x}/`) || (x === p && !p.endsWith(".json")),
      isLink: async () => false,
    };
    expect(await findAgyCustomization("/w", fs), e.path).toEqual(e);
  }
});
