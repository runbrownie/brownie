import {
  agyRuleProblem,
  antigravityJsonSchema,
  type ProfileFile,
  schemaIssueMessage,
} from "@brownie/shared";
import { redactOutput } from "../redact.ts";
import { parseJson } from "./parse.ts";

/**
 * `antigravity.json` (spec §7): JSON, then the strict Antigravity schema, then each deny rule as `action(target)`.
 * Returns the parsed object, or undefined when the file has an issue.
 */
export function parseAntigravityJson(
  text: string,
  err: (file: ProfileFile, message: string, path?: string) => void,
): Record<string, unknown> | undefined {
  const j = parseJson(text);
  if (j.error) {
    err("antigravity.json", j.error.message);
    return undefined;
  }
  const r = antigravityJsonSchema.safeParse(j.value);
  if (!r.success) {
    for (const issue of r.error.issues) {
      const p = issue.path.map(String).join(".");
      err(
        "antigravity.json",
        redactOutput(schemaIssueMessage(p, issue.message)),
        p ? redactOutput(p) : undefined,
      );
    }
    return undefined;
  }
  let ok = true;
  for (const [n, rule] of (r.data.deny ?? []).entries()) {
    const problem = agyRuleProblem(rule);
    if (problem) {
      ok = false;
      err("antigravity.json", problem, `deny.${n}`);
    }
  }
  return ok ? (j.value as Record<string, unknown>) : undefined;
}
