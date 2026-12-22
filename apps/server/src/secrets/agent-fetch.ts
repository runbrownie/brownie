import { type Db, schema } from "@brownie/db";
import { isStrictEnvDisplayName } from "@brownie/shared";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { ConfigResolver } from "../agents/config-resolver.ts";
import { AgentStartError } from "../agents/errors.ts";
import { activeSpawnerOf } from "../agents/start.ts";
import type { Vault } from "../crypto/vault.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { type GrantedSecret, openGrantedSecrets } from "./granted.ts";

export type SecretsFetch = { ok: true; secrets: GrantedSecret[] } | { ok: false; message: string };

/** The refusal for an agent that is archived, terminated or gone: the listener answers it with 401, not 409. */
export const SECRETS_UNAUTHORIZED = "Unauthorized";

/**
 * `POST /api/secrets` (secret blast radius spec): the agent's granted secrets, checked against its current effective
 * config at every fetch (a grant removed after start is not returned). A spawned agent resolves with its spawner only
 * for what the resolver inherits (credential): its secrets are its own kits' and its own config's, never the
 * spawner's. All or nothing: a missing or undecryptable secret refuses the whole fetch with the start sentence.
 * One log line per fetch with the agent's ref and the env names; never a value.
 */
export function createSecretsFetch(d: {
  db: Db;
  vault: Vault;
  resolver: ConfigResolver;
  log: FastifyBaseLogger;
}): (agentId: string) => Promise<SecretsFetch> {
  const logged = (agent: string | null, names: string[], outcome: "ok" | "refused") =>
    d.log.info(
      // A name that isn't plain enough to show (a pasted value, say) is never logged as is.
      { agent, names: names.map((n) => (isStrictEnvDisplayName(n) ? n : "?")), outcome },
      "secrets fetched",
    );
  return async (agentId) => {
    const [agent] = await agentRecords(d.db, SYSTEM, eq(schema.agents.id, agentId));
    if (!agent || agent.archivedAt || agent.terminatedAt) {
      logged(agent?.ref ?? null, [], "refused");
      return { ok: false, message: SECRETS_UNAUTHORIZED };
    }
    let names: string[] = [];
    try {
      const spawner = agent.kind === "ephemeral" ? await activeSpawnerOf(d.db, agent) : undefined;
      const env = (await d.resolver.effective(agent, spawner)).capabilities.env;
      names = env.filter((e) => e.value.kind === "secret").map((e) => e.key);
      const secrets = await openGrantedSecrets(d, env);
      logged(agent.ref, names, "ok");
      return { ok: true, secrets };
    } catch (err) {
      if (!(err instanceof AgentStartError)) throw err;
      logged(agent.ref, names, "refused");
      return { ok: false, message: err.message };
    }
  };
}
