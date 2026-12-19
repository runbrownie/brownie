import { createHash } from "node:crypto";
import {
  type AgentYaml,
  agentText,
  type Capabilities,
  type CapabilityViewKit,
  type ConfigDoc,
  canonicalJson,
  type Entry,
  type HarnessId,
  isReservedEnvName,
  type Layer,
  type Library,
  resolveCapabilities,
} from "@brownie/shared";
import { ApiError } from "../errors.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { parseYaml } from "../profiles/parse.ts";
import { redactOutput } from "../redact.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";

/**
 * The kit layers for a view (Configure, a profile's page): `names` in order, a missing or invalid kit marked
 * `missing: "kit"` and skipped instead of thrown (Review Focus 3: Configure never crashes on one).
 */
export async function viewKitLayers(
  kits: Pick<KitIndex, "layerOf">,
  names: string[],
): Promise<{ layers: Layer[]; kits: CapabilityViewKit[] }> {
  const layers: Layer[] = [];
  const out: CapabilityViewKit[] = [];
  for (const name of names) {
    const source =
      name === "default" ? { kind: "default" as const } : { kind: "kit" as const, name };
    try {
      layers.push(await kits.layerOf(name));
      out.push({ name, source });
    } catch (err) {
      if (!(err instanceof ApiError && (err.code === "kit_missing" || err.code === "kit_invalid")))
        throw err;
      out.push({ name, source, missing: "kit" });
    }
  }
  return { layers, kits: out };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The agent's yaml with every run setting resolved (spec §7.1). `runner` is the agent's own agent.yaml's alone: a
 * kit's or profile's runner is a creation-time seed, never a layer (runners spec §6.3).
 */
export type AgentRunConfig = AgentYaml & {
  image: string;
  warmWindowMinutes: number;
  credential: string;
};

/**
 * What an agent runs with: the parsed three-part document (its yaml part has the run settings filled in), the typed
 * config, where each run setting came from, the persona, what the Library resolved the skills to (spec §6.1) and the
 * capabilities: the `default` kit, the carried kits in order and the agent's own, merged by the one rule (spec §7.2).
 * `config` and `doc` are the agent's own files; what the process gets (env, secrets, MCP servers, skills, projects)
 * is `capabilities`.
 *
 * `config.projects` / `doc.yaml.projects` are not uniform (review I2): a persistent agent's are its own agent.yaml's
 * only (its kits' are left out), a spawned agent's are its spawner's effective projects (kits included). Grants and
 * every other project reader (inheritance, spawn checks, restart comparisons, upload bounds) must use
 * `effectiveProjects(e)`, never `config.projects`.
 */
export type Effective = {
  doc: ConfigDoc;
  config: AgentRunConfig;
  sources: { warmWindowMinutes: "agent" | "default"; image: "agent" | "default" };
  persona: string | null;
  /**
   * What the Library resolved the effective Library skills to (spec §8.1): the `capabilities.skills` winners of kind
   * "library", the kits' included. Kept as `started`.
   */
  library: Library;
  capabilities: Capabilities;
};

/** The names of the effective skills the Library provides (the winners of kind "library"). */
export const libraryWinners = (caps: Pick<Capabilities, "skills">): string[] =>
  caps.skills.filter((e) => e.value.kind === "library").map((e) => e.key);

/** The projects a start grants: the effective capabilities' (a spawned agent's are its spawner's, spec §9). */
export const effectiveProjects = (e: Pick<Effective, "capabilities">): string[] =>
  e.capabilities.projects.map((p) => p.key);

const invalid = (handle: string) =>
  new AgentStartError(
    `The configuration of @${handle} is invalid. Fix it in Configure.`,
    "config",
    `The configuration of @${handle} is invalid.`,
  );
/** agent.yaml names no harness (a hand edit): the start says which key and where. */
const noHarness = (handle: string) =>
  new AgentStartError(
    `@${handle} has no harness. Set harness: claude in Configure.`,
    "config",
    `@${handle} has no harness.`,
  );
/**
 * agent.yaml names a harness the schema rejects: a value we don't know (echoed, redacted, since a pasted token could sit
 * there), or none at all (`noHarness`). Read from the file: the schema issue alone can't tell the two apart.
 */
const badHarness = (handle: string, value: unknown) => {
  if (value === undefined || value === null) return noHarness(handle);
  if (typeof value !== "string")
    return new AgentStartError(
      `@${handle} has an unknown harness. Set harness: claude in Configure.`,
      "config",
      `@${handle} has an unknown harness.`,
    );
  return new AgentStartError(
    `@${handle} has an unknown harness "${redactOutput(value)}". Set harness: claude in Configure.`,
    "config",
    `@${handle} has an unknown harness.`,
  );
};
const noSpawner = (handle: string) =>
  new AgentStartError(
    `@${handle} is a spawned agent but has no spawner to take its credential and projects from.`,
    "config",
  );
/**
 * A spawned agent's spawner whose config can't be read. Its own error names its configuration, which the child's owner
 * can't act on from the child: no fix.
 */
export const spawnerUnreadable = (spawner: AgentRecord, agent: AgentRecord) =>
  new AgentStartError(
    `The configuration of @${spawner.handle}, which spawned @${agent.handle}, can't be read, so @${agent.handle} can't start.`,
  );
const noCredential = () => new AgentStartError("No credential: pick one in Configure.", "config");
/** Constant copies (spec §7.2): a start message never names a kit or echoes a value from a file. */
export const KIT_MISSING_START = "A kit this agent carries is missing. Fix it in Configure.";
export const KIT_INVALID_START = "A kit this agent carries has errors. Fix it in Kits.";
const kitMissing = () =>
  new AgentStartError(KIT_MISSING_START, "config", "A kit this agent carries is missing.");
const kitInvalid = () => new AgentStartError(KIT_INVALID_START);

/**
 * What `effectiveHash` hashes. The typed config, not the yaml as written, so writing out a default
 * (`permission_mode: auto`) changes nothing.
 */
export const effectiveHashInput = (e: Effective): string => {
  const { kits: _kits, ...config } = e.config;
  // Each winner's key and value, sorted by key: a kit list, a source or an overridden value that changes no winner
  // changes nothing a process sees. A secret's value is its key, never the vault's value.
  const winners = <V>(list: Entry<V>[]) =>
    list.map((x) => ({ key: x.key, value: x.value })).sort((x, y) => (x.key < y.key ? -1 : 1));
  const c = e.capabilities;
  return canonicalJson({
    config,
    settings: e.doc.settings,
    mcp: e.doc.mcp,
    persona: e.persona,
    library: e.library,
    capabilities: {
      env: winners(c.env),
      mcpServers: winners(c.mcpServers),
      skills: winners(c.skills),
      projects: winners(c.projects),
    },
  });
};

/** Hash of what a start would run with: "Changes apply at next start" compares these. */
export const effectiveHash = (e: Effective): string =>
  createHash("sha256").update(effectiveHashInput(e)).digest("hex");

/** Computes an agent's effective config at a start: its own files, with the image and warm window falling back to the server's (spec §6.1, §7.1). */
export class ConfigResolver {
  constructor(
    private readonly d: {
      configs: Pick<AgentConfigStore, "parsed" | "read" | "bundledSkillDirs">;
      library: Pick<LibraryIndex, "resolveSkill">;
      /** The kits as capability layers; `default` is always the first (spec §5.1). */
      kits: Pick<KitIndex, "layerOf">;
      /** The server's own image: what an agent that sets none runs. */
      serverImage: string;
      /** Brownie's warm window, read on every resolve so a change reaches the next one. */
      warmWindowMinutes: () => number;
      /** A session's parent (the row whose config a session runs on); the app supplies it, a resolver for persistent agents alone needs none. */
      parentOf?: (session: AgentRecord) => Promise<AgentRecord | undefined>;
    },
  ) {}

  /** A session has no config of its own: it resolves as its parent (spec §5). Any other agent is itself. */
  private async subject(agent: AgentRecord): Promise<AgentRecord> {
    if (agent.kind !== "session") return agent;
    const parent = await this.d.parentOf?.(agent);
    if (!parent)
      throw new Error(`Session @${agent.handle} has no parent to resolve its config from.`);
    return parent;
  }

  /**
   * What the Library resolves these skill names to (spec §8.1): the ref of each one that resolves, "missing" for one
   * that doesn't (the start fails on it; a comparison ignores it).
   */
  async libraryOf(names: string[]): Promise<Library> {
    const skills: Record<string, string> = {};
    for (const name of names) {
      const r = await this.d.library.resolveSkill(name);
      skills[name] = r.ok ? r.ref : "missing";
    }
    return { skills };
  }

  /** A kit's layer; a missing or invalid kit fails the start closed with a constant copy (no kit named). */
  private async kitLayer(name: string, kits: Pick<KitIndex, "layerOf">): Promise<Layer> {
    try {
      return await kits.layerOf(name);
    } catch (err) {
      if (err instanceof ApiError && err.code === "kit_missing") throw kitMissing();
      if (err instanceof ApiError && err.code === "kit_invalid") throw kitInvalid();
      throw err;
    }
  }

  /**
   * The agent's own layer, last: agent.yaml's env, secrets, skills and projects, mcp.json's servers and the bundled
   * skills of `config/skills/` (a layout the start refuses lists none here; `Workspace.prepare` names it).
   */
  private async ownLayer(
    ref: string,
    yaml: AgentYaml,
    doc: ConfigDoc,
    projects: string[],
  ): Promise<Layer> {
    const bundled = await this.d.configs.bundledSkillDirs(ref);
    return {
      source: { kind: "own" },
      env: yaml.env,
      secrets: yaml.secrets,
      git: yaml.git,
      mcpServers: doc.mcp.mcpServers,
      skills: [
        ...bundled.map((s) => ({ name: s.name, kind: "bundled" as const, dir: s.realDir })),
        ...yaml.skills.map((name) => ({ name, kind: "library" as const })),
      ],
      projects,
    };
  }

  /**
   * A spawned agent (`kind === "ephemeral"`) runs on its spawner's credential and projects (spec §9), never its own.
   * `o.kits` replaces the kit reads, the spawner's included: `ConfigChanges.kitSaved` passes the index's lock-free
   * `peekLayer`, as it resolves under a kit's lock (`layerOf` takes each kit's lock, which isn't re-entrant).
   */
  async effective(
    agent: AgentRecord,
    spawner?: AgentRecord,
    o: { kits?: Pick<KitIndex, "layerOf"> } = {},
  ): Promise<Effective> {
    if (agent.kind === "session") return this.effective(await this.subject(agent), undefined, o);
    const kits = o.kits ?? this.d.kits;
    const parsed = await this.d.configs.parsed(agent.ref);
    if ("issues" in parsed) {
      if (!parsed.issues.some((x) => x.path === "harness")) throw invalid(agent.handle);
      const text = (await this.d.configs.read(agent.ref))["agent.yaml"].content;
      const raw = text === null ? undefined : parseYaml(text);
      const value = raw && !raw.error && isRecord(raw.value) ? raw.value.harness : undefined;
      throw badHarness(agent.handle, value);
    }
    // A hand-edited file skips the write-time check (validateConfigWrite): a tier-1 env name (Brownie-owned or
    // process-critical) under `env:` or `secrets:` fails the start here, so it can never reach a process. Configure
    // shows the issue. A spawned agent's `secrets:` are its own (the profile's copy), read like any agent's.
    if (
      Object.keys(parsed.yaml.env).some(isReservedEnvName) ||
      Object.keys(parsed.yaml.secrets).some(isReservedEnvName)
    )
      throw invalid(agent.handle);
    let yaml = parsed.yaml;
    let doc = parsed.doc;
    const image = yaml.image ?? this.d.serverImage;
    const warmWindowMinutes = yaml.warmWindowMinutes ?? this.d.warmWindowMinutes();
    const sources: Effective["sources"] = {
      warmWindowMinutes: yaml.warmWindowMinutes === undefined ? "default" : "agent",
      image: yaml.image === undefined ? "default" : "agent",
    };
    let credential = yaml.credential;
    let projects = yaml.projects;
    let spawned = false;
    if (agent.kind === "ephemeral") {
      if (!spawner) throw noSpawner(agent.handle);
      let s: Effective;
      try {
        s = await this.effective(spawner, undefined, o);
      } catch (err) {
        if (err instanceof AgentStartError) throw spawnerUnreadable(spawner, agent);
        throw err;
      }
      // Spec §9.4: the profile's credential (copied into the child's yaml) is kept; else the spawner's, only for the
      // same harness. Another harness with none can't start: a hand edit could reach this.
      if (!credential) {
        if (s.config.harness !== parsed.yaml.harness)
          throw new AgentStartError(
            // The profile's name isn't kept on the child: it is named by its mention.
            agentText(
              { kind: "no_credential", profile: agent.handle, harness: parsed.yaml.harness },
              `@${agent.handle}`,
            ),
            "config",
          );
        credential = s.config.credential;
      }
      projects = effectiveProjects(s);
      spawned = true;
    }
    if (!credential) throw noCredential();
    // Spec §7.2: `default`, the kits as listed, the agent's own; the last layer to define a key wins. A spawned agent's
    // projects are exactly its spawner's: its kits' and its own config's are dropped (the spawn note names them).
    const kitLayers: Layer[] = [];
    for (const k of ["default", ...yaml.kits]) kitLayers.push(await this.kitLayer(k, kits));
    const own = await this.ownLayer(agent.ref, yaml, parsed.doc, projects);
    const layers = spawned
      ? [...kitLayers.map((l) => ({ ...l, projects: [] })), own]
      : [...kitLayers, own];
    const { projects: _own, ...rest } = yaml;
    yaml = { ...rest, image, warmWindowMinutes, credential, projects } as typeof yaml;
    doc = {
      ...doc,
      yaml: {
        ...doc.yaml,
        ...(yaml.model ? { model: yaml.model } : {}),
        ...(yaml.effort ? { effort: yaml.effort } : {}),
        image,
        warm_window_minutes: warmWindowMinutes,
        credential,
        projects,
      },
    };
    const capabilities = resolveCapabilities(layers);
    return {
      doc,
      config: yaml as AgentRunConfig,
      sources,
      persona: parsed.persona,
      // The effective Library winners (default kit, kits, own), so a kit's skill is compared and its cache held.
      library: await this.libraryOf(libraryWinners(capabilities)),
      capabilities,
    };
  }

  /**
   * The capabilities Configure shows: the same layers as `effective` (a spawned agent's projects are its spawner's),
   * but a missing or invalid kit is marked and skipped, and a spawner or credential that doesn't resolve doesn't fail
   * it. Null only while the agent's files don't parse.
   */
  async viewOf(
    agent: AgentRecord,
    spawner?: AgentRecord,
  ): Promise<{ kits: CapabilityViewKit[]; capabilities: Capabilities } | null> {
    if (agent.kind === "session") return this.viewOf(await this.subject(agent));
    const parsed = await this.d.configs.parsed(agent.ref);
    if ("issues" in parsed) return null;
    let projects = parsed.yaml.projects;
    const spawned = agent.kind === "ephemeral";
    if (spawned) {
      try {
        projects = spawner ? effectiveProjects(await this.effective(spawner)) : [];
      } catch (err) {
        if (!(err instanceof AgentStartError)) throw err;
        projects = [];
      }
    }
    const { layers, kits } = await viewKitLayers(this.d.kits, ["default", ...parsed.yaml.kits]);
    const own = await this.ownLayer(agent.ref, parsed.yaml, parsed.doc, projects);
    const all = spawned ? [...layers.map((l) => ({ ...l, projects: [] })), own] : [...layers, own];
    return { kits, capabilities: resolveCapabilities(all) };
  }

  /** The agent's harness: the running process's, else agent.yaml's; undefined while the file doesn't parse. */
  async harnessOf(
    agent: AgentRecord,
    started: Effective | undefined,
  ): Promise<HarnessId | undefined> {
    if (started) return started.config.harness;
    const parsed = await this.subject(agent)
      .then((a) => this.d.configs.parsed(a.ref))
      .catch(() => undefined);
    return parsed && "yaml" in parsed ? parsed.yaml.harness : undefined;
  }

  /** The runner the agent's workspace runs on, as `harnessOf` reads its harness (a session's is its owner's). */
  async runnerOf(agent: AgentRecord, started: Effective | undefined): Promise<string | undefined> {
    if (started) return started.config.runner;
    const parsed = await this.subject(agent)
      .then((a) => this.d.configs.parsed(a.ref))
      .catch(() => undefined);
    return parsed && "yaml" in parsed ? parsed.yaml.runner : undefined;
  }

  /**
   * I2 §6.2: the skills of the running process (`started`), else those the next start would have. None when the config
   * can't be read (an invalid config, no credential): that start fails closed anyway.
   */
  async skillsOf(agent: AgentRecord, started: Effective | undefined): Promise<string[]> {
    if (started) return started.config.skills;
    try {
      return (await this.effective(agent)).config.skills;
    } catch (err) {
      if (err instanceof AgentStartError) return [];
      throw err;
    }
  }
}
