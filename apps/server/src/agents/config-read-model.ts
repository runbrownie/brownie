import { type Db, schema } from "@brownie/db";
import type { AgentYaml } from "@brownie/shared";
import { and, eq, isNull, ne } from "drizzle-orm";
import { parse as parseYaml } from "yaml";
import { liveAgent } from "../messaging/neighborhood.ts";
import { SYSTEM, type Viewer, visibleAgents } from "../principals/viewer.ts";
import type { AgentConfigStore } from "./config-store.ts";

/** A non-terminated agent with its parsed agent.yaml; `yaml` is null when the file is missing or invalid. */
export type ConfigAgent = {
  id: string;
  ref: string;
  handle: string;
  kind: string;
  reportsTo: string;
  archived: boolean;
  yaml: AgentYaml | null;
};

/** One user of a value. A spawned agent carries its spawner's handle: the human fixes the persistent agent. */
export type ConfigUser = { id: string; handle: string; archived: boolean; spawnedBy?: string };

/** "Uses credential `name`": the agent's own `credential:` is it (a spawned agent's counts through its spawner). */
export const usesCredential =
  (name: string) =>
  (y: AgentYaml): boolean =>
    y.credential === name;

/** Whether a raw profile.yaml names credential `name`; a missing or unparseable one names none. */
function rawNames(text: string | null, name: string): boolean {
  if (text === null) return false;
  try {
    const doc = parseYaml(text);
    return (
      typeof doc === "object" &&
      doc !== null &&
      (doc as { credential?: unknown }).credential === name
    );
  } catch {
    return false;
  }
}

const byHandle = (a: { handle: string }, b: { handle: string }) => a.handle.localeCompare(b.handle);

/**
 * Who uses what, read from the agents' config files (spec §14): every non-terminated agent, archived included and
 * marked, so unarchiving never meets a dangling reference. An agent whose agent.yaml doesn't parse uses nothing.
 */
export class ConfigReadModel {
  constructor(private readonly d: { db: Db; configs: Pick<AgentConfigStore, "all"> }) {}

  /** The agents `viewer` may see (vis §4.4: the used-by lists). `live`: none that is archived is read. */
  async agents(viewer: Viewer, o: { live?: boolean } = {}): Promise<ConfigAgent[]> {
    const rows = await this.d.db
      .select({
        id: schema.agents.id,
        handle: schema.principals.handle,
        ref: schema.principals.ref,
        kind: schema.agents.kind,
        reportsTo: schema.agents.reportsTo,
        archivedAt: schema.agents.archivedAt,
      })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      // A session has no config of its own (it runs its parent's), so it carries and uses nothing: the parent is the user.
      .where(
        and(
          visibleAgents(viewer),
          o.live ? liveAgent : isNull(schema.agents.terminatedAt),
          ne(schema.agents.kind, "session"),
        ),
      );
    const yamls = new Map((await this.d.configs.all(o)).map((c) => [c.ref, c.yaml]));
    return rows.map((r) => ({
      id: r.id,
      ref: r.ref,
      handle: r.handle,
      kind: r.kind,
      reportsTo: r.reportsTo,
      archived: r.archivedAt !== null,
      yaml: yamls.get(r.ref) ?? null,
    }));
  }

  /**
   * The persistent agents whose agent.yaml satisfies `pred`, plus their live spawned children: a spawned agent's
   * credential follows its spawner (spec §9), so its own file is never asked. With `ownCredential`, a spawned agent
   * whose own agent.yaml satisfies `pred` is a user in its own right (its profile's copied credential), and a child
   * is listed under its spawner only when its file names no credential of its own (the follower rule of
   * config-changes `liveChildren`; a file that can't be read counts as following). Sorted by handle. A caller that asks
   * for many values passes one `agents()` snapshot.
   */
  async agentsUsing(
    pred: (yaml: AgentYaml) => boolean,
    opts?: { ownCredential?: boolean; agents?: ConfigAgent[] },
  ): Promise<ConfigUser[]> {
    // Display callers pass a viewer-filtered snapshot; restarts and refusals need every agent (vis §8).
    const all = opts?.agents ?? (await this.agents(SYSTEM));
    const own = opts?.ownCredential === true;
    const users = all.filter((a) => a.kind !== "ephemeral" && a.yaml && pred(a.yaml));
    const byId = new Map(users.map((u) => [u.id, u.handle]));
    const children = all.filter(
      (a) => a.kind === "ephemeral" && byId.has(a.reportsTo) && !(own && a.yaml?.credential),
    );
    const ownKids = own ? all.filter((a) => a.kind === "ephemeral" && a.yaml && pred(a.yaml)) : [];
    return [
      ...users.map((u) => ({ id: u.id, handle: u.handle, archived: u.archived })),
      ...ownKids.map((u) => ({ id: u.id, handle: u.handle, archived: u.archived })),
      ...children.map((c) => ({
        id: c.id,
        handle: c.handle,
        archived: c.archived,
        spawnedBy: byId.get(c.reportsTo) as string,
      })),
    ].sort(byHandle);
  }

  /**
   * The sorted names of the profiles that name credential `name`: valid or not, by the indexed config, and for a
   * profile.yaml that did not parse by its raw document, so deleting the credential never leaves a dangling reference.
   */
  async profilesUsing(name: string): Promise<string[]> {
    const { configDocuments: docs, profiles } = schema;
    const rows = await this.d.db
      .select({ name: profiles.name, config: profiles.config, yaml: docs.content })
      .from(profiles)
      .leftJoin(
        docs,
        and(
          eq(docs.ownerKind, "profile"),
          eq(docs.ownerId, profiles.name),
          eq(docs.name, "profile.yaml"),
        ),
      );
    const out: string[] = [];
    for (const r of rows) {
      if (r.config ? r.config.credential === name : rawNames(r.yaml, name)) out.push(r.name);
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  /** Who uses credential `name`: the agents (a spawned one by its own credential, else through its spawner) and the profiles. */
  async credentialUsers(
    name: string,
    snapshot?: ConfigAgent[],
  ): Promise<{ agents: ConfigUser[]; profiles: string[] }> {
    const [agents, profiles] = await Promise.all([
      this.agentsUsing(usesCredential(name), {
        ownCredential: true,
        ...(snapshot ? { agents: snapshot } : {}),
      }),
      this.profilesUsing(name),
    ]);
    return { agents, profiles };
  }

  /**
   * Every agent whose own agent.yaml satisfies `pred`, spawned ones included (a spawned agent's secrets are its file's).
   * Every agent by default (restarts); a display passes its viewer's snapshot.
   */
  async agentsListing(
    pred: (yaml: AgentYaml) => boolean,
    snapshot?: ConfigAgent[],
  ): Promise<ConfigUser[]> {
    return (snapshot ?? (await this.agents(SYSTEM)))
      .filter((a) => a.yaml && pred(a.yaml))
      .map((a) => ({ id: a.id, handle: a.handle, archived: a.archived }))
      .sort(byHandle);
  }
}
