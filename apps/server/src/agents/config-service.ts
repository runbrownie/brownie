import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type AccessCapability,
  type Actor,
  type AgentConfigFile,
  type AgentConfigResponse,
  type AgentSummary,
  actsAsHuman,
  BROWSER_PROXY_MSG,
  browserUnsupportedMessage,
  type CapabilityView,
  CHIEF_SANDBOXED_ONLY,
  type ConfigDoc,
  type ConfigureAgentBody,
  type ConfigureAgentResponse,
  canonicalJson,
  capabilityView,
  chiefBuiltIn,
  describeChanges,
  IDENTITY_NOT_SAVED,
  type IdentityChanges,
  MCP_SECRET_MSG,
  PROXY_PASSWORD_REFUSED,
  type ProfileIssue,
  type Project,
  planMcpSecrets,
  REST_NOT_SAVED,
  type SysboxSupport,
  type UnsupportedReason,
} from "@brownie/shared";
import { and, asc, eq } from "drizzle-orm";
import { type Document, isMap, parseDocument } from "yaml";
import { proxyPasswordProblem } from "../browser/proxy-conf.ts";
import { CONFIG_STALE } from "../config-docs/documents.ts";
import { owningUserId } from "../credentials/google-owner.ts";
import { ApiError } from "../errors.ts";
import { effortLookupFor } from "../harnesses/efforts.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import {
  type AgentRecord,
  agentRecords,
  agentRowByRef,
  principalById,
} from "../principals/principal-store.ts";
import { SYSTEM, type Viewer, viewerOfActor } from "../principals/viewer.ts";
import type { ProjectChange, ProjectService } from "../projects/project-service.ts";
import { redactOutput } from "../redact.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { runnerView } from "../runners/view.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import type { RuntimeLog } from "./agent-runtime.ts";
import type { AgentService, UpdatePlan } from "./agent-service.ts";
import type { ConfigChanges } from "./config-changes.ts";
import { type ConfigResolver, type Effective, effectiveHash } from "./config-resolver.ts";
import { type AgentConfigFiles, type AgentConfigStore, storedRunner } from "./config-store.ts";
import { type ConfigWrite, harnessChangeIssue, validateConfigWrite } from "./config-validate.ts";
import { AgentStartError } from "./errors.ts";
import type { Exec } from "./event-store.ts";
import { ownerRef } from "./workspace-owner.ts";

export type ConfigChangesInput = Partial<
  Record<AgentConfigFile, { content: string; baseHash: string | null }>
>;

/**
 * The identity version (spec §13.3a): a hash of the fields Configure edits, computed on read and checked under the
 * config lock. Never `updated_at`, which every turn end, status change and start moves.
 */
export function identityVersion(
  row: Pick<AgentRecord, "displayName" | "handle" | "description" | "reportsTo" | "color">,
): string {
  const { displayName, handle, description, reportsTo, color } = row;
  return createHash("sha256")
    .update(canonicalJson({ displayName, handle, description, reportsTo, color }))
    .digest("hex");
}

/** What `checkFiles` validated: the changes, what the files were, and the agent row they belong to. */
type FilePlan = { row: AgentRecord; changes: ConfigChangesInput };

/** What a file write applied (`ConfigChanges.configSaved`): the change lines, and whether a restart check was scheduled. */
type FilesSaved = { files: AgentConfigFiles; changes: string[]; restartChecked: boolean };

/** What a save wrote of its files and identity. `plan` when the identity was part of it. */
type PartsSaved = {
  saved?: FilesSaved | undefined;
  identitySaved: boolean;
  plan?: UpdatePlan;
  identity?: AgentConfigResponse["identity"] | undefined;
};

/** `PartsSaved` with the row, and what a save with projects adds to it. */
type ConfigureDone = PartsSaved & {
  row: AgentRecord;
  /** The projects saved: the agent as read before them, and those that changed. */
  withProjects?: { summary: AgentSummary; changed: Project[] | undefined };
  restFailed?: true;
};

/** What the service reads of a loaded runtime: whether a process runs, and a pending restart with what it applies. */
export interface ConfigRuntimes {
  get(agentId: string): Promise<
    | {
        hasProcess(): boolean;
        live(): { restartPending: boolean; restartChanges: string[] };
      }
    | undefined
  >;
  startedOf(agentId: string): Effective | undefined;
}

/**
 * Who `getConfig` validates the files on disk as: a human (no agent policy), so the issues shown are the file's own,
 * not refusals of an edit nobody is making.
 */
const VIEWER: Actor = { kind: "human", ref: "", handle: "" };

const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** The vault's secret keys with their display names (never values): what the effective view names secrets by. */
export async function secretDisplayNames(db: Db): Promise<Map<string, string>> {
  const rows = await db
    .select({ key: schema.secrets.key, displayName: schema.secrets.displayName })
    .from(schema.secrets);
  return new Map(rows.map((r) => [r.key, r.displayName]));
}

/**
 * What references in a config must name (spec §10.2 step 3), read fresh each time. A `"write"` check rescans the kits,
 * so a write sees them as they are on disk now; a `"read"` takes the valid kits from their index rows.
 */
export async function configRefs(
  db: Exec,
  kits: Pick<KitIndex, "validNames" | "indexedValidNames">,
  use: "read" | "write",
): Promise<ConfigWrite["refs"]> {
  const names = (rows: { name: string }[]) => new Set(rows.map((r) => r.name));
  const [credentials, profiles, secrets, validKits] = await Promise.all([
    db
      .select({
        name: schema.credentials.name,
        harness: schema.credentials.harness,
        kind: schema.credentials.kind,
        createdBy: schema.credentials.createdBy,
      })
      .from(schema.credentials),
    db
      .select({ name: schema.profiles.name })
      .from(schema.profiles)
      .where(eq(schema.profiles.valid, true)),
    db.select({ key: schema.secrets.key }).from(schema.secrets),
    use === "write" ? kits.validNames() : kits.indexedValidNames(),
  ]);
  return {
    credentials: new Map(credentials.map((c) => [c.name, c.harness])),
    googleOwners: new Map(
      credentials.flatMap((c) => (c.kind === "google" ? [[c.name, c.createdBy] as const] : [])),
    ),
    profiles: names(profiles),
    secrets: new Set(secrets.map((s) => s.key)),
    kits: validKits,
  };
}

/** An agent's configuration: read (`GET …/config`) and saved (`PUT …/configure`, the org tools), spec §8.3. */
export class ConfigService {
  constructor(
    private readonly d: {
      db: Db;
      store: Pick<AgentConfigStore, "read" | "write" | "parse" | "bundledSkills">;
      resolver: Pick<ConfigResolver, "effective" | "viewOf">;
      lock: KeyedMutex;
      /** Valid kits (references) and rule 7 for an agent adding a kit (Or §18a item 3). */
      kits: Pick<KitIndex, "validNames" | "indexedValidNames" | "locallyCarried">;
      /**
       * The live runners: a runner's capabilities (bypass, the risk acknowledgement, rule 7, Docker inside, a Chief of
       * Staff's move) and its status (a human may not switch an agent to one that is turned off).
       */
      runners: Pick<RunnerRegistry, "get" | "status">;
      runtimes: ConfigRuntimes;
      configChanges: Pick<ConfigChanges, "configSaved" | "checkRestart" | "currentOf">;
      /** The identity half of a configure: its checks and restart set are `AgentService.planUpdate`'s. */
      agents: Pick<AgentService, "planUpdate" | "writePlan" | "summary">;
      /**
       * The projects half of a configure. Its job runs in the lists' queue while the save holds the agent's config lock,
       * so nothing in that queue may take one.
       */
      projects: Pick<ProjectService, "changeForAgent">;
      log: Pick<RuntimeLog, "error">;
      /** Judges an effort against the model (spec §13.6); without it no effort is checked. */
      harnesses?: Pick<HarnessRegistry, "get">;
      /** A secret's value by key, for the proxy password's value rule (browser spec §9); without it none is checked. */
      secretValue?: (key: string) => Promise<string | undefined>;
      /**
       * Whether the named runner can run the browser (browser spec §4.5, runners spec §11); without it every setup
       * counts as able.
       */
      browserSupport?: (
        runner: string | undefined,
      ) => Promise<
        { ok: true } | { ok: false; reason: UnsupportedReason; runner?: string | undefined }
      >;
      /** Whether this host's Docker lists Sysbox (spec §4): a warning on `docker.enabled` when absent, and `host` in the config. */
      sysbox: () => Promise<SysboxSupport>;
      /** The server's default image (`config.defaultImage`), the `host` fact Configure shows as the image placeholder. */
      defaultImage: string;
    },
  ) {}

  /** The `sandboxed` capability of the runner a value names (runners spec §5.3); undefined when it names no live runner. */
  private sandboxedOf(runner: unknown): boolean | undefined {
    return typeof runner === "string"
      ? this.d.runners.get(runner)?.isolation.capabilities.sandboxed
      : undefined;
  }

  /**
   * Browser spec §8.7: a warning on `browser.enabled` while the setting is on and this setup can't run the browser
   * (rootless Docker, or a server running as root). Saving it on stays allowed; a failed check is no issue.
   */
  private async browserSupportIssue(doc: ConfigDoc, runner: unknown): Promise<ProfileIssue | null> {
    const b = doc.yaml.browser;
    const on = b !== null && typeof b === "object" && (b as { enabled?: unknown }).enabled === true;
    if (!on || !this.d.browserSupport) return null;
    const s = await this.d
      .browserSupport(typeof runner === "string" ? runner : undefined)
      .catch(() => ({ ok: true }) as const);
    if (s.ok) return null;
    return {
      severity: "warning",
      file: "agent.yaml",
      path: "browser.enabled",
      message: browserUnsupportedMessage(s.reason, s.runner),
    };
  }

  /** T-11 spec §4: a warning on `docker.enabled` while the setting is on and this host has no Sysbox (it starts without Docker inside). */
  private dockerSupportIssue(
    doc: ConfigDoc,
    sysbox: SysboxSupport,
    sandboxed: boolean | undefined,
  ): ProfileIssue | null {
    const d = doc.yaml.docker;
    const on = d !== null && typeof d === "object" && (d as { enabled?: unknown }).enabled === true;
    // Q6: an agent outside a sandbox ignores the setting (it reaches its machine's Docker); only a sandboxed one has a
    // Sysbox problem.
    if (!on || sysbox !== "absent" || sandboxed === false) return null;
    return {
      severity: "warning",
      file: "agent.yaml",
      path: "docker.enabled",
      message: "This host has no Sysbox; it starts without Docker inside.",
    };
  }

  /**
   * Browser spec §9, §10: an issue on `browser.proxy.password` when the secret it names has a value tinyproxy can't
   * take (`proxyPasswordProblem`); null otherwise (no proxy password, no such secret, or a fine value). Never the value.
   */
  private async proxyPasswordIssue(doc: ConfigDoc, message: string): Promise<ProfileIssue | null> {
    const key = proxyPasswordKey(doc);
    if (key === undefined || !this.d.secretValue) return null;
    const value = await this.d.secretValue(key).catch(() => undefined);
    if (value === undefined || !proxyPasswordProblem(value)) return null;
    return { severity: "error", file: "agent.yaml", path: "browser.proxy.password", message };
  }

  private async rowByRef(ref: string, viewer: Viewer): Promise<AgentRecord> {
    const row = await agentRowByRef(this.d.db, ref, viewer);
    if (!row) throw new ApiError(404, "agent_not_found", "No agent at this ref");
    return row;
  }

  /** The actor is the human the agent reports to (a Chief of Staff's owner). */
  private async isOwner(row: AgentRecord, actor: Actor): Promise<boolean> {
    if (actor.kind !== "human") return false;
    const owner = await principalById(this.d.db, row.reportsTo);
    return owner?.kind === "human" && owner.ref === actor.ref;
  }

  /** A spawned agent's spawner (its credential comes from there, spec §9); undefined for a persistent one. */
  private async spawnerOf(row: AgentRecord): Promise<AgentRecord | undefined> {
    if (row.kind !== "ephemeral") return undefined;
    // The spawner of a row the caller already found: the system's read of an id the row holds.
    const [s] = await agentRecords(this.d.db, SYSTEM, eq(schema.agents.id, row.reportsTo));
    return s;
  }

  /** The effective config, or null when it doesn't resolve (an invalid config, no credential). */
  private async effectiveOrNull(row: AgentRecord): Promise<Effective | null> {
    try {
      return await this.d.resolver.effective(row, await this.spawnerOf(row));
    } catch (err) {
      if (err instanceof AgentStartError) return null;
      throw err;
    }
  }

  /** `db`: a caller's transaction whose writes the check must see (a form's new secret, spec §9.6). */
  private refs(use: "read" | "write", db: Exec = this.d.db) {
    return configRefs(db, this.d.kits, use);
  }

  /**
   * `GET /api/agents/:ref/config`: the files, their issues, the resolved run settings, the restart status and the
   * change lines behind it (secret-safe `describeChanges` lines).
   */
  async getConfig(ref: string, viewer: Viewer): Promise<AgentConfigResponse> {
    return (await this.getConfigAndSecrets(ref, viewer)).config;
  }

  /** `getConfig` plus the effective `secrets` map (ENV name -> key) from the same resolution: one read, one effective config. */
  async getConfigAndSecrets(
    ref: string,
    viewer: Viewer,
  ): Promise<{ config: AgentConfigResponse; secrets: Record<string, string> }> {
    const row = await this.rowByRef(ref, viewer);
    this.assertHasConfig(row);
    const files = await this.d.store.read(ref);
    const bundledSkills = await this.d.store.bundledSkills(ref);
    const identity = await this.identityOf(row);
    const spawnedFrom = await this.spawnedFrom(row);
    const parsed = this.d.store.parse(files);
    if ("issues" in parsed)
      return {
        config: {
          files,
          issues: parsed.issues,
          effective: null,
          ...(await this.status(row, null)),
          bundledSkills,
          capabilities: null,
          identity,
          spawnedFrom,
          host: { sysbox: await this.d.sysbox(), defaultImage: this.d.defaultImage },
        },
        secrets: {},
      };
    // Hand edits aren't validated at write: they show here as issues (spec §10.2).
    const efforts = await effortLookupFor(this.d.harnesses, parsed.doc);
    const issues = validateConfigWrite({
      ...(efforts ? { efforts } : {}),
      target: "agent",
      persistent: row.kind === "persistent",
      before: parsed.doc,
      after: parsed.doc,
      actor: VIEWER,
      handle: row.handle,
      refs: await this.refs("read"),
      localKits: new Set(),
      runners: this.d.runners,
    });
    const current = await this.effectiveOrNull(row);
    // One read of the host's Sysbox for the whole response (the warning and `host`).
    const sysbox = await this.d.sysbox();
    // What the agent's harness can't run in the effective config (Codex's MCP headers): errors, like the start's.
    const harnessIssues = current
      ? (this.d.harnesses?.get(current.config.harness).configIssues?.({
          mcpServers: current.capabilities.mcpServers,
          env: current.capabilities.env,
        }) ?? [])
      : [];
    // A server left out because a secret granted in another layer reaches it (a kit's header, say): the per-file
    // validators only see their own file, so the effective config is checked here, once, for any harness.
    const seen = new Set([...issues, ...harnessIssues].map((x) => `${x.file}\u0000${x.path}`));
    const secretNames = new Set(
      (current?.capabilities.env ?? []).filter((e) => e.value.kind === "secret").map((e) => e.key),
    );
    const refusedIssues: typeof issues = [];
    for (const { key: name, value: server } of current?.capabilities.mcpServers ?? []) {
      if (name === "brownie") continue; // replaced by the built-in entry on every start
      const plan = planMcpSecrets(server, secretNames);
      if (plan.kind !== "refused") continue;
      const path = redactOutput(["mcpServers", name, ...plan.path].join("."));
      if (seen.has(`mcp.json\u0000${path}`)) continue;
      refusedIssues.push({
        severity: "warning",
        file: "mcp.json",
        path,
        message: MCP_SECRET_MSG[plan.reason],
      });
    }
    // A secret rotated to a value the proxy can't take since the save: the next browser start fails (spec §10).
    const proxyIssue = await this.proxyPasswordIssue(parsed.doc, PROXY_PASSWORD_REFUSED);
    const runner = current?.config.runner ?? parsed.doc.yaml.runner;
    const supportIssue = await this.browserSupportIssue(parsed.doc, runner);
    const dockerIssue = this.dockerSupportIssue(parsed.doc, sysbox, this.sandboxedOf(runner));
    const config: AgentConfigResponse = {
      files,
      issues: [
        ...issues,
        ...harnessIssues,
        ...refusedIssues,
        ...(proxyIssue ? [proxyIssue] : []),
        ...(supportIssue ? [supportIssue] : []),
        ...(dockerIssue ? [dockerIssue] : []),
      ],
      effective: current
        ? {
            values: {
              ...(current.config.model ? { model: current.config.model } : {}),
              ...(current.config.effort ? { effort: current.config.effort } : {}),
              image: current.config.image,
              warmWindowMinutes: current.config.warmWindowMinutes,
              credential: current.config.credential,
              runner: runnerView(this.d.runners, current.config.runner),
            },
            sources: current.sources,
          }
        : null,
      ...(await this.status(row, current)),
      bundledSkills,
      capabilities: await this.view(row),
      identity,
      spawnedFrom,
      host: { sysbox, defaultImage: this.d.defaultImage },
    };
    return { config, secrets: current?.config.secrets ?? {} };
  }

  /** The profile a spawned agent was copied from, as its `spawned` event recorded; null for a persistent agent. */
  private async spawnedFrom(row: AgentRecord): Promise<string | null> {
    if (row.kind !== "ephemeral") return null;
    const [e] = await this.d.db
      .select({ payload: schema.sessionEvents.payload })
      .from(schema.sessionEvents)
      .where(
        and(eq(schema.sessionEvents.agentId, row.id), eq(schema.sessionEvents.type, "spawned")),
      )
      .orderBy(asc(schema.sessionEvents.seq))
      .limit(1);
    const profile = (e?.payload as { profile?: unknown } | undefined)?.profile;
    return typeof profile === "string" ? profile : null;
  }

  /** The identity fields Configure edits, with their version, from one read of the row. */
  private async identityOf(row: AgentRecord): Promise<AgentConfigResponse["identity"]> {
    const manager = await principalById(this.d.db, row.reportsTo);
    // The FK makes a miss impossible.
    if (!manager) throw new Error(`agent ${row.id} reports to unknown principal ${row.reportsTo}`);
    return {
      values: {
        displayName: row.displayName,
        handle: row.handle,
        description: row.description,
        reportsTo: { kind: manager.kind, ref: manager.ref, handle: manager.handle },
        color: row.color,
      },
      version: identityVersion(row),
    };
  }

  /**
   * The effective view with sources (spec §7.2, §13.3). Built apart from `effective`, so a missing or invalid kit is
   * marked rather than failing it (Review Focus 3). Secrets by key and display name, never values.
   */
  private async view(row: AgentRecord): Promise<CapabilityView | null> {
    const v = await this.d.resolver.viewOf(row);
    return v ? capabilityView(v.capabilities, v.kits, await secretDisplayNames(this.d.db)) : null;
  }

  /**
   * "restarting": a restart is pending (a Brownie write asked for it); its changes are the lines the restart applies,
   * as the runtime holds them. "next_start": a process runs on an effective config that differs from the current one
   * (a hand edit on the host, which never requests a restart); its changes are `describeChanges(started, current)`.
   * No status, no changes.
   */
  private async status(
    row: AgentRecord,
    current: Effective | null,
  ): Promise<Pick<AgentConfigResponse, "status" | "changes">> {
    const none = { status: null, changes: [] };
    const rt = await this.d.runtimes.get(row.id);
    if (!rt) return none;
    const live = rt.live();
    if (live.restartPending) return { status: "restarting", changes: live.restartChanges };
    const started = this.d.runtimes.startedOf(row.id);
    if (rt.hasProcess() && started && current && effectiveHash(current) !== effectiveHash(started))
      return { status: "next_start", changes: describeChanges(started, current) };
    return none;
  }

  /** A session has no config of its own: it runs on its parent's (spec §5), so there is nothing to read or write. */
  private assertHasConfig(row: AgentRecord) {
    if (row.kind === "session")
      throw new ApiError(
        409,
        "session_config",
        "A session has no configuration of its own; it uses its parent's.",
      );
  }

  /**
   * A spawned agent's settings are fixed (spec §9): it is terminated, never configured. An archived agent is unarchived
   * first: every write path (Configure, `update_agent`, `write_agent_file`) passes here.
   */
  private assertConfigurable(row: AgentRecord) {
    this.assertHasConfig(row);
    if (row.kind === "ephemeral")
      throw new ApiError(
        409,
        "ephemeral_agent",
        "Spawned agents can't be edited; terminate it instead.",
      );
    if (row.archivedAt)
      throw new ApiError(409, "agent_archived", `Unarchive @${row.handle} to change it.`, {
        agent: row.ref,
      });
  }

  /**
   * The org tool's file write: under the agent's lock, `checkFiles` then `writeFiles`, all or none.
   */
  async save(
    ref: string,
    changes: ConfigChangesInput,
    actor: Actor,
    opts: {
      /** The human path's local-risk acknowledgement (spec §13.1), from `write_agent_file`. */
      acknowledgedRisk?: string;
    } = {},
  ): Promise<FilesSaved> {
    const row = await this.rowByRef(ref, await viewerOfActor(this.d.db, actor));
    this.assertConfigurable(row);
    // A Chief of Staff's `secrets:` stays built in here: only a form's answer (`grantingSecrets`) grants it one.
    // The workspace lock is the owner's (a config write only ever sees an owner, so this is `ref`).
    return this.d.lock.run(await ownerRef(this.d.db, row), async () =>
      this.writeFiles(await this.checkFiles(row, changes, actor, opts.acknowledgedRisk), actor),
    );
  }

  /**
   * Chief of Staff spec §9.6 step 3: `fn` runs holding the config lock of every agent in `refs` (taken in sorted order,
   * so two of these can't deadlock), and is handed `grantSecret` for those agents. `fn` is where the caller's
   * transaction begins and commits. When `fn` throws (a refused grant, a failed write, a failed commit), every
   * agent.yaml a grant wrote is put back as it was before the error leaves here. When it resolves, each written grant
   * goes through `ConfigChanges.configSaved` (the change lines, notice and idle restart), still under the locks.
   */
  async grantingSecrets<T>(
    refs: string[],
    fn: (grantSecret: SecretGrant) => Promise<T>,
  ): Promise<T> {
    const held = [...new Set(refs)].sort();
    const written: WrittenGrant[] = [];
    const grantSecret: SecretGrant = async (tx, agentRef, env, key, o) => {
      if (!held.includes(agentRef)) throw new Error(`grantSecret: @${agentRef}'s lock isn't held`);
      const w = await this.grantSecret(tx, agentRef, env, key, o);
      if (w) written.push(w);
      return w !== null;
    };
    const run = async (): Promise<T> => {
      let out: T;
      try {
        out = await fn(grantSecret);
      } catch (err) {
        for (const w of [...written].reverse()) await this.restoreGrant(w);
        throw err;
      }
      for (const w of written) await this.grantSaved(w);
      return out;
    };
    const locked = held.reduceRight<() => Promise<T>>(
      (inner, ref) => () => this.d.lock.run(ref, inner),
      run,
    );
    return locked();
  }

  /**
   * Spec §5.3: turns capability `c` on in `ref`'s agent.yaml, as the human actor `set` is given. `fn` runs holding the
   * agent's config lock and is handed `set`, which writes `<c>.enabled: true` through the normal checks and returns
   * false, writing nothing, when the setting is already on. `fn` is where the caller's transaction begins and commits;
   * when it throws, the file is put back as it was. When it resolves, a written change goes through `configSaved`
   * (the change line, notice and the agent's waking restart: `requestedBy` is its own ref), still under the lock.
   */
  async settingCapability<T>(
    ref: string,
    c: AccessCapability,
    fn: (
      set: (tx: Exec, o: { actor: HumanActor; requestedBy: string }) => Promise<boolean>,
    ) => Promise<T>,
    /** Runs once `fn` succeeded, before the change is applied (its event, notice and restart). Must not throw. */
    committed?: (out: T) => Promise<void>,
  ): Promise<T> {
    const written: WrittenGrant[] = [];
    const set = async (tx: Exec, o: { actor: HumanActor; requestedBy: string }) => {
      const w = await this.setCapability(tx, ref, c, o);
      if (w) written.push(w);
      return w !== null;
    };
    return this.d.lock.run(ref, async () => {
      let out: T;
      try {
        out = await fn(set);
      } catch (err) {
        for (const w of [...written].reverse()) await this.restoreGrant(w);
        throw err;
      }
      await committed?.(out);
      for (const w of written) await this.grantSaved(w);
      return out;
    });
  }

  /** One capability turned on (the caller holds `agentRef`'s config lock); null, writing nothing, when it is on already. */
  private async setCapability(
    tx: Exec,
    agentRef: string,
    c: AccessCapability,
    o: { actor: HumanActor; requestedBy: string },
  ): Promise<WrittenGrant | null> {
    const row = await this.rowByRef(agentRef, await viewerOfActor(this.d.db, o.actor));
    this.assertConfigurable(row);
    const current = await this.d.store.read(agentRef);
    const before = this.d.store.parse(current);
    const was = await this.effectiveOrNull(row);
    const content = setCapabilityInYaml(current["agent.yaml"].content ?? "", c, true);
    if (content === null)
      throw new ApiError(
        409,
        "config_needs_repair",
        `The agent.yaml of @${row.handle} doesn't parse. Fix it, then approve again.`,
      );
    if (content === current["agent.yaml"].content) return null;
    const plan = await this.checkFiles(
      row,
      { "agent.yaml": { content, baseHash: current["agent.yaml"].hash } },
      o.actor,
      undefined,
      false,
      tx,
    );
    const files = await this.d.store.write(agentRef, plan.changes);
    return {
      row,
      actor: o.actor,
      previous: current["agent.yaml"].content,
      writtenHash: files["agent.yaml"].hash,
      was,
      wasDoc: "issues" in before ? null : before.doc,
      requestedBy: o.requestedBy,
    };
  }

  /**
   * One grant (the caller holds `agentRef`'s config lock): `secrets: { <env>: <key> }` in its agent.yaml, written as
   * the human `actor` through the normal checks, with the form path's leave to touch a Chief of Staff's `secrets`.
   * References are read in `tx`, so a secret created there counts. Null, writing nothing, when `env` already maps to
   * `key`.
   */
  private async grantSecret(
    tx: Exec,
    agentRef: string,
    env: string,
    key: string,
    o: { formGrant: true; actor: Extract<Actor, { kind: "human" }> },
  ): Promise<WrittenGrant | null> {
    const row = await this.rowByRef(agentRef, await viewerOfActor(this.d.db, o.actor));
    this.assertConfigurable(row);
    const current = await this.d.store.read(agentRef);
    const before = this.d.store.parse(current);
    if (!("issues" in before)) {
      const granted = before.yaml.secrets;
      if (Object.hasOwn(granted, env) && granted[env] === key) return null;
    }
    const was = await this.effectiveOrNull(row);
    const content = grantInYaml(current["agent.yaml"].content ?? "", env, key);
    if (content === null)
      throw new ApiError(
        409,
        "config_needs_repair",
        `The agent.yaml of @${row.handle} doesn't parse. Fix it, then answer again.`,
      );
    const plan = await this.checkFiles(
      row,
      { "agent.yaml": { content, baseHash: current["agent.yaml"].hash } },
      o.actor,
      undefined,
      o.formGrant,
      tx,
    );
    const files = await this.d.store.write(agentRef, plan.changes);
    return {
      row,
      actor: o.actor,
      previous: current["agent.yaml"].content,
      writtenHash: files["agent.yaml"].hash,
      was,
      wasDoc: "issues" in before ? null : before.doc,
    };
  }

  /** A grant's agent.yaml back as it was (the caller's transaction failed). A failure is logged: the error stands. */
  private async restoreGrant(w: WrittenGrant): Promise<void> {
    try {
      await this.d.store.write(w.row.ref, {
        "agent.yaml": { content: w.previous ?? "", baseHash: w.writtenHash },
      });
    } catch (err) {
      this.d.log.error(
        { err, agent: w.row.handle },
        "restoring agent.yaml after a failed form answer failed",
      );
    }
  }

  /** A committed grant through `configSaved`, as a save's write goes. A failure is logged: the answer stands. */
  private async grantSaved(w: WrittenGrant): Promise<void> {
    try {
      const now = await this.effectiveOrNull(w.row);
      let after: ConfigDoc | null = null;
      if (!w.was || !now) {
        const r = this.d.store.parse(await this.d.store.read(w.row.ref));
        after = "issues" in r ? null : r.doc;
      }
      await this.d.configChanges.configSaved(w.row, w.actor, w.was, now, {
        docs: { before: w.wasDoc, after },
        ...(w.requestedBy ? { requestedBy: w.requestedBy } : {}),
      });
    } catch (err) {
      this.d.log.error({ err, agent: w.row.handle }, "applying a form's secret grant failed");
    }
  }

  /**
   * `PUT /api/agents/:ref/configure` (spec §13.3a): identity, files and projects in one save. Under the agent's config
   * lock, every check runs before any write: the identity version, the identity rules (`AgentService.planUpdate`:
   * fields, the manager, no cycle, the handle free) and the files (`checkFiles`). Then the projects are saved, as one
   * step whose failure is the save's, and the identity rules and files, if any, are checked again. Then the files are
   * written, then the identity row in its transaction. Once the projects are saved the answer is 200, with `failed: "rest"` when
   * nothing after them saved. Once the files are written only the identity write can fail, and that is a 200 with
   * `failed: "identity"` (the files are the new baseline). The event, notice and restart cover exactly what saved.
   */
  async configure(
    ref: string,
    body: ConfigureAgentBody,
    actor: Actor,
    warnings: string[] = [],
  ): Promise<ConfigureAgentResponse> {
    const identity = body.identity
      ? (({ version, ...fields }) => ({ fields, version }))(body.identity)
      : undefined;
    const { files, projects, acknowledgedRisk } = body;
    return this.configureAt(ref, { identity, files, projects, acknowledgedRisk }, actor, warnings);
  }

  /**
   * The `update_agent` org tool's identity write: `configure` with identity only, its version read under the lock (an
   * agent re-reads nothing between its call and the save), so it shares the checks and the restart set.
   */
  async configureIdentity(
    ref: string,
    fields: IdentityChanges,
    actor: Actor,
    warnings: string[] = [],
  ): Promise<ConfigureAgentResponse> {
    return this.configureAt(ref, { identity: { fields, version: null } }, actor, warnings);
  }

  private async configureAt(
    ref: string,
    parts: {
      /** `version: null`: whatever the row holds under the lock. */
      identity?: { fields: IdentityChanges; version: string | null } | undefined;
      files?: ConfigChangesInput | undefined;
      projects?: ProjectChange | undefined;
      acknowledgedRisk?: string | undefined;
    },
    actor: Actor,
    warnings: string[],
  ): Promise<ConfigureAgentResponse> {
    const { identity, files, acknowledgedRisk } = parts;
    const change =
      parts.projects && parts.projects.add.length + parts.projects.remove.length > 0
        ? parts.projects
        : undefined;
    const viewer = await viewerOfActor(this.d.db, actor);
    const stale = await this.rowByRef(ref, viewer);
    this.assertConfigurable(stale);
    const owner = await ownerRef(this.d.db, stale);
    const done = await this.d.lock.run(owner, async (): Promise<ConfigureDone> => {
      // Read under the lock: the version is checked against the row as it is now.
      const row = await this.rowByRef(ref, viewer);
      this.assertConfigurable(row);
      if (identity && identity.version !== null && identity.version !== identityVersion(row))
        throw new ApiError(409, "config_stale", CONFIG_STALE);
      const check = async (of: AgentRecord, found: string[]) => ({
        plan: identity
          ? await this.d.agents.planUpdate(ref, identity.fields, actor, found)
          : undefined,
        filePlan:
          files && Object.keys(files).length
            ? await this.checkFiles(of, files, actor, acknowledgedRisk)
            : undefined,
        actor,
        viewer,
      });
      const save = await check(row, warnings);
      if (!change) return { ...(await this.saveParts(row, save, false)), row };

      // Read before the projects: the answer carries an agent even if no later read succeeds.
      const summary = await this.d.agents.summary(ref, viewer);
      const changed = await this.d.projects.changeForAgent(actor, row.id, change);
      const kept = { row, withProjects: { summary, changed } };
      // Projects alone: nothing is left to save, so nothing is left to check.
      if (!save.plan && !save.filePlan) return { ...kept, identitySaved: false };
      try {
        // The wait can be long and other agents' saves don't take this lock: everything is checked again.
        const now = await this.rowByRef(ref, viewer);
        this.assertConfigurable(now);
        const found: string[] = [];
        const again = await check(now, found);
        warnings.push(...found.filter((w) => !warnings.includes(w)));
        return { ...kept, ...(await this.saveParts(now, again, true)) };
      } catch (err) {
        this.d.log.error(
          { err, agent: row.handle },
          "configure: the rest not saved after the projects",
        );
        return { ...kept, identitySaved: false, restFailed: true };
      }
    });
    // After the lock: the refresh, peer events and restart requests go through the runtimes. The writes are
    // committed, so a failure here is logged and the save still stands (like the identity-failure path).
    let after: Awaited<ReturnType<UpdatePlan["after"]>> | undefined;
    if (done.identitySaved && done.plan) {
      try {
        after = await done.plan.after(
          done.saved?.restartChecked ? { files: this.d.configChanges.currentOf(done.row.id) } : {},
        );
      } catch (err) {
        this.d.log.error({ err, agent: done.row.handle }, "configure: after the save failed");
      }
    }
    // The deferred file check runs after the identity write, read against both committed writes. When the identity
    // asked for the agent's restart it carried the check (above); otherwise (a colour alone, a failed identity write)
    // it is made here. Either way it joins the one pending restart and gives it the file lines.
    if (identity && done.saved?.restartChecked && !after?.restart.filesChecked)
      try {
        await this.d.configChanges.checkRestart(done.row, actor);
      } catch (err) {
        this.d.log.error({ err, agent: done.row.handle }, "configure: the restart check failed");
      }
    const filesRestart = Boolean(done.saved?.changes.length || done.saved?.restartChecked);
    const summary = async () => {
      try {
        return await this.d.agents.summary(ref, viewer);
      } catch (err) {
        if (!done.withProjects) throw err;
        this.d.log.error({ err, agent: done.row.handle }, "configure: reading the agent failed");
        return done.withProjects.summary;
      }
    };
    // Always the spec copy: the cause is logged above, never sent.
    const failed: Pick<ConfigureAgentResponse, "failed" | "message"> = done.restFailed
      ? { failed: "rest", message: REST_NOT_SAVED }
      : identity && !done.identitySaved
        ? { failed: "identity", message: IDENTITY_NOT_SAVED }
        : {};
    return {
      agent: after?.agent ?? (await summary()),
      ...(done.saved ? { files: done.saved.files } : {}),
      ...(done.identity ? { identity: done.identity } : {}),
      ...(done.withProjects?.changed ? { projects: done.withProjects.changed } : {}),
      saved: {
        projects: change !== undefined,
        identity: done.identitySaved,
        files: done.saved !== undefined,
      },
      ...failed,
      restart: {
        self: Boolean(after?.restart.self) || filesRestart,
        reports: after?.restart.reports ?? 0,
      },
    };
  }

  /**
   * Writes a save's checked files, then its identity; the caller holds the agent's lock. Throws when nothing is known
   * to be saved, or, without projects, when the identity can't be read back. `projectsSaved`: the save's projects are
   * in already.
   */
  private async saveParts(
    row: AgentRecord,
    {
      plan,
      filePlan,
      actor,
      viewer,
    }: {
      plan: UpdatePlan | undefined;
      filePlan: FilePlan | undefined;
      actor: Actor;
      viewer: Viewer;
    },
    projectsSaved: boolean,
  ): Promise<PartsSaved> {
    // With an identity write the file's restart check is deferred until after it: a restart begun here could start the
    // agent again before the identity row is written.
    const saved = filePlan ? await this.writeFiles(filePlan, actor, Boolean(plan)) : undefined;
    if (!plan) return { saved, identitySaved: false };
    try {
      await this.d.agents.writePlan(plan);
    } catch (err) {
      // No files either: the error stands. Otherwise the files stand and only identity stays dirty.
      if (!saved) throw err;
      this.d.log.error({ err, agent: row.handle }, "configure: identity not saved after the files");
      return { saved, identitySaved: false, plan };
    }
    // Read back under the lock: the version a following configure sends, with no refetch between.
    try {
      const identity = await this.identityOf(await this.rowByRef(row.ref, viewer));
      return { saved, identitySaved: true, plan, identity };
    } catch (err) {
      if (!projectsSaved) throw err;
      this.d.log.error({ err, agent: row.handle }, "configure: reading the identity back failed");
      return { saved, identitySaved: true, plan };
    }
  }

  /**
   * The file half of a save, no writes; the caller holds the agent's lock. Every base hash is checked, and the files
   * as they would be are parsed and validated (spec §10.2).
   */
  private async checkFiles(
    row: AgentRecord,
    changes: ConfigChangesInput,
    actor: Actor,
    acknowledgedRisk?: string,
    formGrant = false,
    /** Where references are read: a caller's transaction (a form grant), else the pool. */
    refsDb: Exec = this.d.db,
  ): Promise<FilePlan> {
    const ref = row.ref;
    const current = await this.d.store.read(ref);
    const entries = Object.entries(changes) as [
      AgentConfigFile,
      { content: string; baseHash: string | null },
    ][];
    if (entries.some(([f, c]) => c.baseHash !== current[f].hash))
      throw new ApiError(409, "config_stale", CONFIG_STALE);

    const before = this.d.store.parse(current);
    // The agent policy diffs against what is there now: with files that don't parse, a removed deny rule or hook
    // would be invisible, so only a human repairs them.
    if (!actsAsHuman(actor) && "issues" in before)
      throw new ApiError(
        409,
        "config_needs_human",
        `The configuration of @${row.handle} is invalid. Only a human can repair it.`,
      );
    const next = { ...current };
    for (const [f, c] of entries) next[f] = { content: c.content, hash: null };
    // The harness is fixed for every actor, ahead of the schema: a removed key would only read as missing.
    const fixed = changes["agent.yaml"]
      ? harnessChangeIssue(
          "agent.yaml",
          current["agent.yaml"].content,
          changes["agent.yaml"].content,
        )
      : null;
    if (fixed) throw invalid([fixed]);
    const after = this.d.store.parse(next);
    if ("issues" in after) throw invalid(after.issues);
    const beforeDoc = "issues" in before ? null : before.doc;
    if (row.chiefOfStaff)
      assertChiefUnlocked(current, changes, this.agentYamlDoc(current), after.doc, {
        formGrant,
        ownerMoves: await this.isOwner(row, actor),
        sandboxedOf: (runner) => this.sandboxedOf(runner),
      });
    // An agent may not add a kit an agent or profile outside a sandbox carries (Or §18a item 3); kits already listed
    // don't count.
    const hadKits = new Set(strs(beforeDoc?.yaml.kits));
    const localKits = !actsAsHuman(actor)
      ? await this.d.kits.locallyCarried(strs(after.doc.yaml.kits).filter((k) => !hadKits.has(k)))
      : new Set<string>();
    const persona = changes["persona.md"]?.content;
    const efforts = await effortLookupFor(this.d.harnesses, after.doc);
    const issues = validateConfigWrite({
      ...(efforts ? { efforts } : {}),
      target: "agent",
      persistent: true,
      before: beforeDoc,
      // From agent.yaml alone: the runner stays fixed while another file (or a stray key) doesn't parse.
      beforeRunner: storedRunner(current["agent.yaml"].content),
      after: after.doc,
      ...(persona !== undefined ? { afterPersona: persona } : {}),
      actor,
      handle: row.handle,
      // Fails closed: an owner that can't be resolved can't use a Google sign-in.
      ownerId: (await owningUserId(this.d.db, row)) ?? null,
      refs: await this.refs("write", refsDb),
      localKits,
      runners: this.d.runners,
      acknowledgedRisk,
    }).filter((i) => i.severity === "error");
    // Spec §8.7: a changed Browser setting's proxy password is resolved now, so a value the proxy can't take is refused
    // at save on that field. An unrelated save isn't refused for a secret rotated since (getConfig shows that one).
    if (
      !issues.length &&
      canonicalJson(beforeDoc?.yaml.browser ?? null) !==
        canonicalJson(after.doc.yaml.browser ?? null)
    ) {
      const p = await this.proxyPasswordIssue(after.doc, BROWSER_PROXY_MSG.passwordValue);
      if (p) issues.push(p);
    }
    if (issues.length) throw invalid(issues);
    return { row, changes };
  }

  /** The doc `agent.yaml` alone parses to, or null when it doesn't (whatever the other files are). */
  private agentYamlDoc(current: AgentConfigFiles): ConfigDoc | null {
    const alone = { ...current };
    for (const f of Object.keys(alone) as AgentConfigFile[])
      if (f !== "agent.yaml") alone[f] = { content: null, hash: null };
    const r = this.d.store.parse(alone);
    return "issues" in r ? null : r.doc;
  }

  /**
   * Writes checked files (the caller holds the lock), all or none. A change to the effective config then goes through
   * `ConfigChanges.configSaved` (event, notice, restart when idle).
   */
  private async writeFiles(
    { row, changes }: FilePlan,
    actor: Actor,
    deferRestart = false,
  ): Promise<FilesSaved> {
    const docOf = async () => {
      const r = this.d.store.parse(await this.d.store.read(row.ref));
      return "issues" in r ? null : r.doc;
    };
    const was = await this.effectiveOrNull(row);
    const wasDoc = await docOf();
    const files = await this.d.store.write(row.ref, changes);
    const now = await this.effectiveOrNull(row);
    // A config that doesn't resolve (no credential anywhere) has nothing to restart into: the next start fails closed.
    // It is still a write, so it goes through `configSaved`, which records every save (from the parsed files when a
    // side doesn't resolve).
    const applied = await this.d.configChanges.configSaved(row, actor, was, now, {
      deferRestart,
      docs: { before: wasDoc, after: was && now ? null : await docOf() },
    });
    return { files, ...applied };
  }
}

/** The human a write is made as. */
export type HumanActor = Extract<Actor, { kind: "human" }>;

/** A form grant (spec §9.6 step 3): true when it wrote agent.yaml, false when `env` already mapped to `key`. */
export type SecretGrant = (
  tx: Exec,
  agentRef: string,
  env: string,
  key: string,
  o: { formGrant: true; actor: Extract<Actor, { kind: "human" }> },
) => Promise<boolean>;

/** A grant written to agent.yaml: what restores it, and what `configSaved` compares once it has committed. */
type WrittenGrant = {
  row: AgentRecord;
  actor: Actor;
  previous: string | null;
  writtenHash: string | null;
  was: Effective | null;
  wasDoc: ConfigDoc | null;
  /** An approved access request's requester (spec §5.3). */
  requestedBy?: string;
};

/**
 * `text` (agent.yaml) with `secrets.<env>` set to `key`, through the YAML Document so comments, key order and every
 * other key survive; null when it doesn't parse to a mapping (or a `secrets` that isn't one).
 */
export function grantInYaml(text: string, env: string, key: string): string | null {
  const doc = parseDocument(text) as unknown as Document;
  if (doc.errors.length) return null;
  if (doc.contents === null) doc.contents = doc.createNode({});
  const map = doc.contents;
  if (!isMap(map)) return null;
  const secrets = map.get("secrets", true);
  if (secrets === undefined || secrets === null)
    map.set("secrets", doc.createNode(new Map([[env, key]])));
  else if (isMap(secrets)) secrets.set(env, key);
  else return null;
  return doc.toString({ lineWidth: 0 });
}

/**
 * `text` (agent.yaml) with `<c>.enabled` set to `on`, through the YAML Document so comments, key order and every other
 * key survive; the text unchanged when it is that already; null when it doesn't parse to a mapping (or a `<c>` that
 * isn't one).
 */
export function setCapabilityInYaml(text: string, c: AccessCapability, on: boolean): string | null {
  const doc = parseDocument(text) as unknown as Document;
  if (doc.errors.length) return null;
  if (doc.contents === null) doc.contents = doc.createNode({});
  const map = doc.contents;
  if (!isMap(map)) return null;
  const section = map.get(c, true);
  if (section === undefined || section === null) map.set(c, doc.createNode({ enabled: on }));
  else if (isMap(section)) {
    if (section.get("enabled") === on) return text;
    section.set("enabled", on);
  } else return null;
  return doc.toString({ lineWidth: 0 });
}

/** What a Chief of Staff's `agent.yaml` lets change (spec §3.4); every other key, and every other file, is built in. */
const CHIEF_YAML_KEYS = new Set(["model", "effort", "credential", "kits"]);
const CHIEF_LOCKED_FILES = [
  "settings.json",
  "codex.toml",
  "antigravity.json",
  "mcp.json",
  "persona.md",
] as const;

/**
 * A Chief of Staff's config locks, whoever the actor is. Refuses a changed locked file or `agent.yaml` key with
 * "A Chief of Staff's <file or key> is built in." Allowed: the unlocked keys, a `secrets` grant from the form path
 * (`formGrant`), `runner` to a sandboxed runner when the actor is the owner (`ownerMoves`; a move to one that isn't is
 * refused with `CHIEF_SANDBOXED_ONLY`), and a repair of a config that
 * doesn't parse by the owner.
 */
function assertChiefUnlocked(
  current: AgentConfigFiles,
  changes: ConfigChangesInput,
  before: ConfigDoc | null,
  after: ConfigDoc,
  o: {
    formGrant: boolean;
    ownerMoves: boolean;
    /** The `sandboxed` capability of the runner a value names; undefined when it names no live runner. */
    sandboxedOf: (runner: unknown) => boolean | undefined;
  },
) {
  for (const f of CHIEF_LOCKED_FILES) {
    const c = changes[f];
    if (c && c.content !== current[f].content) throw builtIn(f);
  }
  // An agent.yaml that doesn't parse leaves nothing to diff against, so every key would read as changed; the owner (not
  // the Chief itself, which never gets here, nor another human) may repair it, and the result still parsed. Another
  // file that doesn't parse (a broken mcp.json) is no such case: agent.yaml's locked keys still diff.
  if (!before && o.ownerMoves) return;
  const was = before?.yaml ?? {};
  const now = after.yaml;
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (canonicalJson(was[key] ?? null) === canonicalJson(now[key] ?? null)) continue;
    if (CHIEF_YAML_KEYS.has(key)) continue;
    if (key === "secrets" && o.formGrant) continue;
    // Runners spec §6.3: the owner may move it, only ever onto a sandboxed runner.
    if (key === "runner" && o.ownerMoves) {
      if (o.sandboxedOf(now[key]) !== true)
        throw new ApiError(409, "built_in", CHIEF_SANDBOXED_ONLY);
      continue;
    }
    throw builtIn(key);
  }
}

const builtIn = (what: string) => new ApiError(409, "built_in", chiefBuiltIn(what));

/** The secret key `browser.proxy.password` names in a doc's yaml, read leniently; undefined when none. */
function proxyPasswordKey(doc: ConfigDoc): string | undefined {
  const b = doc.yaml.browser;
  const p = b && typeof b === "object" ? (b as { proxy?: unknown }).proxy : undefined;
  const pw = p && typeof p === "object" ? (p as { password?: unknown }).password : undefined;
  return typeof pw === "string" ? pw : undefined;
}

const invalid = (issues: ProfileIssue[]) =>
  new ApiError(400, "config_invalid", "The configuration has errors.", { issues });
