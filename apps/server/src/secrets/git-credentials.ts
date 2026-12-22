import { type Db, schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { ConfigResolver, Effective } from "../agents/config-resolver.ts";
import { AgentStartError } from "../agents/errors.ts";
import { activeSpawnerOf } from "../agents/start.ts";
import type { Vault } from "../crypto/vault.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { secretValue } from "./secret-service.ts";

export type GitCredentialInput = { protocol: string; host: string; path?: string };
export type GitCredential = { username: string; password: string };

/** The username git hosts take with a token as the password. */
export const GIT_USERNAME = "x-access-token";

/**
 * The credential `bwn git-credential get` is handed (runners spec §10.4): the secret the agent's effective `git:` map
 * names for the host. Fails closed with `undefined`: a protocol other than https, a host the map doesn't list (the
 * token is never offered to another host) or a secret the vault can't give. `path` is not used to choose a secret.
 */
export async function gitCredential(
  input: GitCredentialInput,
  agent: { effective: Pick<Effective, "capabilities"> },
  d: { secretValue(key: string): Promise<string | undefined> },
): Promise<GitCredential | undefined> {
  if (input.protocol !== "https") return undefined;
  const entry = agent.effective.capabilities.git.find((e) => e.key === input.host.toLowerCase());
  if (!entry) return undefined;
  let password: string | undefined;
  try {
    password = await d.secretValue(entry.value);
  } catch {
    return undefined;
  }
  return password ? { username: GIT_USERNAME, password } : undefined;
}

/**
 * `POST /api/git-credential`'s provider: the token's agent, resolved against its current effective config at every
 * request (a `git:` entry removed after start gives nothing), like the secrets fetch. One log line per request with
 * the agent's ref, the host and the outcome; never the secret key or a value.
 */
export function createGitCredentialFetch(d: {
  db: Db;
  vault: Vault;
  resolver: ConfigResolver;
  log: FastifyBaseLogger;
}): (agentId: string, input: GitCredentialInput) => Promise<GitCredential | undefined> {
  return async (agentId, input) => {
    const [agent] = await agentRecords(d.db, SYSTEM, eq(schema.agents.id, agentId));
    if (!agent || agent.archivedAt || agent.terminatedAt) return undefined;
    let cred: GitCredential | undefined;
    try {
      const spawner = agent.kind === "ephemeral" ? await activeSpawnerOf(d.db, agent) : undefined;
      const effective = await d.resolver.effective(agent, spawner);
      cred = await gitCredential(
        input,
        { effective },
        {
          secretValue: (key) => secretValue(d.db, d.vault, key),
        },
      );
    } catch (err) {
      if (!(err instanceof AgentStartError)) throw err;
    }
    d.log.info(
      { agent: agent.ref, host: input.host.slice(0, 100), outcome: cred ? "ok" : "refused" },
      "git credential",
    );
    return cred;
  };
}
