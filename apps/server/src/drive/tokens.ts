import type { DriveIssuer } from "./issuer.ts";

const ADMIN_TTL_SECONDS = 10 * 60;
// A cached admin token is replaced this long before it expires, so a request never carries one about to lapse.
const ADMIN_RENEW_BEFORE_MS = 60_000;
const WORKLOAD_TTL_SECONDS = 60 * 60;

/** The drive subject of a principal's workload: every ACL entry for it names this. */
export function subjectOf(principalId: string, generation: number): string {
  return `${principalId}.g${generation}`;
}

export class DriveTokens {
  /** By the principal and the set of folders each token is for. */
  readonly #admin = new Map<string, { token: string; renewAt: number }>();

  constructor(private readonly issuer: DriveIssuer) {}

  /**
   * The server's own token (ACLs, anchors, links, copies, the file browser), cached. With `act`, the same rights for
   * that principal's action. With `paths`, for those folders only.
   */
  async admin({ act, paths }: { act?: string; paths?: readonly string[] } = {}): Promise<string> {
    const now = Date.now();
    const folders = paths && [...paths].sort();
    const key = JSON.stringify([act ?? null, folders ?? null]);
    const cached = this.#admin.get(key);
    if (cached && now < cached.renewAt) return cached.token;
    const token = this.issuer.sign({
      sub: "brownie",
      scope: "fs:admin",
      ttlSeconds: ADMIN_TTL_SECONDS,
      act,
      paths: folders,
    });
    for (const [k, t] of this.#admin) if (now >= t.renewAt) this.#admin.delete(k);
    this.#admin.set(key, {
      token,
      renewAt: now + ADMIN_TTL_SECONDS * 1000 - ADMIN_RENEW_BEFORE_MS,
    });
    return token;
  }

  /**
   * A workload's token. mindmount rc.1 can't revoke a JWT, so the drive generation in the subject is the stand-in: a
   * move bumps it and rewrites the ACLs, and an older token then matches no entry. Revocation is a mindmount ask; when
   * it ships, the generation goes.
   */
  workload(principalId: string, generation: number): string {
    return this.issuer.sign({
      sub: subjectOf(principalId, generation),
      scope: "fs:read fs:write",
      ttlSeconds: WORKLOAD_TTL_SECONDS,
    });
  }
}
