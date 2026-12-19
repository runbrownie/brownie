import type { CredentialDelivery, ResolvedCredential } from "../types.ts";

/** Exactly one credential variable, whatever a secret is called: the other one is unset. */
export function deliverClaudeCredential(c: ResolvedCredential): CredentialDelivery {
  if (c.value === undefined) throw new Error(`Claude Code has no ${c.kind} credentials.`);
  const [credVar, otherVar] =
    c.kind === "api_key"
      ? ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]
      : ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
  return { env: { [credVar as string]: c.value }, unset: [otherVar as string] };
}
