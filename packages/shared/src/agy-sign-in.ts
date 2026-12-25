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
  code_rejected: "Google didn't accept that code. Start sign-in again.",
  incomplete: "Sign-in didn't complete. Try again.",
  duplicate: "This Google account is already added as {name}.",
  account_mismatch:
    "That was a different Google account. Sign in with the same one to replace this credential.",
  start_failed: "Couldn't start sign-in. Try again.",
} as const satisfies Partial<Record<AgySignInFailure, string>>;

/** A paste refused before it reaches agy (empty, or not one line): the attempt keeps waiting for the code. */
export const AGY_SIGN_IN_CODE_EMPTY = "Paste the code or the address.";

/**
 * The `duplicate` failure by whose the account is (CPO): `name`, the person's own credential that holds it; `addedBy`,
 * the person who added it, when it is someone else's; neither, someone else's whose adder can't be named.
 */
export const AGY_DUPLICATE_COPY = {
  own: AGY_SIGN_IN_COPY.duplicate,
  addedBy: "This Google account was already added by {person}.",
  unnamed: "This Google account is already added.",
} as const;

/** The `duplicate` failure's line for its view's fields (`AGY_DUPLICATE_COPY`). */
export function agyDuplicateCopy(v: { name?: string; addedBy?: string }): string {
  if (v.name !== undefined) return AGY_DUPLICATE_COPY.own.replace("{name}", v.name);
  if (v.addedBy !== undefined) return AGY_DUPLICATE_COPY.addedBy.replace("{person}", v.addedBy);
  return AGY_DUPLICATE_COPY.unnamed;
}

// T-23 spec §16 M3, own-only (CPO): a Google sign-in is the person's who added it. Only that person's agents can use
// it and only they can sign in again; everyone sees it in Settings › Credentials, pickers leave it out. Kept together
// here (and in the server's `credentials/google-owner.ts`) so the decision is one place to revert.

/** The consent line under a Google sign-in (CPO, verbatim). */
export const AGY_GOOGLE_CONSENT =
  "Only your agents can use this account. Google's terms don't allow sharing one person's plan.";

/** The muted line on a Google sign-in's row in Settings › Credentials (CPO 8). */
export const googleAddedByNote = (person: string) =>
  `Added by ${person} · only their agents can use it`;

/**
 * The failure line on another person's lost or rejected Google sign-in (CPO): it names who can fix it. With no known
 * adder it is the bare word, since "sign in again" would point at someone who can't.
 */
export const googleOthersLostLine = (word: "Expired" | "Rejected", person: string | null) =>
  person ? `${word} · only ${person} can sign in again` : word;

/**
 * Whether `userId` (null: unknown) may use `c` for their agents, so a picker offers it: anything but a Google sign-in,
 * or a Google sign-in they added. One with no recorded adder is nobody's.
 */
export function credentialUsableBy(
  c: { kind: string; createdBy: string | null },
  userId: string | null,
): boolean {
  return c.kind !== "google" || (c.createdBy !== null && userId !== null && c.createdBy === userId);
}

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
    /** `duplicate`: the name of the person's own credential that already holds this Google account. */
    name: z.string().optional(),
    /** `duplicate`: the person who added it, when it is someone else's (unset when they can't be named). */
    addedBy: z.string().optional(),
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
  code: z.string().max(AGY_SIGN_IN_MAX_CODE, AGY_SIGN_IN_CODE_EMPTY),
});
