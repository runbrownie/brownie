import { type Db, schema } from "@brownie/db";
import { credentialUsableBy } from "@brownie/shared";
import { eq, inArray } from "drizzle-orm";
import { ApiError } from "../errors.ts";
import { principalById } from "../principals/principal-store.ts";
import type { Viewer } from "../principals/viewer.ts";

// T-23 spec §16 M3, own-only: everything that makes a Google sign-in its adder's own is here (and in the shared
// `credentialUsableBy`, `googleAddedByNote`), reached from a few one-line hooks, so the decision reverts in one place.

/** An agent naming another person's Google sign-in (CPO 6). It names the credential, never an account. */
export const GOOGLE_CREDENTIAL_NOT_YOURS = (name: string) =>
  `${name} is a Google sign-in another person added. Pick one of your own.`;

/**
 * MISSING COPY: no CPO line yet for Sign in again on a Google sign-in another person added (CPO 8 says only the adder
 * may). A placeholder until copy is settled.
 */
export const GOOGLE_SIGN_IN_AGAIN_NOT_YOURS = (name: string) =>
  `Only the person who added ${name} can sign in again.`;

/** The 403 for Sign in again by anyone but the person who added the Google sign-in (one with no adder: nobody). */
export function assertSignInAgainAllowed(
  cred: { name: string; kind: string; createdBy: string | null },
  userId: string,
): void {
  if (!credentialUsableBy(cred, userId))
    throw new ApiError(403, "credential_not_yours", GOOGLE_SIGN_IN_AGAIN_NOT_YOURS(cred.name));
}

/**
 * Spec §16 M3: a Google sign-in is its adder's own, so only agents that person owns may use it. The refusal for
 * `ownerId` (the user an agent belongs to; null: it couldn't be resolved) using `cred`; null when allowed. API keys are
 * shared. It fails closed: a sign-in with no recorded adder (its adder deleted, `created_by` set null) is nobody's, and
 * an agent with no resolvable owner can use no sign-in.
 */
export function googleOwnerIssue(
  cred: { name: string; kind: string; createdBy: string | null },
  ownerId: string | null,
): string | null {
  return credentialUsableBy(cred, ownerId) ? null : GOOGLE_CREDENTIAL_NOT_YOURS(cred.name);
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

/**
 * Whose picker a viewer's is (a picker lists what can be given to an agent): a human's own; an agent's, the user it
 * belongs to (null when that can't be resolved: no Google sign-in is offered). Undefined: the system, unfiltered.
 */
export async function pickerOwner(db: Db, viewer: Viewer): Promise<string | null | undefined> {
  if (viewer.kind === "system") return undefined;
  if (viewer.kind === "human") return viewer.userId;
  const [agent] = await db
    .select({ id: schema.agents.id, reportsTo: schema.agents.reportsTo })
    .from(schema.agents)
    .where(eq(schema.agents.id, viewer.agentId));
  return agent ? ((await owningUserId(db, agent)) ?? null) : null;
}

/** Each adder's display name by id (CPO 8, 9: a Google sign-in names the person who added it); a blank name is absent. */
export async function adderNames(
  db: Db,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (!wanted.length) return new Map();
  const rows = await db
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.users)
    .where(inArray(schema.users.id, wanted));
  return new Map(rows.filter((r) => r.name.trim() !== "").map((r) => [r.id, r.name.trim()]));
}
