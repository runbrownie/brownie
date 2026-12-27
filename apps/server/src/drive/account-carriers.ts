import { type Db, schema } from "@brownie/db";
import type { SignInKind } from "@brownie/shared";
import { and, eq, isNotNull } from "drizzle-orm";
import { type ConfigReadModel, usesCredential } from "../agents/config-read-model.ts";
import { SYSTEM } from "../principals/viewer.ts";

/**
 * A sign-in's account (ChatGPT by default) and the live agents whose effective credential is its sign-in (`acl-sync.ts`,
 * the refresh).
 */
export type AccountCarrier = {
  accountKey: string;
  /** The credential as Settings shows it. */
  credential: string;
  agents: { id: string; ref: string; handle: string }[];
};

/**
 * Who is on each ChatGPT account (runners spec §7.3, §10.3): for every ChatGPT credential, the live agents whose
 * effective credential it is, the way a restart finds them (`agentsUsing` with `ownCredential`): an agent whose
 * agent.yaml names it, and a spawned agent through its spawner unless its own file names another. Archived agents
 * are on no account, and aren't read. `kind: "google"`: the same for every Google sign-in (T-23 spec §16 M6: its lost-sign-in count).
 */
export function accountCarriers(d: {
  db: Db;
  readModel: Pick<ConfigReadModel, "agents" | "agentsUsing">;
  kind?: SignInKind;
}): () => Promise<AccountCarrier[]> {
  const kind = d.kind ?? "chatgpt";
  return async () => {
    const { credentials } = schema;
    const rows = await d.db
      .select({ name: credentials.name, accountKey: credentials.accountKey })
      .from(credentials)
      .where(and(eq(credentials.kind, kind), isNotNull(credentials.accountKey)));
    if (!rows.length) return [];
    const snapshot = await d.readModel.agents(SYSTEM, { live: true });
    const refOf = new Map(snapshot.map((a) => [a.id, a.ref]));
    const out: AccountCarrier[] = [];
    for (const row of rows) {
      const users = await d.readModel.agentsUsing(usesCredential(row.name), {
        ownCredential: true,
        agents: snapshot,
      });
      out.push({
        accountKey: row.accountKey as string,
        credential: row.name,
        agents: users.flatMap((u) => {
          const ref = refOf.get(u.id);
          return !u.archived && ref ? [{ id: u.id, ref, handle: u.handle }] : [];
        }),
      });
    }
    return out;
  };
}
