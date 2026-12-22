import { type Db, schema } from "@brownie/db";
import {
  type AccessCapability,
  type Actor,
  actorMention,
  BROWSER_TURNED_OFF,
  BROWSER_TURNED_ON,
  type ConfigDoc,
  type ConfigSnapshot,
  capabilityChanges,
  DOCKER_TURNED_ON,
  describeChanges,
  describeDocChanges,
  isBrowserProxyChange,
  type Library,
} from "@brownie/shared";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import {
  type ConfigSide,
  type SensitiveChange,
  secretChanges,
  secretsNamed,
  sensitiveChanges,
  sensitiveEffect,
} from "../chief-of-staff/config-actions.ts";
import { errorClass, type OrgAction, type OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import { DEFAULT_KIT, type KitIndex } from "../kits/kit-index.ts";
import type { KitDoc } from "../kits/validate.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { RuntimeLog } from "./agent-runtime.ts";
import { type ConfigResolver, type Effective, effectiveProjects } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";
import type { EventBus } from "./event-bus.ts";
import type { EventStore } from "./event-store.ts";
import type { AgentRuntimes } from "./runtimes.ts";

/** A config to compare, with the capabilities it resolved to (its kits' projects are among them). */
type Compared = ConfigSnapshot & Pick<Effective, "capabilities">;

/**
 * What a spawner passes on to its children at their start (spec §9): its effective credential and its effective
 * projects (its own and its kits', `effectiveProjects`, never `doc.yaml.projects`). A change to either restarts its
 * live children (spec §8.3), so a kit dropped or edited restarts them too. Secrets and permissions aren't inherited: a
 * spawned child's are its own, from its profile (spec §9.3).
 */
function inheritedPart(s: Compared, withCredential = true): ConfigDoc {
  const d = s.doc;
  return {
    yaml: {
      ...(withCredential ? { credential: d.yaml.credential } : {}),
      projects: [...effectiveProjects(s)].sort(),
    },
    settings: {},
    mcp: { mcpServers: {} },
  };
}

/**
 * What a create is judged against (spec §6.2): no config at all, so the new agent's Browser, a runner outside a sandbox
 * and granted secrets are each a sensitive effect. "Loosened permissions" at create only means a bypass permission
 * mode: the policy's loosens check against an empty baseline cannot fire.
 */
const CREATED_FROM: ConfigSide = { doc: { yaml: {}, settings: {}, mcp: { mcpServers: {} } } };

/** What a kit's files grant a carrier, as a doc-only side: its `secrets:` (none when it can't be read). */
const kitSide = (doc: KitDoc | undefined): ConfigSide => ({
  doc: { yaml: { secrets: doc?.yaml.secrets ?? {} }, settings: {}, mcp: { mcpServers: {} } },
});

type Applied = { changes: string[]; restartChecked: boolean; done: Promise<void> };

/** The agent reads the change path needs (a port, so the flow is testable without a database). */
export interface ConfigChangeAgents {
  /**
   * A spawner's live spawned children's ids. `followingCredential` keeps only those whose own agent.yaml names no
   * `credential`: the ones that run on the spawner's (spec §9.4).
   */
  liveChildren(spawnerId: string, only?: { followingCredential?: boolean }): Promise<string[]>;
  /** A parent's live (not archived) sessions' ids: they run on the parent's config (Q99). */
  liveSessions(parentId: string): Promise<string[]>;
  /** Every agent that is neither archived nor terminated (persistent or spawned), by handle: what a library change checks. */
  allLive(): Promise<AgentRecord[]>;
  /**
   * The agent's effective config now: its row (and a spawned agent's spawner) read fresh, then the resolver. Undefined
   * when it can't be resolved (gone, an invalid config, no credential). The runtime calls it inside its job to decide a
   * restart. `kits` replaces the resolver's kit reads (`kitSaved` passes the index's lock-free `peekLayer`).
   */
  currentEffective(
    agentId: string,
    kits?: Pick<KitIndex, "layerOf">,
  ): Promise<Effective | undefined>;
  /** The `kits:` of the agent's own agent.yaml (a spawned agent's copied list); undefined when it can't be read. */
  kitsOf(agent: AgentRecord): Promise<string[] | undefined>;
}

/** Brownie's own fan-out of a config change (which agents restart): it reads every agent, as the system. */
export function dbConfigChangeAgents(
  db: Db,
  resolver: Pick<ConfigResolver, "effective">,
  configs: Pick<AgentConfigStore, "parsed">,
): ConfigChangeAgents {
  return {
    liveChildren: async (spawnerId, only) => {
      const kids = await agentRecords(
        db,
        SYSTEM,
        and(
          // Its own spawned agents, and those its sessions spawned: a session runs on its parent's config (I3).
          or(
            eq(schema.agents.reportsTo, spawnerId),
            inArray(
              schema.agents.reportsTo,
              db
                .select({ id: schema.agents.id })
                .from(schema.agents)
                .where(
                  and(eq(schema.agents.reportsTo, spawnerId), eq(schema.agents.kind, "session")),
                ),
            ),
          ),
          eq(schema.agents.kind, "ephemeral"),
          isNull(schema.agents.terminatedAt),
        ),
      ).orderBy(asc(schema.agents.id));
      if (!only?.followingCredential) return kids.map((k) => k.id);
      // A config that can't be read counts as following: a restart of a child that can't start anyway is harmless.
      const follows = await Promise.all(
        kids.map(async (k) => {
          const parsed = await configs.parsed(k.ref);
          return "issues" in parsed || !parsed.yaml.credential;
        }),
      );
      return kids.filter((_, i) => follows[i]).map((k) => k.id);
    },
    liveSessions: async (parentId) =>
      (
        await db
          .select({ id: schema.agents.id })
          .from(schema.agents)
          .where(
            and(
              eq(schema.agents.reportsTo, parentId),
              eq(schema.agents.kind, "session"),
              isNull(schema.agents.archivedAt),
            ),
          )
          .orderBy(asc(schema.agents.id))
      ).map((r) => r.id),
    allLive: () =>
      agentRecords(
        db,
        SYSTEM,
        and(isNull(schema.agents.archivedAt), isNull(schema.agents.terminatedAt)),
      ).orderBy(asc(schema.principals.handle)),
    kitsOf: async (agent) => {
      const parsed = await configs.parsed(agent.ref);
      return "issues" in parsed ? undefined : parsed.yaml.kits;
    },
    currentEffective: async (agentId, kits) => {
      const [row] = await agentRecords(db, SYSTEM, eq(schema.agents.id, agentId));
      if (!row) return undefined;
      const [spawner] =
        row.kind === "ephemeral"
          ? await agentRecords(db, SYSTEM, eq(schema.agents.id, row.reportsTo))
          : [];
      try {
        return await resolver.effective(row, spawner, kits ? { kits } : {});
      } catch (err) {
        if (err instanceof AgentStartError) return undefined;
        throw err;
      }
    },
  };
}

/**
 * Spec §8.3: the one path for config saves and Library changes. For one agent: the change lines (`describeChanges`,
 * secret-safe) go into a `config_changed` event and the passive notice, `nextImage` is refreshed, a running process is
 * asked to restart when idle if what it started with differs, and a spawner whose credential, or projects
 * changed restarts its live children. Everything on a runtime's queue is scheduled, never awaited by `configSaved`.
 */
export class ConfigChanges {
  constructor(
    private readonly d: {
      agents: ConfigChangeAgents;
      store: Pick<EventStore, "append" | "refOfAgent">;
      runtimes: Pick<
        AgentRuntimes,
        | "get"
        | "recordConfigNotice"
        | "recordReportNotice"
        | "requestRestart"
        | "setNextImage"
        | "imageRef"
        | "startedOf"
        | "browserChanged"
      >;
      bus: Pick<EventBus, "publishAll" | "publishToUser">;
      log: Pick<RuntimeLog, "error">;
      /**
       * A capability was turned on for an agent (Docker inside spec §5.4): wired to the form service's
       * `resolveAlreadyOn` in `app.ts`, so this never imports it. `actor` is null for a file or kit change.
       */
      onCapabilityOn?: (
        agentId: string,
        capability: AccessCapability,
        actor: Actor | null,
      ) => Promise<void>;
      /** A kit's lock and its lock-free layer read, for `kitSaved`. */
      kits: Pick<KitIndex, "withLock" | "peekLayer"> & Partial<Pick<KitIndex, "peekDoc">>;
      /** What the Library resolves a merged doc to (spec §8.1), for both sides of a comparison. */
      resolver: Pick<ConfigResolver, "libraryOf">;
      /** A library change rescans the profiles, so their stored issues don't go stale (spec §8.2). */
      profiles: { scan(): Promise<unknown> };
      /** Records each config and kit write (spec §6.2): the one owner of agent_updated and kit_updated for them. */
      actions?: OrgActionsPort;
      /**
       * The live runners: a side's runner's `sandboxed` capability (the "unsandboxed" row). Absent (a test): unknown, so
       * no such row.
       */
      runners?: Pick<RunnerRegistry, "get">;
      /**
       * Runners spec §7.3: the shared skills' and the ChatGPT accounts' ACLs follow an effective-config, Library or kit
       * change. Run after the change is stored; a failure is logged, never the change's.
       */
      carriersChanged?: () => Promise<void>;
      /** Secrets' display names by key, for a grant's or a revoke's sentence (`dbSecretNames`). */
      secretNames?: (keys: string[]) => Promise<ReadonlyMap<string, string>>;
      /** Of these agents, the ones the actor's owner can't see (`dbHiddenCarriers`): a kit row neither counts nor names them. */
      hiddenCarriers?: (actor: Actor, ids: string[]) => Promise<ReadonlySet<string>>;
    },
  ) {}

  private async syncSkills(): Promise<void> {
    try {
      await this.d.carriersChanged?.();
    } catch (err) {
      this.d.log.error({ ...errorClass(err) }, "writing the skills' and accounts' ACLs failed");
    }
  }

  /** A side with the `sandboxed` capability of the runner its doc names (runners spec §5.3). */
  private withRunner(side: ConfigSide): ConfigSide {
    const name = side.doc.yaml.runner;
    const sandboxed =
      typeof name === "string"
        ? this.d.runners?.get(name)?.isolation.capabilities.sandboxed
        : undefined;
    return sandboxed === undefined ? side : { ...side, sandboxed };
  }

  /**
   * An agent's config was saved through Brownie (the caller wrote the files): `before` and `after` are its effective
   * configs (`before` null when the old files didn't resolve: there is no event or notice, only the restart check;
   * `after` null when the new ones don't: nothing to restart into, the write is only recorded, from `docs`).
   * Returns once the event is written or queued; the notice and the restart are scheduled, never awaited.
   * Every save is recorded here and only here (spec §6.2): one row per sensitive change, else one `agent_updated`.
   * `restartChecked` says a process was running, so a restart check was scheduled: it restarts only when its `started`
   * differs, decided later in the runtime's job. An archived agent gets the event alone: its next start reads
   * everything fresh.
   */
  async configSaved(
    agent: AgentRecord,
    actor: Actor,
    before: Effective | null,
    after: Effective | null,
    opts: {
      /** The caller asks for the agent's restart itself (`checkRestart`, or its own request): none is scheduled here. */
      deferRestart?: boolean;
      /** The files as parsed, before and after (null: they don't parse): compared when a side doesn't resolve. */
      docs?: { before: ConfigDoc | null; after: ConfigDoc | null };
      /** The ref of the agent whose access request this save approves (spec §5.3): the event names it, and when it is the agent itself, its restart wakes it. */
      requestedBy?: string;
    } = {},
  ): Promise<{ changes: string[]; restartChecked: boolean }> {
    const { changes, restartChecked } = after
      ? await this.apply(
          agent,
          actorMention(actor),
          before,
          after,
          actor,
          opts.deferRestart,
          opts.requestedBy,
        )
      : { changes: [], restartChecked: false };
    this.reachSessions(agent, changes);
    const sides: [ConfigSide, ConfigSide] | null =
      before && after
        ? [before, after]
        : opts.docs?.before && opts.docs.after
          ? [{ doc: opts.docs.before }, { doc: opts.docs.after }]
          : null;
    const sensitive = sides
      ? sensitiveChanges(this.withRunner(sides[0]), this.withRunner(sides[1]))
      : [];
    await this.record(actor, { verb: "agent_updated", subjectKind: "agent", subject: agent.ref }, [
      { agent, changes: sensitive },
    ]);
    await this.syncSkills();
    return { changes, restartChecked };
  }

  /**
   * A create, recorded (spec §6.2): "Created agent", then one row per sensitive effect of the new agent's resolved
   * config (its profile's copy, its own fields and its kits), judged against nothing (`CREATED_FROM`). The credential is
   * left out: every persistent agent needs one. Only a Chief of Staff's create is resolved, as only its rows store
   * sensitive effects. Never throws: the create stands, and a config that can't be resolved records "Created agent" alone.
   */
  async agentCreated(
    actor: Actor,
    agent: Pick<AgentRecord, "id" | "ref" | "handle">,
  ): Promise<void> {
    const { actions } = this.d;
    if (!actions || actor.kind !== "agent") return;
    const plain: OrgAction = { verb: "agent_created", subjectKind: "agent", subject: agent.ref };
    let rows: OrgAction[] = [];
    if (actor.chiefOfStaff)
      try {
        const now = await this.d.agents.currentEffective(agent.id);
        const changes = now
          ? sensitiveChanges(CREATED_FROM, this.withRunner(now)).filter(
              (c) => c.verb !== "credential_assigned",
            )
          : [];
        rows = this.agentRows(plain, agent, changes, await this.namesOf(changes));
      } catch (err) {
        this.d.log.error({ ...errorClass(err), verb: plain.verb }, "describing a create failed");
      }
    for (const row of [plain, ...rows]) await actions.emit(actor, row);
  }

  /**
   * Secrets' display names for these changes' sentences (a Chief of Staff's write only reads them): a name that can't
   * be read is named by its key, so the sensitive row is still stored.
   */
  private async namesOf(changes: SensitiveChange[]): Promise<ReadonlyMap<string, string>> {
    const keys = secretsNamed(changes);
    if (!keys.length || !this.d.secretNames) return new Map();
    return this.d.secretNames(keys).catch((err: unknown) => {
      this.d.log.error({ ...errorClass(err) }, "reading secrets' names failed");
      return new Map<string, string>();
    });
  }

  /**
   * An agent's sensitive changes as rows: each takes the change's verb, sentence and Review section, and its parts
   * (the name it quotes, the agent as its target).
   */
  private agentRows(
    plain: OrgAction,
    agent: Pick<AgentRecord, "ref" | "handle">,
    changes: SensitiveChange[],
    names: ReadonlyMap<string, string>,
  ): OrgAction[] {
    return changes.map((c) => {
      const e = sensitiveEffect(c, `@${agent.handle}`, names);
      return {
        ...plain,
        verb: e.verb,
        effect: e.effect,
        ...(e.detail ? { detail: e.detail } : {}),
        parts: {
          change: e.verb,
          object: e.object,
          target: { kind: "agent", ref: agent.ref },
          count: null,
        },
      };
    });
  }

  /**
   * Records one write (spec §6.2): a row for each sensitive change, with `plain`'s subject, its sentence and its Review
   * section, or `plain` alone when there is none. A config write's row takes the change's verb and names its agent. A
   * kit write's keeps `kit_updated` and is one row per change, not per carrier (`kitRows`). Only an agent actor's write
   * can record, and a secret's display name is read only for a Chief of Staff's. Never throws: the write stands.
   */
  private async record(
    actor: Actor,
    plain: OrgAction,
    per: { agent: AgentRecord; changes: SensitiveChange[] }[],
  ): Promise<void> {
    const { actions } = this.d;
    if (!actions || actor.kind !== "agent") return;
    let rows: OrgAction[] = [];
    try {
      const all = per.flatMap((p) => p.changes);
      const names = actor.chiefOfStaff ? await this.namesOf(all) : new Map<string, string>();
      rows =
        plain.verb === "kit_updated"
          ? await this.kitRows(actor, plain, per, names)
          : per.flatMap(({ agent, changes }) => this.agentRows(plain, agent, changes, names));
    } catch (err) {
      this.d.log.error(
        { ...errorClass(err), verb: plain.verb },
        "describing a config write failed",
      );
    }
    for (const row of rows.length ? rows : [plain]) await actions.emit(actor, row);
  }

  /**
   * A kit write's rows: one per sensitive change, whatever number of carriers it reached (vis §8). Only the carriers
   * the actor's owner can see are counted and named: one is named ("to @dev", its ref in `carrierRef` and the
   * target), several by the kit and their count ("to kit ops (12 agents)", the kit the target). A change that reached
   * only carriers hidden from the owner makes no row.
   */
  private async kitRows(
    actor: Actor & { kind: "agent" },
    plain: OrgAction,
    per: { agent: AgentRecord; changes: SensitiveChange[] }[],
    names: ReadonlyMap<string, string>,
  ): Promise<OrgAction[]> {
    const reached = per.filter((p) => p.changes.length);
    if (!reached.length) return [];
    // Without the port, fail closed: only what every viewer sees (a plain agent, or the actor itself) counts.
    const hidden = this.d.hiddenCarriers
      ? await this.d.hiddenCarriers(
          actor,
          reached.map((p) => p.agent.id),
        )
      : undefined;
    const shown = (a: AgentRecord) =>
      hidden ? !hidden.has(a.id) : !a.chiefOfStaff || a.id === actor.id;
    const byChange = new Map<string, { change: SensitiveChange; carriers: AgentRecord[] }>();
    for (const { agent, changes } of reached) {
      if (!shown(agent)) continue;
      for (const change of changes) {
        const key = JSON.stringify(change);
        const got = byChange.get(key) ?? { change, carriers: [] };
        got.carriers.push(agent);
        byChange.set(key, got);
      }
    }
    return [...byChange.values()].map(({ change, carriers }) => {
      const [one] = carriers.length === 1 ? carriers : [];
      const e = sensitiveEffect(
        change,
        one ? `@${one.handle}` : `kit ${plain.subject} (${carriers.length} agents)`,
        names,
      );
      return {
        ...plain,
        effect: e.effect,
        ...(e.detail ? { detail: e.detail } : {}),
        ...(one ? { carrierRef: one.ref } : {}),
        parts: {
          change: e.verb,
          object: e.object,
          target: one ? { kind: "agent", ref: one.ref } : { kind: "kit", name: plain.subject },
          count: one ? null : carriers.length,
        },
      };
    });
  }

  /**
   * What the Library resolves these skill names to right now. The caller of `libraryChanged` takes it before it mutates
   * the Library and passes it back as `before`, so an agent with no running process can still say what changed.
   */
  async captureLibrary(skills: string[]): Promise<Library> {
    return this.d.resolver.libraryOf(skills);
  }

  /**
   * The Library moved (spec §8.3): a GitHub update, an Undo that restores a name. Called
   * after the Library lock is released. The profiles are rescanned first, so a skill that went missing
   * shows as an issue. Then every non-archived, non-terminated agent that uses one of the names gets
   * `apply(agent, by, before, now)`: `before` is what its process started with when it runs, else its effective config
   * now with the changed names' refs replaced by `e.before` (captured by the caller before the mutation); `now` is a
   * fresh resolve. The event, the passive notice and, for a running agent, the restart check follow I2 §7.3.
   */
  async libraryChanged(e: { skills?: string[]; by: string; before?: Library }): Promise<void> {
    try {
      await this.d.profiles.scan();
    } catch (err) {
      this.d.log.error({ err }, "rescanning profiles after a library change failed");
    }
    const skills = new Set(e.skills);
    const uses = (l: Library) => Object.keys(l.skills).some((n) => skills.has(n));
    const pick = (
      now: Record<string, string>,
      was: Record<string, string> | undefined,
      names: Set<string>,
    ) =>
      Object.fromEntries(
        Object.entries(now).map(([n, ref]) => [n, names.has(n) ? (was?.[n] ?? ref) : ref]),
      );
    const done: Promise<void>[] = [];
    for (const agent of await this.d.agents.allLive()) {
      try {
        const started = this.d.runtimes.startedOf(agent.id);
        const now = await this.d.agents.currentEffective(agent.id);
        if (!now) continue;
        if (!uses(started ? started.library : now.library)) continue;
        const before: Compared = started
          ? { doc: started.doc, library: started.library, capabilities: started.capabilities }
          : {
              doc: now.doc,
              library: { skills: pick(now.library.skills, e.before?.skills, skills) },
              capabilities: now.capabilities,
            };
        const r = await this.apply(agent, e.by, before, now, null);
        done.push(r.done);
      } catch (err) {
        this.d.log.error({ err, agent: agent.handle }, "applying a library change failed");
      }
    }
    await Promise.all(done);
    await this.syncSkills();
  }

  /**
   * A kit's files are written (plan Task 6, spec §8.3): `write` runs under the kit's lock, and every live carrier whose
   * capabilities it changes gets `apply` ("by <actor>": the event, the passive notice, a restart when idle). Live
   * carriers: every non-archived, non-terminated agent, persistent or spawned, whose own agent.yaml `kits:` lists the
   * kit (every one for `default`). An archived carrier gets nothing (not even `apply`'s event: its next start reads
   * the kit fresh); a profile isn't running, so it gets nothing either. Returns `write`'s result; a refused write
   * applies nothing.
   *
   * Lock order: the kit's lock is taken here (through `kits.withLock`) and nothing else is taken under it. `before`
   * and `after` are resolved under it through `kits.peekLayer`, which reads every kit without its lock and writes no
   * row: the lock isn't re-entrant, and taking a second kit's lock here could deadlock with that kit's own save. So
   * both sides are exact (no other write of this kit can land between them). The agent config and profile locks are
   * taken before a kit's lock (a config or profile write's `validNames`), never after. `apply` runs after the lock is
   * released: its restart checks resolve through the locked `layerOf`.
   *
   * A carrier that resolves before but not after (the write broke the kit for it) or neither gets the restart check
   * alone, which does NOT restart it: the runtime's re-read resolves nothing, so its process keeps running on what it
   * started with (the old kit) and only its next start reads the kit again and fails closed. One that resolves after
   * only gets `apply` with no `before` (no event, the restart check), as a save does.
   */
  async kitSaved<T>(kit: string, actor: Actor, write: () => Promise<T>): Promise<T> {
    const { kits } = this.d;
    const peek = { layerOf: (name: string) => kits.peekLayer(name) };
    const read = async (agent: AgentRecord) => {
      try {
        return await this.d.agents.currentEffective(agent.id, peek);
      } catch (err) {
        this.d.log.error({ err, agent: agent.handle }, "resolving a kit carrier failed");
        return undefined;
      }
    };
    const { result, sides, kitDocs } = await kits.withLock(kit, async () => {
      const carriers: AgentRecord[] = [];
      for (const agent of await this.d.agents.allLive()) {
        // A session resolves as its parent (Q99): the parent's change reaches it (`reachSessions`).
        if (agent.archivedAt || agent.terminatedAt || agent.kind === "session") continue;
        if (kit === DEFAULT_KIT || (await this.d.agents.kitsOf(agent))?.includes(kit))
          carriers.push(agent);
      }
      const before = new Map<string, Effective | undefined>();
      for (const agent of carriers) before.set(agent.id, await read(agent));
      const kitWas = await kits.peekDoc?.(kit);
      const result = await write();
      const kitNow = await kits.peekDoc?.(kit);
      const sides: { agent: AgentRecord; before?: Effective; after?: Effective }[] = [];
      for (const agent of carriers) {
        const was = before.get(agent.id);
        const now = await read(agent);
        sides.push({ agent, ...(was ? { before: was } : {}), ...(now ? { after: now } : {}) });
      }
      return { result, sides, kitDocs: [kitWas, kitNow] as const };
    });
    const by = actorMention(actor);
    // The write is recorded here (KitIndex records only a write made without this fan-out): a secret granted to or
    // revoked from carriers is a row each (however many carriers), else one `kit_updated`. A carrier that doesn't
    // resolve on a side is given the kit's own secrets, as its files list them.
    await this.record(
      actor,
      { verb: "kit_updated", subjectKind: "kit", subject: kit },
      sides.map(({ agent, before, after }) => ({
        agent,
        changes:
          before && after
            ? secretChanges(before, after)
            : secretChanges(kitSide(kitDocs[0]), kitSide(kitDocs[1])),
      })),
    );
    for (const { agent, before, after } of sides) {
      try {
        // Sessions aren't carriers (they resolve as their parent), so each arm reaches the parent's live sessions once.
        if (!after) {
          await this.checkRestart(agent, actor);
          this.reachSessions(agent, [], true);
        } else if (!before) {
          this.reachSessions(
            agent,
            (await this.apply(agent, by, null, after, actor)).changes,
            true,
          );
        } else if (capabilityChanges(before.capabilities, after.capabilities).length)
          this.reachSessions(agent, (await this.apply(agent, by, before, after, actor)).changes);
      } catch (err) {
        this.d.log.error({ err, agent: agent.handle }, "applying a kit change failed");
      }
    }
    await this.syncSkills();
    return result;
  }

  /**
   * A restart check alone, for a running process: decided in the runtime's job against a fresh read. A read that
   * resolves nothing (`current` undefined) leaves the process running as it started; nothing restarts it.
   */
  async checkRestart(agent: AgentRecord, actor: Actor): Promise<void> {
    const wake = actor.kind === "agent" && actor.id === agent.id;
    if (!(await this.d.runtimes.get(agent.id))?.hasProcess()) return;
    void this.settle(agent, [
      this.d.runtimes.requestRestart(agent.id, {
        current: this.currentOf(agent.id),
        ...(wake ? { wake } : {}),
      }),
    ]);
  }

  /** The fresh read a restart check compares against what the process started with (`requestRestart`'s `current`). */
  currentOf(agentId: string) {
    return () => this.d.agents.currentEffective(agentId);
  }

  private async apply(
    agent: AgentRecord,
    by: string,
    before: Compared | null,
    after: Effective,
    /** Who made the change; null for a file change or a Library change. */
    actor: Actor | null,
    /** Skip the agent's own restart check (the caller schedules it); children and the notice stay. */
    deferRestart = false,
    /** The requester's ref when a human approved its access request (spec §5.3). */
    requestedBy?: string,
  ): Promise<Applied> {
    const { runtimes } = this.d;
    // An agent that edits its own configuration is woken by the restart it asked for (spec §9.5); so is one whose
    // access request a human approved (spec §5.3).
    const wake =
      (actor?.kind === "agent" && actor.id === agent.id) ||
      (requestedBy !== undefined && requestedBy === agent.ref);
    const changes = before ? describeChanges(before, after) : [];
    // What a spawner's children inherit, against the previous config or what its process started with. A kit edit can
    // change it while the spawner's own files (and so `changes`) stay the same.
    let inherited: string[] = [];
    // The same without the credential: what reaches a child that has its own (a profile's credential, spec §9.4).
    let inheritedProjects: string[] = [];
    if (agent.kind === "persistent") {
      const was = before ?? runtimes.startedOf(agent.id);
      if (was) {
        inherited = describeDocChanges(inheritedPart(was), inheritedPart(after));
        inheritedProjects = describeDocChanges(
          inheritedPart(was, false),
          inheritedPart(after, false),
        );
      }
    }
    if (before && !changes.length && !inherited.length)
      return { changes, restartChecked: false, done: Promise.resolve() };
    // Spec §5.4: whatever turned the Browser or Docker inside on, an open request for it is answered (a failure leaves
    // it to the human's Approve, which resolves it the same way).
    const turnedOn: AccessCapability[] = [
      ...(changes.includes(BROWSER_TURNED_ON) ? (["browser"] as const) : []),
      ...(changes.includes(DOCKER_TURNED_ON) ? (["docker"] as const) : []),
    ];
    for (const c of turnedOn)
      await this.d
        .onCapabilityOn?.(agent.id, c, actor)
        .catch((err: unknown) =>
          this.d.log.error(
            { ...errorClass(err) },
            "resolving an access request after the setting turned on failed",
          ),
        );
    const work: Promise<unknown>[] = [];
    const rt = await runtimes.get(agent.id);
    if (changes.length) {
      // Through the runtime when loaded, so it publishes in seq order; else straight to the store.
      if (rt) work.push(rt.appendConfigChanged(by, changes, requestedBy));
      else
        await this.d.store.append(agent.id, null, {
          type: "config_changed",
          by,
          changes,
          ...(requestedBy ? { requestedBy } : {}),
        });
      // The agent frame goes with an event only. A restart-check-only change (`before: null`) shows up through the
      // agent's own status frame (`restartPending`, `restartChanges`), which the runtime publishes.
      const frame = {
        type: "config_changed",
        agent: await this.d.store.refOfAgent(agent.id),
      } as const;
      // A Chief of Staff's frames go to its owner only (vis §7).
      if (agent.chiefOfStaff) this.d.bus.publishToUser(agent.reportsTo, frame);
      else this.d.bus.publishAll(frame);
    }
    if (agent.archivedAt || agent.terminatedAt)
      return { changes, restartChecked: false, done: this.settle(agent, work) };

    if (changes.length) work.push(runtimes.recordConfigNotice(agent.id, changes));
    // I7 §8.2: an agent actor's change tells the agent's manager, unless the manager is the actor (it knows).
    if (
      changes.length &&
      actor?.kind === "agent" &&
      agent.reportsTo &&
      agent.reportsTo !== actor.id
    )
      work.push(
        runtimes.recordReportNotice(agent.reportsTo, agent.id, actorMention(actor), changes),
      );
    // An image only where the runner takes one (`imageRef` is undefined elsewhere).
    runtimes.setNextImage(agent.id, runtimes.imageRef(after.config));
    // Decided inside the runtime's job, against a fresh `started` and the config re-read there: `after` was computed
    // from rows read earlier, so a request built on it could cancel a restart a newer change needs (I2 §7.2).
    const restartChecked = Boolean(rt?.hasProcess());
    if (restartChecked && !deferRestart)
      work.push(
        runtimes.requestRestart(agent.id, {
          current: () => this.d.agents.currentEffective(agent.id),
          ...(wake ? { wake } : {}),
        }),
      );
    // Browser spec §4.6, §9: with no process to restart, the setting turned off removes the container now, and a proxy
    // change sleeps it now (owed until a person's hold clears, so a wake can't keep the old proxy). The setting turned
    // on clears the `off` the last remove left (§4.1). A deferred restart is the caller's: its own restart applies it
    // (running this too would race it).
    else if (
      !restartChecked &&
      (changes.includes(BROWSER_TURNED_OFF) ||
        changes.includes(BROWSER_TURNED_ON) ||
        changes.some(isBrowserProxyChange))
    )
      work.push(
        runtimes.browserChanged(
          agent.id,
          () => this.d.agents.currentEffective(agent.id),
          changes.some(isBrowserProxyChange),
        ),
      );
    if (inherited.length) work.push(this.restartChildren(agent.id, inherited, inheritedProjects));
    return { changes, restartChecked, done: this.settle(agent, work) };
  }

  /**
   * A child derives its projects from its spawner at each start, and its credential too unless its own agent.yaml
   * names one (spec §9, §9.4), so live children are told what changed and restart when idle: every child for a
   * projects change, only the followers for a credential change.
   */
  private async restartChildren(
    spawnerId: string,
    changes: string[],
    projectChanges: string[],
  ): Promise<void> {
    const followers = new Set(
      await this.d.agents.liveChildren(spawnerId, { followingCredential: true }),
    );
    const kids = projectChanges.length
      ? await this.d.agents.liveChildren(spawnerId)
      : [...followers];
    await Promise.all(
      kids.map(async (id) => {
        await this.d.runtimes.recordConfigNotice(id, followers.has(id) ? changes : projectChanges);
        // No lines (a kit newly applying or broken): a restart check alone, as a carrier of its own would get.
        await this.d.runtimes.requestRestart(
          id,
          changes.length ? {} : { current: this.currentOf(id) },
        );
      }),
    );
  }

  /**
   * Q109: a session runs on its parent's config, so a change to the parent's files or kits reaches each live session:
   * the same notice, and a restart when idle (it resumes its own session, Q93). Scheduled, never awaited. A Library
   * change reaches sessions as live agents of their own (`libraryChanged` compares each one's started Library).
   */
  private reachSessions(agent: AgentRecord, changes: string[], check = false): void {
    if ((!changes.length && !check) || agent.kind !== "persistent" || agent.archivedAt) return;
    const work = async () => {
      for (const id of await this.d.agents.liveSessions(agent.id)) {
        await this.d.runtimes.recordConfigNotice(id, changes);
        // No lines (a kit newly applying or broken): a restart check alone, as a carrier of its own would get.
        await this.d.runtimes.requestRestart(
          id,
          changes.length ? {} : { current: this.currentOf(id) },
        );
      }
    };
    void this.settle(agent, [work()]);
  }

  /** Scheduled work never rejects: a failure is logged by handle (never with a config value). */
  private settle(agent: AgentRecord, work: Promise<unknown>[]): Promise<void> {
    return Promise.allSettled(work).then((results) => {
      for (const r of results)
        if (r.status === "rejected")
          this.d.log.error(
            { err: r.reason, agent: agent.handle },
            "applying a config change failed",
          );
    });
  }
}
