import { z } from "zod";
import { credentialSummarySchema } from "./settings.ts";

// Spec §8, F§7: Antigravity's Google sign-in (`agy login --no-browser` in a PTY). The view never holds the pasted code,
// the token or anything read from agy's token file; the email is shown once, in `done`.

export const AGY_SIGN_IN_FAILURES = [
  "expired",
  "code_rejected",
  "incomplete",
  "duplicate",
  "start_failed",
] as const;
export type AgySignInFailure = (typeof AGY_SIGN_IN_FAILURES)[number];

/** The failure copy (CPO, verbatim). `start_failed` keeps the shared "Couldn't start sign-in" text. */
export const AGY_SIGN_IN_COPY = {
  expired: "The sign-in expired. Start it again.",
  code_rejected: "Paste the code or the address.",
  incomplete: "Sign-in didn't complete. Try again.",
  duplicate: "This Google account is already added as {name}.",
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
