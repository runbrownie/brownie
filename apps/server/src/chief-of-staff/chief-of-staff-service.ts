import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type AgentSummary,
  CHIEF_OF_STAFF_DEFAULT_NAME,
  type CreateChiefOfStaffBody,
  type HarnessId,
  type Onboarding,
  type RunnerView,
  refOf,
} from "@brownie/shared";
import { and, eq, isNull, ne } from "drizzle-orm";
import { type AgentService, chiefExists } from "../agents/agent-service.ts";
import { ApiError, FieldError } from "../errors.ts";
import { defaultHarness } from "../harnesses/default-harness.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import { principalsByHandles } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { type RunnerRegistry, resolveRunnerAtCreate } from "../runners/registry.ts";
import { runnerView } from "../runners/view.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { otherAgents } from "./other-agents.ts";
import { welcomeText } from "./welcome.ts";

/** The fixed namespace every Chief of Staff id is derived under (uuidv5). Never change it: faces would move. */
export const CHIEF_OF_STAFF_NAMESPACE = "6f1d1c9a-3c0e-5b8e-9a43-2f7c1d5e0b71";

/**
 * A uuidv5 (RFC 9562) of the owner's user id under `CHIEF_OF_STAFF_NAMESPACE`: its face (the ref) is known before
 * creation and the same across restarts, so there is no reservation store.
 */
export function chiefOfStaffId(userId: string): string {
  const ns = Buffer.from(CHIEF_OF_STAFF_NAMESPACE.replaceAll("-", ""), "hex");
  const h = createHash("sha1").update(ns).update(userId).digest();
  const b = h.subarray(0, 16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x50;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const x = b.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const HANDLE_MAX = 40;
const FALLBACK_SLUG = "chief-of-staff";

/** The display name as a handle part: lowercase ASCII letters and digits joined by single dashes; "" when none. */
const slugOf = (displayName: string): string =>
  displayName
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * `<owner>-<slug(displayName)>`, `<owner>-chief-of-staff` when the slug is empty, and `-2`, `-3`… while `taken`. The
 * base is cut so the whole handle still fits the limit with its suffix.
 */
export async function chiefHandle(
  ownerHandle: string,
  displayName: string,
  taken: (handle: string) => Promise<boolean>,
): Promise<string> {
  const slug = slugOf(displayName) || FALLBACK_SLUG;
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const base = `${ownerHandle}-${slug}`.slice(0, HANDLE_MAX - suffix.length).replace(/-+$/, "");
    const handle = `${base}${suffix}`;
    if (!(await taken(handle))) return handle;
  }
}

const CREDENTIAL_REJECTED = "That AI account was rejected. Choose another account.";

export type ChiefOfStaffDeps = {
  agents: Pick<AgentService, "create">;
  db: Db;
  lock: KeyedMutex;
  harnesses: Pick<HarnessRegistry, "installed" | "get">;
  /** The live runners: the Chief of Staff's runner, its status (asked again) and its `sandboxed` capability. */
  runners: Pick<RunnerRegistry, "get" | "recheck" | "status">;
  /** The team's default runner (`settings.defaultRunner`), read live: where the Chief of Staff starts. */
  teamDefaultRunner(): string | undefined;
};

export class ChiefOfStaffService {
  constructor(private readonly d: ChiefOfStaffDeps) {}

  /**
   * Creates the signed-in human's Chief of Staff. One per human: the create is serialized per owner, and the derived id
   * and the partial unique index refuse a second whoever races. `owner` is the signed-in human.
   */
  async create(
    owner: { id: string; ref: string; handle: string },
    body: CreateChiefOfStaffBody,
  ): Promise<AgentSummary> {
    const id = chiefOfStaffId(owner.id);
    return this.d.lock.run(`chief-of-staff:${owner.id}`, async () => {
      const [held] = await this.d.db
        .select({ id: schema.agents.id })
        .from(schema.agents)
        .where(eq(schema.agents.id, id));
      if (held) throw chiefExists();
      // A rejected credential can't run anyone: refuse it before anything is written (spec §7.5).
      const [cred] = await this.d.db
        .select({ rejectedAt: schema.credentials.rejectedAt })
        .from(schema.credentials)
        .where(eq(schema.credentials.name, body.credential));
      if (cred?.rejectedAt) throw new ApiError(422, "credential_rejected", CREDENTIAL_REJECTED);
      // Runners spec §6.3: the team's default runner, which must be ready; one that isn't sandboxed needs the
      // acknowledgement.
      const runner = await this.runner();
      if (runner.status !== "ready")
        throw new ApiError(409, "docker_unavailable", runner.reason ?? "");
      if (!runner.capabilities.sandboxed && body.acknowledgedRisk === undefined)
        throw new FieldError("acknowledgedRisk", "Tick this to continue.");
      const handle = await this.handleFor(owner.handle, body.displayName);
      return this.d.agents.create(
        {
          handle,
          displayName: body.displayName,
          reportsTo: owner.handle,
          credential: body.credential,
          harness: body.harness ?? (await this.credentialHarness(body.credential)),
          runner: runner.name,
          kits: [],
          ...(body.model !== undefined ? { model: body.model } : {}),
          ...(body.effort !== undefined ? { effort: body.effort } : {}),
          ...(body.acknowledgedRisk !== undefined
            ? { acknowledgedRisk: body.acknowledgedRisk }
            : {}),
        },
        { kind: "human", ref: owner.ref, handle: owner.handle },
        [],
        {
          userId: owner.id,
          id,
          welcome: welcomeText({ otherAgents: await otherAgents(this.d.db) }),
        },
      );
    });
  }

  /**
   * `GET /api/onboarding` (spec §7.5) for the signed-in `owner`: the face kept (the ref of the derived id, before the
   * agent exists), the handle `name` resolves to as create would resolve it, and what `credential` can run with. Only
   * the credential's harness is read, never its value.
   */
  async preview(
    owner: { id: string; handle: string },
    q: { credential: string; name?: string | undefined },
  ): Promise<Onboarding> {
    const [cred] = await this.d.db
      .select({ harness: schema.credentials.harness })
      .from(schema.credentials)
      .where(eq(schema.credentials.name, q.credential));
    if (!cred) throw new ApiError(404, "credential_not_found", "No such credential.");
    const name = q.name?.trim() || CHIEF_OF_STAFF_DEFAULT_NAME;
    const installed = this.d.harnesses.installed(cred.harness);
    const harnesses = installed ? [cred.harness] : [];
    const adapter = this.d.harnesses.get(cred.harness);
    // A harness that isn't installed offers nothing to pick. No model is chosen here: an unset one is the harness's own
    // default, so the Chief of Staff never lands on whichever model happens to be listed first.
    const models = installed ? await adapter.models(q.credential) : [];
    return {
      chief: { ref: refOf(chiefOfStaffId(owner.id)) },
      defaultName: CHIEF_OF_STAFF_DEFAULT_NAME,
      handle: await this.handleFor(owner.handle, name),
      options: {
        harnesses,
        models,
        efforts: installed ? [...adapter.efforts()] : [],
        // Never a refusal: only create refuses when the runner isn't ready.
        runner: await this.runner(),
      },
    };
  }

  /** `POST /api/onboarding/skip`: `pending` becomes `skipped` for `userId` alone; a `done` human stays done. */
  async skip(userId: string): Promise<void> {
    await this.d.db
      .update(schema.users)
      .set({ onboarding: "skipped" })
      .where(and(eq(schema.users.id, userId), ne(schema.users.onboarding, "done")));
  }

  private handleFor(ownerHandle: string, displayName: string): Promise<string> {
    return chiefHandle(ownerHandle, displayName, async (h) =>
      // As the system: a handle is taken whoever holds it (vis §8).
      (await principalsByHandles(this.d.db, [h], SYSTEM)).has(h),
    );
  }

  /**
   * The runner the Chief of Staff starts on (runners spec §6.3): the team's default runner, else This machine
   * (Docker); its status asked again (a Docker Engine started after boot is found).
   */
  private async runner(): Promise<RunnerView> {
    const teamDefault = this.d.teamDefaultRunner();
    const name = resolveRunnerAtCreate({ kits: [], ...(teamDefault ? { teamDefault } : {}) });
    await this.d.runners.recheck(name);
    return runnerView(this.d.runners, name);
  }

  /**
   * The harness when the body names none: the named credential's own. An unknown credential falls to `defaultHarness` (the first of
   * Claude Code, Codex, Antigravity that is installed with a usable credential), and create refuses the credential itself.
   */
  private async credentialHarness(credential: string): Promise<HarnessId> {
    const [cred] = await this.d.db
      .select({ harness: schema.credentials.harness })
      .from(schema.credentials)
      .where(eq(schema.credentials.name, credential));
    if (cred) return cred.harness;
    const usable = await this.d.db
      .select({ harness: schema.credentials.harness })
      .from(schema.credentials)
      .where(isNull(schema.credentials.rejectedAt));
    const withCredential = new Set(usable.map((r) => r.harness));
    return defaultHarness(this.d.harnesses, (h) => withCredential.has(h));
  }
}
