import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const hash = (t: string) => createHash("sha256").update(t).digest();

/**
 * Per-process agent tokens (spec §5.2). Only `sha256(token)` is kept, in memory; the plaintext
 * is returned once by `mint` and never logged, evented or put in an error. Nothing is persisted:
 * a server restart ends every agent process, so no token outlives this map. Only the agent
 * listener reads it; the human REST API never consults it.
 */
export class AgentTokens {
  private readonly byHash = new Map<
    string,
    { agentId: string; generation: number; digest: Buffer }
  >();
  private gen = 0;
  private readonly revokeListeners = new Set<(agentId: string) => void>();

  mint(agentId: string): { token: string; generation: number } {
    const token = randomBytes(32).toString("base64url");
    const digest = hash(token);
    this.gen += 1;
    this.byHash.set(digest.toString("hex"), { agentId, generation: this.gen, digest });
    return { token, generation: this.gen };
  }

  verify(presented: string | undefined): { agentId: string; generation: number } | undefined {
    if (!presented) return undefined;
    const d = hash(presented);
    const e = this.byHash.get(d.toString("hex"));
    if (!e || !timingSafeEqual(e.digest, d)) return undefined;
    return { agentId: e.agentId, generation: e.generation };
  }

  revoke(agentId: string, generation: number): void {
    let found = false;
    for (const [k, v] of this.byHash) {
      if (v.agentId === agentId && v.generation === generation) {
        this.byHash.delete(k);
        found = true;
      }
    }
    if (found) this.revoked(agentId);
  }

  /**
   * Every token of the agent, whatever its launch (runners spec §6.6): a move revokes them, so a process of the old
   * workload that comes back can't call the server.
   */
  revokeAgent(agentId: string): void {
    let found = false;
    for (const [k, v] of this.byHash)
      if (v.agentId === agentId) {
        this.byHash.delete(k);
        found = true;
      }
    if (found) this.revoked(agentId);
  }

  revokeAll(): void {
    const agents = new Set([...this.byHash.values()].map((v) => v.agentId));
    this.byHash.clear();
    for (const agentId of agents) this.revoked(agentId);
  }

  /** Told the agent whose token was just revoked (its process ended): the browser relay closes its sockets. */
  onRevoke(fn: (agentId: string) => void): () => void {
    this.revokeListeners.add(fn);
    return () => {
      this.revokeListeners.delete(fn);
    };
  }

  private revoked(agentId: string): void {
    for (const fn of this.revokeListeners) {
      try {
        fn(agentId);
      } catch {
        // A listener's failure never undoes or blocks a revoke.
      }
    }
  }
}
