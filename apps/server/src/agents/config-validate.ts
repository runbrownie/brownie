import {
  type Actor,
  actsAsHuman,
  agentPolicyIssues,
  agentYamlSchema,
  CONFIG_LIMITS,
  type ConfigDoc,
  emptyDoc,
  HARNESS_FIXED,
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  isReservedEnvName,
  KIT_LOCAL_REFUSAL,
  KIT_MSG,
  LOCAL_RUNTIME_REFUSAL,
  localRiskHumanOnly,
  localRiskUnacknowledged,
  MCP_SECRET_MSG,
  MSG,
  type ProfileIssue,
  planMcpSecrets,
  profileYamlSchema,
  runnerChangeIssue,
  schemaIssueMessage,
  settingsEnvRefused,
  tier1EnvIssues,
  touchesUnsandboxed,
} from "@brownie/shared";
import { googleOwnerIssue } from "../credentials/google-owner.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { parseYaml } from "../profiles/parse.ts";
import { redactOutput } from "../redact.ts";
import type { RunnerRegistry } from "../runners/registry.ts";

export type ConfigWrite = {
  target: "agent" | "profile";
  /** Whether the agent is persistent (a spawned agent has no credential by design); a profile passes false. */
  persistent: boolean;
  /** What is there now; null for a create, or when the current files don't parse (a human's save only). */
  before: ConfigDoc | null;
  /**
   * Agent target: the runner agent.yaml names now, read from agent.yaml alone so the lock holds when another file
   * doesn't parse (`storedRunner`); null when agent.yaml itself can't be read. Omitted: the runner `before` names.
   */
  beforeRunner?: string | null;
  after: ConfigDoc;
  /** The persona.md being written, when it is. */
  afterPersona?: string;
  actor: Actor;
  /** The agent's handle, for its refusals (an agent target). */
  handle?: string;
  /**
   * The user the agent belongs to: a Google sign-in another user added is refused (spec §16 M3). Null: the write's
   * owner couldn't be resolved, and every Google sign-in is refused. Unset: not checked (a read's issues).
   */
  ownerId?: string | null;
  /** The profile's folder name, for its refusals (a profile target). */
  name?: string;
  /** What the references must name: credentials, valid profiles, secret keys and valid kits. */
  refs: {
    /** Each credential's name with the harness it is for. */
    credentials: Map<string, HarnessId>;
    /**
     * Each Google sign-in's name with the user who added it (spec §16 M3): only that user's agents may use it. Null: no
     * recorded adder (deleted since), nobody's.
     */
    googleOwners?: Map<string, string | null>;
    profiles: Set<string>;
    secrets: Set<string>;
    kits: Set<string>;
  };
  /**
   * Of the kits `after` lists, those a non-terminated agent (archived included) or a profile on a runner that isn't
   * sandboxed carries (Or §18a item 3, `KitIndex.locallyCarried`). The caller computes it for an agent actor; an agent
   * may not add one.
   */
  localKits: Set<string>;
  /**
   * The live runners: each named runner's `sandboxed` capability (bypass, the risk acknowledgement, rule 7), and its
   * status (a human may not switch an agent to a runner that isn't sandboxed while it is turned off).
   */
  runners: Pick<RunnerRegistry, "get" | "status">;
  /** The `acknowledgedRisk` the write carries (spec §13.1); never stored. */
  acknowledgedRisk?: string | undefined;
  /**
   * The efforts the harness's model accepts (`HarnessAdapter.efforts`; no model: the default model's), already loaded.
   * Empty means unknown, and an effort is not judged. Omitted: no effort check.
   */
  efforts?: EffortLookup;
};

export type EffortLookup = (harness: HarnessId, model: string | undefined) => readonly string[];

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
/** The runner a doc names, as written. */
const runnerOf = (d: ConfigDoc | null): string | undefined =>
  typeof d?.yaml.runner === "string" ? d.yaml.runner : undefined;

/** The harness a doc names; undefined when it names none we know (a hand-broken file). */
const harnessIdOf = (d: ConfigDoc | null): HarnessId | undefined => {
  const h = harnessIdSchema.safeParse(d?.yaml.harness);
  return h.success ? h.data : undefined;
};
/** The `harness` a yaml text names, read leniently from that text alone; undefined when it names none we know. */
const harnessOfText = (text: string | Buffer | null): string | undefined => {
  if (text === null) return undefined;
  const y = parseYaml(text.toString());
  return y.error || !isRec(y.value) ? undefined : harnessIdOf({ yaml: y.value } as ConfigDoc);
};

/**
 * The fixed-harness refusal (spec §16) read from the raw texts, for a save whose files fail the schema before the
 * validator runs (a removed `harness:` is merely missing to it). Null when the harness is kept, none was known, or the
 * new text has a YAML syntax error: then its harness can't be read, and the parse error is what the human must see
 * (the schema step, or ConfigService's parse, reports it). A text that parses but names no harness (removed, or not a
 * mapping) is still refused.
 */
export function harnessChangeIssue(
  file: "agent.yaml" | "profile.yaml",
  was: string | Buffer | null,
  now: string | Buffer,
): ProfileIssue | null {
  if (parseYaml(now.toString()).error) return null;
  const before = harnessOfText(was);
  return before !== undefined && harnessOfText(now) !== before
    ? { severity: "error", file, path: "harness", message: HARNESS_FIXED }
    : null;
}

/**
 * Spec §13.1: a human's write that creates a harness's agent or profile on a runner that isn't sandboxed, or switches
 * one to it, must carry the harness's `localRisk` (read from the registry, never a harness name). Null when it does,
 * when it was already outside a sandbox on this very runner under this harness, or when the harness has no such risk.
 * A move from one runner that isn't sandboxed to another (This machine (Host) to an SSH Host runner) asks again.
 * `beforeSandboxed` and `afterSandboxed` are the runners' `sandboxed` capability (undefined: no runner named).
 */
export function localRiskIssue(i: {
  file: "agent.yaml" | "profile.yaml";
  harness: HarnessId | undefined;
  /** The harness the stored file named (undefined when none or unknown: fails closed). */
  beforeHarness: HarnessId | undefined;
  beforeSandboxed: boolean | undefined;
  afterSandboxed: boolean | undefined;
  /** The runner names the stored and the written file name (undefined: none). */
  beforeRunner: string | undefined;
  afterRunner: string | undefined;
  acknowledgedRisk: string | undefined;
}): ProfileIssue | null {
  const risk = i.harness ? HARNESSES[i.harness].localRisk : undefined;
  if (!i.harness || !risk || i.afterSandboxed !== false) return null;
  // Already outside a sandbox on this very runner under this very harness: nothing new. A stored file naming no (or
  // another) harness doesn't count, nor does another runner that isn't sandboxed.
  if (
    i.beforeSandboxed === false &&
    i.beforeHarness === i.harness &&
    i.beforeRunner !== undefined &&
    i.beforeRunner === i.afterRunner
  )
    return null;
  if (i.acknowledgedRisk === risk) return null;
  return {
    severity: "error",
    file: i.file,
    path: "runner",
    message: localRiskUnacknowledged(HARNESSES[i.harness].label),
  };
}

/** The refusal of an agent actor's write outside a sandbox: the harness's own sentence when it has a `localRisk`. */
export const localRefusalFor = (harness: HarnessId | undefined): string =>
  harness && HARNESSES[harness].localRisk
    ? localRiskHumanOnly(HARNESSES[harness].label)
    : LOCAL_RUNTIME_REFUSAL;

/**
 * The refusal of a credential that isn't for its subject's harness (spec §8): `subject` is `@<handle>` for an agent or
 * `profile <name>`. Labels come from the registry, never a harness name written out. Null when they match.
 */
export const credentialHarnessIssue = (
  cred: { name: string; harness: HarnessId },
  subject: string,
  subjectHarness: HarnessId,
): string | null =>
  cred.harness === subjectHarness
    ? null
    : `${cred.name} is a ${HARNESSES[cred.harness].label} credential; ${subject} runs on ${HARNESSES[subjectHarness].label}.`;

/**
 * The one validator of a config write (spec §10.2), for every actor and every path (web form, raw editor, REST, org
 * tool, create). In order: the fixed harness, the schema, `settings.json` without `env`, env tier 1 (§7.4), references, the fixed runner
 * (an agent actor can't change it; a human can, to a runner that isn't sandboxed only while it is on), then for an agent actor the I7 policy and rule 7. Any issue refuses
 * the whole write. Pure; messages carry names, never values.
 */
export function validateConfigWrite(i: ConfigWrite): ProfileIssue[] {
  const yamlFile = i.target === "agent" ? "agent.yaml" : "profile.yaml";
  const out: ProfileIssue[] = [];
  const issue = (file: ProfileIssue["file"], message: string, path?: string) =>
    out.push({
      severity: "error",
      file,
      // A path can carry a key the user wrote (an env name that passed its rule): redact token shapes.
      ...(path !== undefined ? { path: redactOutput(path) } : {}),
      message,
    });

  // 0. The harness is fixed at creation, for every actor, a human included (spec §16): a changed or removed value is
  // refused whole, ahead of the schema (which would call a removed one merely missing). The yaml keys only another
  // harness takes are unknown to the strict schema, so the neutral set plus this harness's own is already enforced.
  const was = harnessIdOf(i.before);
  const fixed = i.before !== null && was !== undefined && i.after.yaml.harness !== was;
  if (fixed) issue(yamlFile, HARNESS_FIXED, "harness");

  // 1. The schema. Nothing below can read a doc that fails it.
  // A profile's folder name only defaults its display name, which nothing here reads.
  const schema = i.target === "agent" ? agentYamlSchema : profileYamlSchema("");
  const parsed = schema.safeParse(i.after.yaml);
  if (!parsed.success) {
    for (const z of parsed.error.issues) {
      const path = z.path.map(String).join(".");
      if (fixed && path === "harness") continue;
      issue(yamlFile, redactOutput(schemaIssueMessage(path, z.message)), path || undefined);
    }
    return out;
  }
  if (fixed) return out;
  const yaml = i.after.yaml;

  // 2. settings.json may not hold env: env has one home, the yaml (§7.3). Nor an agent's permissions.defaultMode: the
  // Brownie sets it from permission_mode (profiles check it in validateProfile).
  if (settingsEnvRefused(i.after.settings))
    issue(
      "settings.json",
      `settings.json can't hold "env": set environment in ${yamlFile}.`,
      "env",
    );
  const permissions = i.after.settings.permissions;
  if (i.target === "agent" && isRec(permissions) && permissions.defaultMode !== undefined)
    issue("settings.json", "permissions.defaultMode is set by Brownie.", "permissions.defaultMode");

  // 2b. An effort the model doesn't support (spec §13.6).
  if (parsed.data.effort !== undefined && i.efforts) {
    const model = typeof yaml.model === "string" ? yaml.model : undefined;
    const known = i.efforts(parsed.data.harness, model);
    if (known.length > 0 && !known.includes(parsed.data.effort))
      issue(
        yamlFile,
        redactOutput(
          `${model ?? HARNESSES[parsed.data.harness].label} doesn't support effort ${parsed.data.effort}.`,
        ),
        "effort",
      );
  }

  // 3. Env tier 1, whoever writes.
  const secrets = isRec(yaml.secrets) ? Object.entries(yaml.secrets) : [];
  for (const t of tier1EnvIssues({ ...yaml, mcpServers: i.after.mcp.mcpServers }))
    issue(t.file === "mcp" ? "mcp.json" : yamlFile, t.message, t.path.join("."));

  // 3b. A secret that can't reach an MCP server (spec 5.5): a warning, never an error.
  const secretNames = new Set(secrets.map(([name]) => name));
  for (const [name, server] of Object.entries(i.after.mcp.mcpServers)) {
    const plan = planMcpSecrets(server, secretNames);
    if (plan.kind === "refused")
      out.push({
        severity: "warning",
        file: "mcp.json",
        path: redactOutput(["mcpServers", name, ...plan.path].join(".")),
        message: MCP_SECRET_MSG[plan.reason],
      });
  }

  // 4. References.
  if (i.target === "agent" && i.persistent && yaml.credential === undefined)
    issue(yamlFile, "Pick a credential.", "credential");
  if (typeof yaml.credential === "string") {
    const credentialHarness = i.refs.credentials.get(yaml.credential);
    if (credentialHarness === undefined) issue(yamlFile, MSG.noSuchCredential, "credential");
    else {
      const mismatch = credentialHarnessIssue(
        { name: yaml.credential, harness: credentialHarness },
        i.target === "profile" ? `profile ${i.name ?? ""}`.trim() : `@${i.handle ?? ""}`,
        parsed.data.harness,
      );
      if (mismatch) issue(yamlFile, mismatch, "credential");
      const adder = i.refs.googleOwners?.get(yaml.credential);
      if (!mismatch && adder !== undefined && i.ownerId !== undefined) {
        const notYours = googleOwnerIssue(
          { name: yaml.credential, kind: "google", createdBy: adder },
          i.ownerId,
        );
        if (notYours) issue(yamlFile, notYours, "credential");
      }
    }
  }
  for (const [n, t] of strs(yaml.may_spawn).entries())
    if (!i.refs.profiles.has(t))
      issue(yamlFile, `Profile ${t} is missing or has errors.`, `may_spawn.${n}`);
  for (const [name, key] of secrets)
    if (!isReservedEnvName(name) && (typeof key !== "string" || !i.refs.secrets.has(key)))
      issue(yamlFile, MSG.noSuchSecret, `secrets.${name}`);
  // The browser's proxy password names a secret (browser spec §9).
  const proxy = isRec(yaml.browser) && isRec(yaml.browser.proxy) ? yaml.browser.proxy : undefined;
  if (
    proxy?.password !== undefined &&
    (typeof proxy.password !== "string" || !i.refs.secrets.has(proxy.password))
  )
    issue(yamlFile, MSG.noSuchSecret, "browser.proxy.password");
  // A kit that is missing or invalid is refused at write (spec §10.2); the message names no kit.
  const kits = strs(yaml.kits);
  for (const [n, k] of kits.entries())
    if (!i.refs.kits.has(k)) issue(yamlFile, KIT_MSG.noSuchKit, `kits.${n}`);

  if (i.afterPersona !== undefined && Buffer.byteLength(i.afterPersona) > CONFIG_LIMITS.bytes)
    issue("persona.md", "persona.md is over 256 KB.");

  // 5. The runner (spec §7.1a, runners spec §5.3): an agent's or a profile's, fixed at creation for agent actors; a human
  // may change it afterwards, and so may a Chief of Staff acting for its owner, through the human's checks below (CoS
  // spec §3.3; its own runner is locked by ConfigService's Chief of Staff locks, before this). Unknown (no before, or agent.yaml itself
  // unreadable): a human's save sets it, since the owner hand-broke the file and the original can't be known
  // (controller ruling). An agent never saves over files that don't parse (ConfigService refuses it); its create is
  // judged below (a sandboxed runner only), so it stays fail-closed. What a runner allows is its `sandboxed` capability;
  // a name that isn't a live runner counts as not sandboxed.
  const sandboxedOf = (name: string | undefined): boolean | undefined =>
    name === undefined
      ? undefined
      : (i.runners.get(name)?.isolation.capabilities.sandboxed ?? false);
  const beforeRunner =
    i.target === "agent" && i.beforeRunner !== undefined
      ? (i.beforeRunner ?? undefined)
      : runnerOf(i.before);
  const afterRunner = runnerOf(i.after);
  const beforeSandboxed = sandboxedOf(beforeRunner);
  const afterSandboxed = sandboxedOf(afterRunner);
  // An existing profile's runner is fixed for agent actors too (I7's frozen field): no change, no removal.
  const runnerKnown = i.target === "agent" ? beforeRunner !== undefined : i.before !== null;
  if (runnerKnown && !actsAsHuman(i.actor)) {
    const r = runnerChangeIssue(
      { ...emptyDoc(), yaml: { runner: beforeRunner } },
      { ...emptyDoc(), yaml: { runner: afterRunner } },
    );
    if (r) out.push({ ...r, file: yamlFile });
  }
  // Bypass mode needs a sandboxed runner (the sandbox is what makes it safe): no actor may write both.
  if (i.target === "agent" && afterSandboxed === false && yaml.permission_mode === "bypass")
    issue(yamlFile, FIELD_MSG.bypassNeedsSandbox, "permission_mode");
  // A human switching an existing agent to a runner that isn't sandboxed: only while that runner is on (a create is
  // judged by its own path, which exempts a profile that itself names it).
  const existing = i.target === "agent" && (i.beforeRunner !== undefined || i.before !== null);
  const switchedTo =
    actsAsHuman(i.actor) &&
    existing &&
    afterRunner !== undefined &&
    afterRunner !== beforeRunner &&
    afterSandboxed === false
      ? i.runners.status(afterRunner)
      : undefined;
  if (switchedTo?.state === "unavailable") issue(yamlFile, switchedTo.reason, "runner");
  // A human's Codex create or switch outside a sandbox needs the acknowledgement (spec §13.1). A runner turned off is
  // refused above.
  else if (actsAsHuman(i.actor)) {
    const risk = localRiskIssue({
      file: yamlFile,
      harness: harnessIdOf(i.after),
      beforeHarness: harnessIdOf(i.before),
      beforeSandboxed,
      afterSandboxed,
      beforeRunner,
      afterRunner,
      acknowledgedRisk: i.acknowledgedRisk,
    });
    if (risk) out.push(risk);
  }

  // 6. An agent actor: the I7 policy over before and after, kept whole, and rule 7.
  if (!actsAsHuman(i.actor)) {
    const was = i.before?.yaml ?? {};
    out.push(
      ...agentPolicyIssues({
        actsAsHuman: actsAsHuman(i.actor),
        target: i.target,
        // From the schema's own output (step 1 passed), so the harness is always a known one: ADD_ONLY and the mode
        // check can never be skipped for want of a readable `harness`.
        harness: parsed.data.harness,
        before: i.before ?? emptyDoc(),
        after: i.after,
        frozen: {
          // A known runner's rule is step 5 (not doubled here); unknown (a create), an agent may only pick a sandboxed one.
          runner: runnerKnown || afterSandboxed !== false ? afterRunner : beforeRunner,
          image: typeof was.image === "string" ? was.image : null,
          permission_mode: typeof was.permission_mode === "string" ? was.permission_mode : "auto",
        },
      }),
    );
    const touches = [beforeSandboxed, afterSandboxed].some((sandboxed) =>
      touchesUnsandboxed(
        i.target === "agent" ? { agentSandboxed: sandboxed } : { profileSandboxed: sandboxed },
      ),
    );
    if (touches) issue(yamlFile, localRefusalFor(harnessIdOf(i.after)));
    // Or §18a item 3: an agent may not add a kit an agent or profile outside a sandbox carries. The schema passed, so each
    // entry is a kit name (never a value).
    const had = new Set(strs(i.before?.yaml.kits));
    for (const [n, k] of kits.entries())
      if (!had.has(k) && i.localKits.has(k)) issue(yamlFile, KIT_LOCAL_REFUSAL, `kits.${n}`);
  }
  return out;
}
