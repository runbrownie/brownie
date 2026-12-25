import { z } from "zod";
import { nameSchema } from "./names.ts";
import { credentialSummarySchema } from "./settings.ts";

// Spec §8, F§7: Antigravity's Google sign-in (`agy login --no-browser` in a PTY). The view never holds the pasted code,
// the token or anything read from agy's token file; the email is shown once, in `done`.

export const AGY_SIGN_IN_FAILURES = [
  "expired",
  "code_rejected",
  "incomplete",
  "duplicate",
  "account_mismatch",
  "start_failed",
] as const;
export type AgySignInFailure = (typeof AGY_SIGN_IN_FAILURES)[number];

/** The failure copy (CPO, verbatim). */
export const AGY_SIGN_IN_COPY = {
  expired: "The sign-in expired. Start it again.",
  code_rejected: "Paste the code or the address.",
  incomplete: "Sign-in didn't complete. Try again.",
  duplicate: "This Google account is already added as {name}.",
  account_mismatch:
    "That was a different Google account. Sign in with the same one to replace this credential.",
  start_failed: "Couldn't start sign-in. Try again.",
} as const satisfies Partial<Record<AgySignInFailure, string>>;

export const agySignInStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("idle") }),
  z.strictObject({ state: z.literal("starting") }),
  z.strictObject({
    state: z.literal("waiting_code"),
    url: z.string().url(),
    expiresAt: z.string(),
  }),
  z.strictObject({ state: z.literal("checking") }),
  z.strictObject({
    state: z.literal("done"),
    credential: credentialSummarySchema,
    email: z.string(),
    outcome: z.enum(["added", "updated"]),
  }),
  z.strictObject({
    state: z.literal("failed"),
    reason: z.enum(AGY_SIGN_IN_FAILURES),
    /** `duplicate`: the name of the credential that already holds this Google account. */
    name: z.string().optional(),
  }),
]);
export type AgySignInView = z.infer<typeof agySignInStateSchema>;

/** The longest code (or callback URL) a person may paste. */
export const AGY_SIGN_IN_MAX_CODE = 2048;

/** `GET /api/agy-sign-in`: whether Antigravity is installed here, and the caller's attempt. */
export const agySignInStatusSchema = z.object({
  available: z.boolean(),
  attempt: agySignInStateSchema,
});
export const agyAttemptResponseSchema = z.object({ attempt: agySignInStateSchema });
/** Start: `replace` names the Google credential to sign in again. */
export const startAgySignInBodySchema = z.strictObject({ replace: nameSchema.optional() });
/** The pasted code or callback URL, written to agy as given. */
export const agySignInCodeBodySchema = z.strictObject({
  code: z.string().max(AGY_SIGN_IN_MAX_CODE, AGY_SIGN_IN_COPY.code_rejected),
});
