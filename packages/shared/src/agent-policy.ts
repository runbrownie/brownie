import type { ConfigDoc } from "./config.ts";
import { CONFIG_MSG } from "./config-base.ts";
import { canonicalJson } from "./config-merge.ts";
import { ENV_REFERENCE, isRefusedEnv, isReservedEnvName } from "./env-names.ts";
import { HARNESS_POLICIES, HARNESSES, type HarnessId } from "./harnesses/index.ts";
import { MSG } from "./messages.ts";
import type { ProfileFile, ProfileIssue } from "./profiles.ts";

/**
 * What an agent may change (spec §6.3): dotted paths, `*` for any one key. Everything else in a file may be there,
 * but its value must be canonical-JSON-equal before and after (rule 1).
 */
export const AGENT_EDITABLE = {
  /** `profile.yaml`. Frozen: `runner`, `image`, `permission_mode`; `browser` and `docker` are on no list, so they are human-only too. */
  profileYaml: [
    "display_name",
    "description",
    "model",
    "effort",
    "warm_window_minutes",
    "credential",
    "skills",
    "kits",
    "secrets",
    "env",
  ],
  /** `agent.yaml`. */
  agentYaml: [
    "model",
    "effort",
    "warm_window_minutes",
    "skills",
    "kits",
    "secrets",
    "env",
    "credential",
    "projects",
    "may_spawn",
  ],
  /** `kit.yaml`: every key a kit holds (a kit has no frozen fields and no settings.json). */
  kitYaml: ["display_name", "description", "skills", "env", "secrets", "projects"],
  /** Judged against `frozen` (rule 3), not byte-equality. */
  frozen: ["runner", "image", "permission_mode"],
  // The harness-owned file's editable paths are the harness's own (`HarnessMeta.agentEditable`).
  mcp: ["mcpServers.*"],
} as const satisfies Record<string, readonly string[]>;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Each `${X}` / `${X:-…}` of a refused name in any string of `value`, with the path of that string. */
function referencesIn(value: unknown, path: string[]): { path: string[]; name: string }[] {
  if (typeof value === "string")
    return [...value.matchAll(ENV_REFERENCE)]
      .map((m) => m[1] as string)
      .filter(isRefusedEnv)
      .map((name) => ({ path, name }));
  if (Array.isArray(value)) return value.flatMap((v, i) => referencesIn(v, [...path, String(i)]));
  if (isRec(value)) return Object.entries(value).flatMap(([k, v]) => referencesIn(v, [...path, k]));
  return [];
}

/**
 * The one rule-7 predicate every write service calls for an agent actor: the write reaches an agent or profile whose
 * runner isn't sandboxed. Each input is that runner's `sandboxed` capability (the caller reads it from the runner);
 * undefined is not judged.
 */
export function touchesUnsandboxed(i: {
  profileSandboxed?: boolean;
  agentSandboxed?: boolean;
}): boolean {
  return i.profileSandboxed === false || i.agentSandboxed === false;
}

/** An agent actor's refusal of any change under `browser:` (it is on no editable list). */
export const BROWSER_HUMANS_ONLY = "The Browser setting is for humans.";
/** The same for `docker:`. */
export const DOCKER_HUMANS_ONLY = "The Docker inside setting is for humans.";

export const LOCAL_RUNTIME_REFUSAL =
  "Only people can change agents and profiles that run on a Host runner.";

export type AgentPolicyInput = {
  /** A human, or an agent acting for one (`actsAsHuman`): it has a human's powers, so no agent rule applies. */
  actsAsHuman: boolean;
  before: ConfigDoc;
  after: ConfigDoc;
  frozen?: { runner: string | undefined; image: string | null; permission_mode: string };
  /** The harness whose permission policy judges the loosening (rules 2 and the frozen mode); a kit has none. */
  harness: HarnessId | null;
  target: "profile" | "agent" | "kit";
};

type Parts = { yaml: Rec; settings: Rec; servers: Rec; mcp: Rec };

const partsOf = (x: ConfigDoc): Parts => {
  const mcp: Rec = x.mcp;
  return {
    yaml: x.yaml,
    settings: x.settings,
    mcp,
    servers: isRec(mcp.mcpServers) ? mcp.mcpServers : {},
  };
};

const FILES: Record<"yaml" | "settings" | "mcp", ProfileFile | "agent.yaml" | "kit.yaml"> = {
  yaml: "profile.yaml",
  settings: "settings.json",
  mcp: "mcp.json",
};

const segments = (p: string) => p.split(".");
const segMatch = (pattern: string, seg: string) => pattern === "*" || pattern === seg;

/** Whether `path` is a pattern's path or lies under it. */
const covered = (patterns: readonly string[], path: readonly string[]): boolean =>
  patterns.some((p) => {
    const q = segments(p);
    return q.length <= path.length && q.every((s, i) => segMatch(s, path[i] as string));
  });

/** Whether `path` is a proper prefix of some pattern (an allowed key could sit below it). */
const holdsPattern = (patterns: readonly string[], path: readonly string[]): boolean =>
  patterns.some((p) => {
    const q = segments(p);
    return q.length > path.length && path.every((s, i) => segMatch(q[i] as string, s));
  });

const same = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b);

/** A child by own property only: `constructor`, `toString` and `__proto__` of a missing key read as absent. */
const own = (o: unknown, k: string): unknown =>
  isRec(o) && Object.hasOwn(o, k) ? o[k] : undefined;

/**
 * Judges what an agent wants to write against what is there (spec §6.2). Pure. Any issue
 * is a refusal. It runs after the human validation, which still refuses what no actor may write.
 */
export function agentPolicyIssues(i: AgentPolicyInput): ProfileIssue[] {
  if (i.actsAsHuman) return [];
  const out: ProfileIssue[] = [];
  // The harness-owned file is the harness's (Codex: codex.toml); a kit has none, so its name is never used.
  const files = {
    ...FILES,
    yaml: `${i.target}.yaml`,
    settings: (i.harness ? HARNESSES[i.harness].configFiles[0] : undefined) ?? FILES.settings,
  } as const;
  const label = (part: keyof typeof FILES) => (part === "yaml" ? i.target : part);
  const file = (part: keyof typeof FILES) => files[part] as ProfileIssue["file"];
  const add = (part: keyof typeof FILES, path: string[], message: string) =>
    out.push({
      severity: "error",
      file: file(part),
      message,
      path: [label(part), ...path.slice(1)].join("."),
    });
  const before = partsOf(i.before);
  const after = partsOf(i.after);

  // Rule 1 (and 3's byte-equality fallback): off the allowlist, the value is unchanged.
  const yamlPatterns: readonly string[] = AGENT_EDITABLE[`${i.target}Yaml`];
  const settingsPatterns: readonly string[] = i.harness ? HARNESSES[i.harness].agentEditable : [];
  // `harness` is fixed for every actor by `validateConfigWrite`, which an agent's create passes through too: not judged here.
  const withoutFrozen = (t: Rec): Rec => {
    const { harness: _h, ...rest } = t;
    if (!i.frozen) return rest;
    return Object.fromEntries(
      Object.entries(rest).filter(
        ([k]) => !(AGENT_EDITABLE.frozen as readonly string[]).includes(k),
      ),
    );
  };
  const walk = (
    part: keyof typeof FILES,
    patterns: readonly string[],
    b: unknown,
    a: unknown,
    path: string[],
  ): void => {
    if (same(b, a) || covered(patterns, path)) return;
    const objects = (b === undefined || isRec(b)) && (a === undefined || isRec(a));
    if (objects && ((b !== undefined && a !== undefined) || holdsPattern(patterns, path))) {
      const keys = new Set([...Object.keys((b as Rec) ?? {}), ...Object.keys((a as Rec) ?? {})]);
      for (const k of keys) walk(part, patterns, own(b, k), own(a, k), [...path, k]);
      return;
    }
    add(
      part,
      [part, ...path],
      part === "yaml" && path[0] === "browser"
        ? BROWSER_HUMANS_ONLY
        : part === "yaml" && path[0] === "docker"
          ? DOCKER_HUMANS_ONLY
          : `${[label(part), ...path].join(".")} can only be changed by a human.`,
    );
  };
  walk("yaml", yamlPatterns, withoutFrozen(before.yaml), withoutFrozen(after.yaml), []);
  walk("settings", settingsPatterns, before.settings, after.settings, []);
  walk("mcp", AGENT_EDITABLE.mcp, before.mcp, after.mcp, []);

  // Rule 2, and rule 3's permission mode: what the harness's policy says loosens. The mode is judged against `frozen`
  // when it is given; without it rule 1 already holds the mode byte-equal, so the policy sees it unchanged.
  if (i.harness) {
    const policy = HARNESS_POLICIES[i.harness];
    const withMode = (d: ConfigDoc, mode: unknown): ConfigDoc => ({
      ...d,
      yaml: { ...d.yaml, permission_mode: mode },
    });
    const was = withMode(
      i.before,
      i.frozen ? i.frozen.permission_mode : i.after.yaml.permission_mode,
    );
    for (const p of policy.loosens(policy.read(was), policy.read(i.after)))
      if (p.file === "profile.yaml") add("yaml", ["yaml", ...(p.path ?? "").split(".")], p.message);
      else add("settings", (p.path ?? "").split("."), p.message);
  }

  // Rule 3: the frozen boundary fields, after schema defaults.
  if (i.frozen) {
    const y = after.yaml;
    const now: Record<string, unknown> = {
      runner: y.runner,
      image: y.image ?? null,
    };
    for (const field of AGENT_EDITABLE.frozen)
      if (field !== "permission_mode" && now[field] !== i.frozen[field])
        add("yaml", ["yaml", field], `${field} can only be changed by a human.`);
  }

  // Rule 4: env names an agent adds or changes, and references to them.
  const refuseName = (part: keyof typeof FILES, path: string[], name: string) =>
    add(part, path, `${name} can only be set by a human.`);
  // `secrets:` (ENV: key): an agent may not add or re-point a tier-2 name. The message is a constant (spec §6), and
  // tier 1 is the one validator's (`validateConfigWrite`), for every actor, so it isn't doubled here.
  const secretsOf = (y: Rec) => (isRec(y.secrets) ? y.secrets : {});
  const priorSecrets = secretsOf(before.yaml);
  for (const [name, key] of Object.entries(secretsOf(after.yaml)))
    if (!same(own(priorSecrets, name), key) && isRefusedEnv(name) && !isReservedEnvName(name))
      add("yaml", ["yaml", "secrets", name], MSG.envHumanOnly);
  const envOf = (y: Rec) => (isRec(y.env) ? y.env : {});
  const priorYamlEnv = envOf(before.yaml);
  for (const [name, v] of Object.entries(envOf(after.yaml))) {
    const prior = own(priorYamlEnv, name);
    if (same(prior, v)) continue;
    if (isRefusedEnv(name)) refuseName("yaml", ["yaml", "env", name], name);
    for (const ref of new Set(referencesIn(v, []).map((r) => r.name)))
      add("yaml", ["yaml", "env", name], `env.${name} can't reference ${ref}.`);
  }
  for (const [server, entry] of Object.entries(after.servers)) {
    const prior = own(before.servers, server);
    const env = isRec(entry) && isRec(entry.env) ? entry.env : {};
    const priorEnv = isRec(prior) && isRec(prior.env) ? prior.env : {};
    for (const [name, v] of Object.entries(env))
      if (isRefusedEnv(name) && !same(own(priorEnv, name), v))
        refuseName("mcp", ["mcp", "mcpServers", server, "env", name], name);
    if (same(prior, entry)) continue;
    const seen = new Set<string>();
    for (const ref of referencesIn(entry, ["mcp", "mcpServers", server]))
      if (!seen.has(ref.name)) {
        seen.add(ref.name);
        add("mcp", ref.path, `MCP server ${server} can't reference ${ref.name}.`);
      }
  }

  // Rule 5: Brownie's own server.
  if (
    Object.hasOwn(after.servers, "brownie") &&
    !same(own(before.servers, "brownie"), own(after.servers, "brownie"))
  )
    add("mcp", ["mcp", "mcpServers", "brownie"], CONFIG_MSG.brownieServer);

  return out;
}

/**
 * The refusal of a plain agent's runner change. A Chief of Staff acting for its owner changes another agent's runner as
 * a human can (CoS spec §3.3); its own is built in.
 */
export const RUNNER_FIXED = "Only people can change an agent's runner.";

/**
 * An agent actor may never change an agent's runner (spec §7.1a): it is I7's frozen field, so there is no escape from
 * a sandboxed runner. A human may (the caller applies this to agent actors only).
 */
export function runnerChangeIssue(before: ConfigDoc, after: ConfigDoc): ProfileIssue | undefined {
  return same(before.yaml.runner, after.yaml.runner)
    ? undefined
    : { severity: "error", file: "agent.yaml", message: RUNNER_FIXED };
}
