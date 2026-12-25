import { type Db, schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { principalById } from "../principals/principal-store.ts";

/**
 * MISSING COPY (T-23 spec §16 M3): no CPO line exists yet for an agent naming another user's Google sign-in. A
 * placeholder until copy is settled; the refusal names the credential, never an account.
 */
export const GOOGLE_CREDENTIAL_NOT_YOURS = (name: string) =>
  `${name} is a Google sign-in another person added. Pick a credential of your own.`;

/**
 * Spec §16 M3: a Google sign-in is its adder's own, so only agents that person owns may use it. The refusal for
 * `ownerId` (the user an agent belongs to) using `cred`; null when allowed. API keys, and a sign-in with no recorded
 * adder, are shared.
 */
export function googleOwnerIssue(
  cred: { name: string; kind: string; createdBy: string | null },
  ownerId: string,
): string | null {
  return cred.kind === "google" && cred.createdBy !== null && cred.createdBy !== ownerId
    ? GOOGLE_CREDENTIAL_NOT_YOURS(cred.name)
    : null;
}

/** The user an agent belongs to: its `reportsTo` chain walked up to the human at its top (a spawned agent: its spawner's). */
export async function owningUserId(
  db: Db,
  agent: { id: string; reportsTo: string },
): Promise<string | undefined> {
  let next = agent.reportsTo;
  for (let hops = 0; hops < 32; hops++) {
    const p = await principalById(db, next);
    if (!p) return undefined;
    if (p.kind === "human") return p.id;
    const [up] = await db
      .select({ reportsTo: schema.agents.reportsTo })
      .from(schema.agents)
      .where(eq(schema.agents.id, p.id));
    if (!up) return undefined;
    next = up.reportsTo;
  }
  return undefined;
}
