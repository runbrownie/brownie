import path from "node:path";
import type { HarnessDriver } from "@brownie/harness";
import { CLAUDE_BUILTINS, HARNESSES } from "@brownie/shared";
import { claudeConfigDirOf } from "../../drive/layout.ts";
import { FIELD_MSG } from "../../field-messages.ts";
import type { HarnessAdapter } from "../types.ts";
import { deliverClaudeCredential } from "./credentials.ts";
import { type ClaudeVerifyPlace, verifyCredential } from "./verify.ts";
import { prepareClaudeWorkspace } from "./workspace.ts";

/**
 * Spec §9.3: whether a `--resume` failure can ever succeed on retry. "No conversation found" is the S0 fixture
 * (verified). The two 400s (`diagnostics.previous_message_id`, `Could not process image`) are documented by the
 * Agent SDK and **unverified**: no fixture has seen them. Anything unclassified is ordinary (when unsure, don't wipe).
 */
export const isResumeUnrecoverable: HarnessAdapter["isResumeUnrecoverable"] = (e) => {
  const code = e.code !== undefined ? Number(e.code) : Number.NaN;
  const apiErrorStatus = Number.isInteger(code) ? code : undefined;
  const text = e.message;
  if (text.includes("No conversation found with session ID")) return true;
  const is400 = apiErrorStatus === 400 || (apiErrorStatus === undefined && /\b400\b/.test(text));
  return (
    is400 &&
    (text.includes("diagnostics.previous_message_id") || text.includes("Could not process image"))
  );
};

/**
 * #148: a turn Claude ended with `authentication_failed` (a 401/403 after its own retries) means the token or key was
 * revoked or expired: the agent goes Errored with the copy a failed Verify shows, and the credential is marked rejected.
 * No silent restart: a Claude credential is a static value nothing refreshes behind our back.
 */
export const classifyClaudeCredentialError: NonNullable<
  HarnessAdapter["classifyCredentialError"]
> = (e, who) => {
  if (e.fix !== "credentials" || e.code !== "authentication_failed") return undefined;
  return {
    message:
      who.credential?.kind === "api_key" ? FIELD_MSG.apiKeyRejected : FIELD_MSG.tokenRejected,
    rejected: true,
  };
};

/** `claude --model` aliases, then full model ids. */
const MODELS = [
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "claude-fable-5-2",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
] as const;

/**
 * Claude Code behind the adapter. `verifyDriver` runs the credential check: it has no logger, since process output can
 * echo the credential under test.
 */
/** CPO clarification 25 (exact copy): Claude Code doesn't load a repo's own instructions by itself. */
export const CLAUDE_REPO_NOTE = "- When you work in a repo, read its CLAUDE.md or AGENTS.md first.";

export function createClaudeAdapter(o: {
  bins: { host: string; docker: string };
  driver: HarnessDriver;
  verifyDriver: HarnessDriver;
  serverEnv?: NodeJS.ProcessEnv;
  verifyTimeoutMs?: number;
  /** Where an OAuth token's check runs on this machine (runners spec §12.3); unset: the host binary. */
  verifyWhere?: () => ClaudeVerifyPlace;
  fetch?: typeof fetch;
}): HarnessAdapter {
  const meta = HARNESSES.claude;
  return {
    id: "claude",
    label: meta.label,
    binary: {
      name: "claude",
      host: o.bins.host,
      docker: o.bins.docker,
      imageLabel: "io.brownie.claude.version",
    },
    harnessCapabilities: meta.capabilities,
    credentialKinds: meta.credentialKinds,
    configFiles: meta.configFiles,
    preStartCommands: CLAUDE_BUILTINS.map((b) => ({
      ...b,
      builtin: true,
      aliases: [...b.aliases],
    })),
    models: async () => MODELS.map((id) => ({ id })),
    efforts: () => meta.efforts,
    deliverCredential: deliverClaudeCredential,
    classifyCredentialError: classifyClaudeCredentialError,
    verifyCredential: (kind, value) =>
      verifyCredential(
        {
          driver: o.verifyDriver,
          bin: o.bins.host,
          ...(o.serverEnv ? { serverEnv: o.serverEnv } : {}),
          ...(o.verifyTimeoutMs !== undefined ? { timeoutMs: o.verifyTimeoutMs } : {}),
          ...(o.verifyWhere ? { where: o.verifyWhere } : {}),
          ...(o.fetch ? { fetch: o.fetch } : {}),
        },
        kind,
        value,
      ),
    driver: o.driver,
    prepareWorkspace: prepareClaudeWorkspace,
    processDir: claudeConfigDirOf,
    contextFile: (processDir) => path.join(processDir, "CLAUDE.md"),
    instructions: {
      notesBy: "import",
      workdirNote: "A CLAUDE.md you create there is not loaded.",
      // `--setting-sources user` leaves out a repo's own CLAUDE.md too (check 1; CPO clarification 25).
      notes: [CLAUDE_REPO_NOTE],
    },
    isResumeUnrecoverable,
  };
}
