import { type Db, schema } from "@brownie/db";
import {
  type Actor,
  type Capabilities,
  type ConfigDoc,
  HARNESS_POLICIES,
  harnessIdSchema,
  stripUnsafeText,
} from "@brownie/shared";
import { eq, inArray } from "drizzle-orm";
import { hiddenOwnerLabels } from "../principals/hidden-agents.ts";
import { viewerOfActor } from "../principals/viewer.ts";

/** The Config section a sensitive row's Review opens (`?<section>=`), stored as the row's `detail`. */
export type ReviewSection =
  | "browser"
  | "docker"
  | "runner"
  | "secrets"
  | "credential"
  | "permissions";

/**
 * One side of a config write: its effective doc, what its layers resolved to, and the `sandboxed` capability of the
 * runner its doc names (undefined: none named, or not a live runner).
 */
export type ConfigSide = { doc: ConfigDoc; capabilities?: Capabilities; sandboxed?: boolean };

/** One sensitive change of a config write (spec §6.2), by name only: a secret's key, a credential's name. */
export type SensitiveChange =
  | {
      verb:
        | "browser_on"
        | "browser_off"
        | "docker_on"
        | "docker_off"
        | "unsandboxed"
        | "permissions_loosened";
    }
  | { verb: "secret_granted" | "secret_revoked"; secret: string }
  | { verb: "credential_assigned"; credential: string };

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};

/** The secret keys a side grants (the winning env entries that name a secret), from its capabilities or its doc. */
function secretKeys(s: ConfigSide): Set<string> {
  if (s.capabilities)
    return new Set(
      s.capabilities.env.flatMap((e) => (e.value.kind === "secret" ? [e.value.key] : [])),
    );
  return new Set(Object.values(rec(s.doc.yaml.secrets)).filter((k) => typeof k === "string"));
}

const browserOn = (d: ConfigDoc) => rec(d.yaml.browser).enabled === true;
const dockerOn = (d: ConfigDoc) => rec(d.yaml.docker).enabled === true;
const permissionMode = (d: ConfigDoc) => d.yaml.permission_mode ?? "auto";

/**
 * Whether permissions loosened, by the harness's own policy (the one an agent's own write is judged by): a removed
 * restriction (Claude's deny, ask and auto mode rules; Codex's forbidden commands) or Codex's web search turned on.
 * The permission mode is judged by direction only: a move to bypass loosens, any other move doesn't.
 */
function loosened(a: ConfigDoc, b: ConfigDoc): boolean {
  const h = harnessIdSchema.safeParse(b.yaml.harness);
  const policy = HARNESS_POLICIES[h.success ? h.data : "claude"];
  const issues = policy
    .loosens(policy.read(a), policy.read(b))
    .filter((p) => !(p.file === "profile.yaml" && p.path === "permission_mode"));
  return issues.length > 0 || (permissionMode(a) !== "bypass" && permissionMode(b) === "bypass");
}

/**
 * The sensitive changes from `before` to `after` (spec §6.2), in a fixed order: Browser, Docker inside, runner, secrets granted then
 * revoked (by key), credential, permissions. Looser permissions is one change however many rules went (`loosened`).
 */
export function sensitiveChanges(before: ConfigSide, after: ConfigSide): SensitiveChange[] {
  const out: SensitiveChange[] = [];
  const a = before.doc;
  const b = after.doc;
  if (!browserOn(a) && browserOn(b)) out.push({ verb: "browser_on" });
  if (browserOn(a) && !browserOn(b)) out.push({ verb: "browser_off" });
  if (!dockerOn(a) && dockerOn(b)) out.push({ verb: "docker_on" });
  if (dockerOn(a) && !dockerOn(b)) out.push({ verb: "docker_off" });
  if (before.sandboxed !== false && after.sandboxed === false) out.push({ verb: "unsandboxed" });
  const had = secretKeys(before);
  const has = secretKeys(after);
  for (const k of [...has].sort()) if (!had.has(k)) out.push({ verb: "secret_granted", secret: k });
  for (const k of [...had].sort()) if (!has.has(k)) out.push({ verb: "secret_revoked", secret: k });
  const cred = b.yaml.credential;
  if (typeof cred === "string" && cred !== a.yaml.credential)
    out.push({ verb: "credential_assigned", credential: cred });
  if (loosened(a, b)) out.push({ verb: "permissions_loosened" });
  return out;
}

/** The only secret changes: what a kit write can do to its carriers that is sensitive. */
export const secretChanges = (before: ConfigSide, after: ConfigSide): SensitiveChange[] =>
  sensitiveChanges(before, after).filter(
    (c) => c.verb === "secret_granted" || c.verb === "secret_revoked",
  );

/**
 * Where each change's Review opens: only a change that loosens or grants has one. Browser turned off and a secret
 * revoked only narrow what an agent may do, so there is nothing to review.
 */
const SECTION: Record<SensitiveChange["verb"], ReviewSection | null> = {
  browser_on: "browser",
  browser_off: null,
  docker_on: "docker",
  docker_off: null,
  unsandboxed: "runner",
  secret_granted: "secrets",
  secret_revoked: null,
  credential_assigned: "credential",
  permissions_loosened: "permissions",
};

/**
 * A sensitive change as a row's sentence, Review section (null for one with nothing to review) and the name it quotes
 * (`object`: a secret's display name or a credential's name, else null). `to` is whom it reached as the sentence names
 * it (`@handle`, or "kit ops (12 agents)"); a secret is named by its display name (`names`, by key; the key itself
 * when it has no row). Names only, never a value.
 */
export function sensitiveEffect(
  c: SensitiveChange,
  to: string,
  names: ReadonlyMap<string, string>,
): {
  verb: SensitiveChange["verb"];
  effect: string;
  detail: ReviewSection | null;
  object: string | null;
} {
  const detail = SECTION[c.verb];
  const plain = (effect: string) => ({ verb: c.verb, effect, detail, object: null });
  switch (c.verb) {
    case "browser_on":
      return plain(`Turned on Browser for ${to}`);
    case "browser_off":
      return plain(`Turned off Browser for ${to}`);
    case "docker_on":
      return plain(`Turned on Docker inside for ${to}`);
    case "docker_off":
      return plain(`Turned off Docker inside for ${to}`);
    case "unsandboxed":
      return plain(`Unsandboxed ${to}`);
    case "secret_granted": {
      const object = names.get(c.secret) ?? c.secret;
      return { verb: c.verb, effect: `Granted ${object} to ${to}`, detail, object };
    }
    case "secret_revoked": {
      const object = names.get(c.secret) ?? c.secret;
      return { verb: c.verb, effect: `Revoked ${object} from ${to}`, detail, object };
    }
    case "credential_assigned":
      return {
        verb: c.verb,
        effect: `Gave ${to} the ${c.credential} credential`,
        detail,
        object: c.credential,
      };
    case "permissions_loosened":
      return plain(`Loosened permissions for ${to}`);
  }
}

/** The secret keys these changes name. */
export const secretsNamed = (changes: SensitiveChange[]): string[] => [
  ...new Set(changes.flatMap((c) => ("secret" in c ? [c.secret] : []))),
];

/** Secrets' display names by key, read from the vault's rows (never a value column), without a control or bidi
 *  character (a name stored before the rule that refuses them). */
export const dbSecretNames =
  (db: Db) =>
  async (keys: string[]): Promise<Map<string, string>> => {
    if (!keys.length) return new Map();
    const rows = await db
      .select({ key: schema.secrets.key, displayName: schema.secrets.displayName })
      .from(schema.secrets)
      .where(inArray(schema.secrets.key, keys));
    return new Map(rows.map((r) => [r.key, stripUnsafeText(r.displayName)]));
  };

/**
 * Of `ids`, the agents the actor's owner can't see (another human's Chief of Staff, vis §8): what a kit row neither
 * counts nor names. A Chief of Staff's rows go to the owner the database names, so that owner's viewer decides, whether
 * or not the owner is enabled; any other actor is its own viewer.
 */
export const dbHiddenCarriers =
  (db: Db) =>
  async (actor: Actor, ids: string[]): Promise<ReadonlySet<string>> => {
    if (!ids.length) return new Set();
    const [owner] =
      actor.kind === "agent"
        ? await db
            .select({ id: schema.agents.reportsTo, chiefOfStaff: schema.agents.chiefOfStaff })
            .from(schema.agents)
            .where(eq(schema.agents.id, actor.id))
        : [];
    const viewer =
      owner?.chiefOfStaff && owner.id
        ? { kind: "human" as const, userId: owner.id }
        : await viewerOfActor(db, actor);
    return new Set((await hiddenOwnerLabels(db, viewer, ids)).keys());
  };
