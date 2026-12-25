import type { RefObject } from "react";
import { type CodeFieldCopy, SignInPanel } from "@/features/settings/sign-in/sign-in-panel";
import type { AgySignIn } from "./use-agy-sign-in";

/** Antigravity's Google sign-in copy (CPO, spec §16 S2, S4). */
export const GOOGLE_SIGN_IN_MSG = {
  method: "Sign in with Google",
  /** The idle line above Start sign-in (CPO): the credential isn't per agent. */
  idleHelp: "Sign in with the Google account whose Antigravity plan your agents should use.",
  apiKeyHint: "From Google AI Studio",
  /** "Signed in as <email>": the success line, shown once. */
  signedInAs: (email: string) => `Signed in as ${email}`,
  /** Settings' one success line for a Google sign-in added (CPO, PR 7 round 1): the name, then the email, once. */
  added: (name: string, email: string) => `Added ${name} · signed in as ${email}`,
} as const;

/**
 * The consent note (spec §8): the muted hint under "Sign in with Google" in Add credential, and the sign-in row's
 * second line in onboarding; never repeated in Sign in again. Its text hangs on M3 (who may use a Google sign-in),
 * still open with Or: this is the one place to switch. Now: the own-only text. If a Google sign-in stays shared, it
 * becomes "Sign in with your own Google account. Google's terms don't allow sharing one person's plan with other
 * people's agents."
 */
export const GOOGLE_CONSENT_NOTE =
  "Only your agents can use this account. Google's terms don't allow sharing one person's plan.";

/** The free-plan hint (CPO, PR 7 round 1): it sits next to the consent note, never on the harness card. */
export const GOOGLE_FREE_PLAN = "The free plan works.";

/**
 * The Google method's hint in Add credential (CPO, PR 7 round 1): the consent note, then the free plan. No "(runs
 * Antigravity)": ChatGPT's Settings hint has no "(runs Codex)" either.
 */
export const GOOGLE_METHOD_HINT = `${GOOGLE_CONSENT_NOTE} ${GOOGLE_FREE_PLAN}`;

/**
 * Onboarding's Google row, which has no harness card above it. Composed as its siblings ("Use your ChatGPT account
 * (runs Codex)"): a lead-in with the parenthesis, then the short consent note and the free plan (CPO, PR 7 round 2).
 * The terms reason stays in the Settings method hint, where there is room.
 */
export const GOOGLE_ROW_NOTE = `Use your Google account (runs Antigravity). Only your agents can use it. ${GOOGLE_FREE_PLAN}`;

/** agy's prompt takes the code or the whole callback URL (spec §16 S2). */
const GOOGLE_CODE: CodeFieldCopy = {
  label: "Code or address",
  help: "After you sign in, copy the code, or the whole address if the page doesn't load.",
};

/**
 * The Google sign-in panel: Claude's `SignInPanel` ("Open sign-in page" with Copy link, then the Code or address
 * field); the primary is the host's. It draws no logo, so never Google's "G": a harness row shows Antigravity's mark.
 */
export function GoogleSignInPanel({
  s,
  frame,
  codeRef,
}: {
  s: AgySignIn;
  frame: "inline" | "sheet";
  codeRef: RefObject<HTMLInputElement | null>;
}) {
  return (
    <SignInPanel
      s={s}
      frame={frame}
      codeRef={codeRef}
      codeField={GOOGLE_CODE}
      idleHelp={GOOGLE_SIGN_IN_MSG.idleHelp}
    />
  );
}
