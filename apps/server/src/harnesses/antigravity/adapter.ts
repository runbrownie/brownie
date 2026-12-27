import {
  AGY_COMMANDS,
  createAgyDriver,
  type DriverLog,
  silent,
  type TransportFactory,
} from "@brownie/harness";
import { ANTIGRAVITY, GOOGLE_SIGN_IN_LOST } from "@brownie/shared";
import { agyHomeOf } from "../../drive/layout.ts";
import type { HarnessAdapter, VerifyResult } from "../types.ts";
import { agySignInAgain, deliverAgyCredential, noAgyCredentialsMessage } from "./credential.ts";
import { agyConfigIssues } from "./mcp.ts";
import { type AgyModelSource, agyModelLister } from "./models.ts";
import { AGY_HOME_SCRUB } from "./repo-check.ts";
import type { AgyStatusResult } from "./sign-in/status.ts";
import { GEMINI_KEY_REJECTED, GEMINI_UNVERIFIED, verifyGeminiKey } from "./verify.ts";
import { prepareAgyWorkspace } from "./workspace.ts";

/** What an Antigravity agent's instructions add to "Your workspace" (spec §3, verbatim). */
export const agyInstructionNotes: readonly string[] = [
  "- Never run `agy logout` or `agy login`: they sign out every agent on the account.",
  "- Some actions are blocked by policy; if you need one, ask your manager.",
  "- No one can answer here. Use send_message to ask your manager, or decide yourself.",
];

/**
 * Spec §6: the driver's refusal codes in the CPO's words. A sign-in refusal is a lost Google sign-in (its account is
 * marked, no retry), and for a key it is the key's rejection. The message is the adapter's own copy, never agy's text.
 * Anything else is an ordinary error.
 */
export const classifyAgyCredentialError: NonNullable<HarnessAdapter["classifyCredentialError"]> = (
  e,
  who,
) => {
  const c = who.credential;
  if (e.code === "agy_out_of_quota")
    return c
      ? { message: `Antigravity credential ${c.name} is out of quota.`, rejected: false }
      : undefined;
  if (e.code === "agy_key_rejected") return { message: GEMINI_KEY_REJECTED, rejected: true };
  if (e.code === "agy_sign_in") {
    // An unknown credential may be a Google sign-in: never mark it rejected (the agent still errors).
    if (c === undefined)
      return { message: "Google refused this agent's credential.", rejected: false };
    if (c.kind !== "google") return { message: GEMINI_KEY_REJECTED, rejected: true };
    return {
      message: agySignInAgain(c.name),
      rejected: false,
      ...(c.account ? { lostSignIn: c.account.key } : {}),
    };
  }
  return undefined;
};

/**
 * Spec §6: a resume that can never succeed: the session is gone (`-32002`) or still unreadable after the driver's one
 * retry of `-32603` (`retryResume`). Anything else is ordinary (when unsure, don't wipe the session).
 */
export const isResumeUnrecoverable: HarnessAdapter["isResumeUnrecoverable"] = (e) =>
  e.code === "resume_missing" || e.code === "resume_unreadable";

/**
 * Spec §16 S3: Verify of a Google sign-in is `agy login --status` against its account's token file (`agyStatusCheck`):
 * exit 0 verified, any other exit lost (`GOOGLE_SIGN_IN_LOST`, with the etag of the file found lost: Verify marks it
 * through `SignInLost.raise`, only while the file is still that one). A check that never ran to an exit marks nothing,
 * and one whose file the drive refused changes nothing at all (`refused`).
 */
async function verifyGoogle(
  accountKey: string,
  check: ((accountKey: string) => Promise<AgyStatusResult>) | undefined,
): Promise<VerifyResult> {
  if (!check) return { ok: false, kind: "unreachable", message: GEMINI_UNVERIFIED };
  const { status: s, etag } = await check(accountKey);
  if (s === "ok") return { ok: true };
  if (s === "lost")
    return {
      ok: false,
      kind: "rejected",
      message: GOOGLE_SIGN_IN_LOST,
      ...(etag !== undefined ? { accountEtag: etag } : {}),
    };
  return {
    ok: false,
    kind: "unreachable",
    message: GEMINI_UNVERIFIED,
    ...(s === "refused" ? { refused: true } : {}),
  };
}

/** Antigravity behind the adapter (spec §2): `agy acp` over the agent's transport, a Gemini API key as env. */
export function createAgyAdapter(o: {
  bins: { host: string; docker: string };
  log?: DriverLog;
  fetch?: typeof fetch;
  /** Where a credential's model list comes from (spec §10); unset: no list, "Antigravity default". */
  models?: AgyModelSource;
  /** Where the model list's throwaway runs (a test's fake); unset: the host binary. */
  modelTransport?: TransportFactory;
  /** Verify of a Google sign-in, by account key (`agyStatusCheck`); unset: it can't be checked here. */
  statusCheck?: (accountKey: string) => Promise<AgyStatusResult>;
}): HarnessAdapter {
  const log = o.log ?? silent;
  return {
    id: "antigravity",
    label: ANTIGRAVITY.label,
    binary: {
      name: "agy",
      host: o.bins.host,
      docker: o.bins.docker,
      imageLabel: "io.brownie.agy.version",
    },
    harnessCapabilities: ANTIGRAVITY.capabilities,
    preStartCommands: AGY_COMMANDS,
    credentialKinds: ANTIGRAVITY.credentialKinds,
    configFiles: ANTIGRAVITY.configFiles,
    ...agyModelLister({
      bin: o.bins.host,
      ...(o.models ? { source: o.models } : {}),
      ...(o.modelTransport ? { transport: o.modelTransport } : {}),
    }),
    deliverCredential: deliverAgyCredential,
    // A Google sign-in's `value` is its account key (`CredentialService.reverify`); it has no pasted value.
    verifyCredential: (kind, value) =>
      kind === "api_key"
        ? verifyGeminiKey(value, o.fetch, log)
        : kind === "google"
          ? verifyGoogle(value, o.statusCheck)
          : Promise.resolve({
              ok: false,
              kind: "rejected",
              message: noAgyCredentialsMessage(kind),
            }),
    classifyCredentialError: classifyAgyCredentialError,
    driver: createAgyDriver({ log }),
    // The gemini dir is the process's own folder (`.agy-home`), the config folder the start hands over.
    prepareWorkspace: (ctx) =>
      prepareAgyWorkspace(ctx, { home: ctx.configFolder, bins: [o.bins.host, o.bins.docker] }),
    configIssues: (e) => agyConfigIssues({ mcpServers: e.mcpServers }),
    processDir: agyHomeOf,
    contextFile: (processDir) => `${processDir}/AGENTS.md`,
    // On Docker the cwd is the agent's home: its customizations are removed and told instead of refused (spec §3.1).
    dockerHomeScrub: AGY_HOME_SCRUB,
    instructions: { notesBy: "inline", notes: agyInstructionNotes },
    isResumeUnrecoverable,
  };
}
