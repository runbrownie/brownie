import type { ConfigDoc, HarnessId } from "@brownie/shared";
import { harnessIdSchema } from "@brownie/shared";
import type { EffortLookup } from "../agents/config-validate.ts";
import type { HarnessRegistry } from "./types.ts";

/**
 * What `validateConfigWrite` needs to judge an effort (spec §13.6): loads the models of the doc's harness (asks Codex
 * once per binary version) so the lookup the validator calls is synchronous. A doc with no effort loads nothing.
 */
export async function effortLookupFor(
  registry: Pick<HarnessRegistry, "get"> | undefined,
  doc: ConfigDoc,
): Promise<EffortLookup | undefined> {
  const harness = harnessIdSchema.safeParse(doc.yaml.harness);
  if (!registry || !harness.success || doc.yaml.effort === undefined) return undefined;
  const adapter = registry.get(harness.data);
  const credential = typeof doc.yaml.credential === "string" ? doc.yaml.credential : undefined;
  await adapter.models(credential).catch(() => []);
  return (h: HarnessId, model) => registry.get(h).efforts(model);
}
