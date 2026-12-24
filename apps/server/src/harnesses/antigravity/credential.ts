import type { CredentialDelivery, ResolvedCredential } from "../types.ts";

/** Every Google and Gemini variable agy reads: none from the yaml `env:` may override the credential (spec §8). */
const GOOGLE_ENV = [/^GOOGLE_/, /^GEMINI_/];

/**
 * Spec §8: a Gemini API key reaches agy as `GEMINI_API_KEY` in its env, and nowhere else (the generated `settings.json`
 * sets `modelProvider`, the driver calls `authenticate`). A Google sign-in is its token link (PR 5), so nothing goes in
 * env. Either way every `GOOGLE_*` and `GEMINI_*` name of the yaml env is hidden. Never logs or returns the key
 * anywhere but this env.
 */
const KIND_NOUN: Record<string, string> = {
  api_key: "Gemini API keys",
  google: "Google accounts",
  oauth_token: "Claude tokens",
  chatgpt: "ChatGPT accounts",
};

/** The refusal for a kind Antigravity doesn't take, with the kind in words (CPO copy), never the raw name. */
export const noAgyCredentialsMessage = (kind: string): string =>
  `Antigravity has no ${KIND_NOUN[kind] ?? "credentials of that kind"}.`;

export function deliverAgyCredential(c: ResolvedCredential): CredentialDelivery {
  if (c.kind === "google") return { env: {}, unset: GOOGLE_ENV };
  if (c.kind !== "api_key" || c.value === undefined)
    throw new Error(noAgyCredentialsMessage(c.kind));
  return { env: { GEMINI_API_KEY: c.value }, unset: GOOGLE_ENV };
}
