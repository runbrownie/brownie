import {
  CODEX_COMMANDS,
  createCodexDriver,
  type DriverLog,
  isCodexResumeUnrecoverable,
} from "@brownie/harness";
import { CODEX } from "@brownie/shared";
import { codexHomeOf } from "../../drive/layout.ts";
import { CODEX_LOGOUT_NOTE } from "../../workspace/instructions.ts";
import type { HarnessAdapter, RefreshFailure } from "../types.ts";
import { deliverCodexAccount, deliverCodexKey } from "./credential.ts";
import { secretNamesOf, toCodexMcp } from "./mcp.ts";
import { type CodexModelSource, codexModelLister } from "./models.ts";
import { verifyCodexKey } from "./verify.ts";
import { codexContextFile, prepareCodexWorkspace } from "./workspace.ts";

/** What a Codex agent's instructions add to "Your workspace" (spec §15, §12.6). */
export const codexInstructionNotes: readonly string[] = [
  "- Some commands are blocked by policy; if you need one, ask your manager.",
  "- No one can answer here. Use send_message to ask your manager, or decide yourself.",
  CODEX_LOGOUT_NOTE,
];

const SPEND_LIMITS = new Set([
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
]);

/** The error copy of spec §8.3 (exact). */
export const codexSpendLimitMessage = (handle: string) =>
  `OpenAI spend limit reached for this key. Raise it on platform.openai.com, then restart @${handle}.`;
export const CODEX_KEY_REJECTED = "OpenAI rejected this key.";

/**
 * Codex 0.179.0's fixed words for a permanent refresh failure (`login/src/auth/manager.rs:255-260`, unchanged since
 * 0.172.0): an `unauthorized` error whose message holds this. The reason is told by the phrase after it. Pinned to that
 * version: a Codex bump re-checks these words, since an unmatched `auth` error is only logged and never marks a sign-in
 * lost.
 */
const REFRESH_FAILED = "Your access token could not be refreshed";
const REFRESH_REASONS: [string, RefreshFailure][] = [
  ["has expired", "expired"],
  ["was already used", "reused"],
  ["was revoked", "revoked"],
];
/** The one refresh failure that isn't a lost sign-in: the file now holds another account, or none. */
const ACCOUNT_MISMATCH = "you have since logged out or signed in to another account";

/** Why Codex couldn't refresh, from its message; `mismatch` for another account; undefined for any other words. */
function refreshFailureOf(message: string): RefreshFailure | "mismatch" | undefined {
  // Codex 0.179.0 (login/src/auth/manager.rs:255-260). `includes`, not `startsWith`: a prefix added on the way stays matched.
  if (!message.includes(REFRESH_FAILED)) return undefined;
  if (message.includes(ACCOUNT_MISMATCH)) return "mismatch";
  return REFRESH_REASONS.find(([phrase]) => message.includes(phrase))?.[1] ?? "other";
}

/**
 * Spec §8.3, API key: a spend limit or an `auth` error (a 401 after retries) with `fix: "credentials"` errors the agent.
 * A rate limit isn't here: the mapper turns it into `rate_limited`, which pauses the credential. The message is the
 * adapter's own copy, never Codex's text (which could echo a key).
 *
 * Runners spec §10.3, a ChatGPT sign-in: the 401 is a lost sign-in (`lostSignIn`, no retry) when the server already
 * marked it lost. When Codex says it couldn't refresh the sign-in (`refreshFailed`), the runtime weighs that against the
 * account file before anything is marked, and restarts the agent once if it isn't lost. Any other 401 restarts once and
 * is logged as unmatched (`unmatched`).
 */
export const classifyCodexCredentialError: NonNullable<
  HarnessAdapter["classifyCredentialError"]
> = (e, who) => {
  if (e.fix !== "credentials") return undefined;
  if (e.code && SPEND_LIMITS.has(e.code))
    return { message: codexSpendLimitMessage(who.handle), rejected: false };
  if (e.code === "auth") {
    // A ChatGPT login that expired is not a rejected key: Codex may have refreshed the tokens meanwhile, so the first
    // failure restarts the agent and only the second asks the human to sign in again (spec §8.3).
    if (who.credential?.kind === "chatgpt") {
      const message = `Codex credential ${who.credential.name} needs you to sign in again.`;
      const account = who.credential.account;
      if (account?.marked) return { message, rejected: true, lostSignIn: account.key };
      const reason = refreshFailureOf(e.message);
      const retry = { message, rejected: true, retryOnce: true };
      if (reason === "mismatch") return { ...retry, unmatched: "chatgpt.account_mismatch" };
      if (reason)
        return account ? { ...retry, refreshFailed: { account: account.key, reason } } : retry;
      return { ...retry, unmatched: "chatgpt.auth_unmatched" };
    }
    return { message: CODEX_KEY_REJECTED, rejected: true };
  }
  return undefined;
};

/** The credential half of the Codex adapter (runners spec §10): an API key as env, a ChatGPT sign-in as its link. */
export function codexCredentialHooks(o: {
  fetch?: typeof fetch;
}): Pick<HarnessAdapter, "deliverCredential" | "verifyCredential" | "classifyCredentialError"> {
  return {
    deliverCredential: (c) => {
      if (c.kind === "chatgpt" && c.accountKey !== undefined) return deliverCodexAccount();
      if (c.kind !== "api_key" || c.value === undefined)
        throw new Error(`Codex has no ${c.kind} credentials.`);
      return deliverCodexKey(c.value);
    },
    verifyCredential: (kind, value) =>
      kind === "api_key"
        ? verifyCodexKey(value, o.fetch)
        : Promise.resolve({
            ok: false,
            kind: "rejected",
            message: `Codex has no ${kind} credentials.`,
          }),
    classifyCredentialError: classifyCodexCredentialError,
  };
}

/** The model half of the Codex adapter: a credential's list (runners spec §12.3), else Codex's own (`model/list`). */
export function codexModelHooks(o: {
  bin: string;
  source?: CodexModelSource;
  now?: () => number;
}): Pick<HarnessAdapter, "models" | "efforts"> {
  return codexModelLister(o);
}

/**
 * Spec §12.3: a resume that can never succeed is Codex's `-32600` "no rollout found" (the thread was never persisted,
 * or its rollout is gone). Anything else is ordinary (when unsure, don't wipe the session).
 */
export const isResumeUnrecoverable: HarnessAdapter["isResumeUnrecoverable"] = (e) =>
  e.code === "-32600" && isCodexResumeUnrecoverable(e);

const quiet: DriverLog = { debug() {}, info() {}, warn() {}, error() {} } as unknown as DriverLog;

/** Codex behind the adapter (spec §13): `codex app-server` over the agent's transport, an API key as env. */
export function createCodexAdapter(o: {
  bins: { host: string; docker: string };
  log?: DriverLog;
  fetch?: typeof fetch;
  /** Where a credential's model list comes from (runners spec §12.3); unset: Codex's own list only. */
  models?: CodexModelSource;
}): HarnessAdapter {
  return {
    id: "codex",
    label: CODEX.label,
    binary: {
      name: "codex",
      host: o.bins.host,
      docker: o.bins.docker,
      imageLabel: "io.brownie.codex.version",
    },
    harnessCapabilities: CODEX.capabilities,
    preStartCommands: CODEX_COMMANDS,
    credentialKinds: CODEX.credentialKinds,
    configFiles: CODEX.configFiles,
    ...codexModelHooks({ bin: o.bins.host, ...(o.models ? { source: o.models } : {}) }),
    ...codexCredentialHooks(o.fetch ? { fetch: o.fetch } : {}),
    driver: createCodexDriver({ log: o.log ?? quiet }),
    prepareWorkspace: (ctx) => prepareCodexWorkspace(ctx, { bins: [o.bins.host, o.bins.docker] }),
    // The same refusal the start makes (workspace.ts), shown in Configure (spec §13.4).
    configIssues: (e) => {
      // Only the start refusals: a left-out server is a warning from the config validators (spec §5.5).
      const r = toCodexMcp(
        e.mcpServers,
        { url: "" },
        { bwnPath: "", secretNames: secretNamesOf(e.env) },
      );
      return r.ok
        ? []
        : r.issues.map((i) => ({
            severity: "error" as const,
            file: "mcp.json" as const,
            message: i.message,
          }));
    },
    processDir: codexHomeOf,
    contextFile: codexContextFile,
    instructions: { notesBy: "inline", notes: codexInstructionNotes },
    // Codex's user-scope skills: the container's writable layer outlives a process (spec §13.2).
    dockerHomeScrub: [{ path: ".agents/skills" }],
    isResumeUnrecoverable,
  };
}
