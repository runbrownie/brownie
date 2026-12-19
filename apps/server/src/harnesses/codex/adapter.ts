import {
  CODEX_COMMANDS,
  createCodexDriver,
  type DriverLog,
  isCodexResumeUnrecoverable,
} from "@brownie/harness";
import { CODEX } from "@brownie/shared";
import { codexHomeOf } from "../../drive/layout.ts";
import { CODEX_LOGOUT_NOTE } from "../../workspace/instructions.ts";
import type { HarnessAdapter } from "../types.ts";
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

/** Codex's words for a refresh token another process already used (OpenAI's `refresh_token_reused`). */
const REFRESH_TOKEN_REUSED = /refresh_token_reused|refresh token was already used/i;

/**
 * Spec §8.3, API key: a spend limit or an `auth` error (a 401 after retries) with `fix: "credentials"` errors the agent.
 * A rate limit isn't here: the mapper turns it into `rate_limited`, which pauses the credential. The message is the
 * adapter's own copy, never Codex's text (which could echo a key).
 *
 * Runners spec §10.3, a ChatGPT sign-in: the 401 is a lost sign-in (`lostSignIn`, no retry) when Codex says its refresh
 * token was reused, when the account file is empty or won't parse, or when the server's refresh already marked it lost.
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
      if (
        account &&
        (account.marked ||
          account.fileUnusable ||
          REFRESH_TOKEN_REUSED.test(`${e.message}\n${e.detail ?? ""}`))
      )
        return { message, rejected: true, lostSignIn: account.key };
      return { message, rejected: true, retryOnce: true };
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
    prepareWorkspace: prepareCodexWorkspace,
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
    dockerHomeScrub: [".agents/skills"],
    isResumeUnrecoverable,
  };
}
