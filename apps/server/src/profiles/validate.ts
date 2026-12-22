import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import {
  CONFIG_MSG,
  type ConfigDoc,
  ENV_NAME,
  foreignConfigFile,
  HARNESS_CONFIG_FILES,
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  isReservedEnvName,
  KIT_MSG,
  MCP_SECRET_MSG,
  MSG,
  type ProfileConfig,
  type ProfileFile,
  type ProfileIssue,
  planMcpSecrets,
  profileYamlSchema,
  schemaIssueMessage,
  settingsEnvRefused,
  tier1EnvIssues,
} from "@brownie/shared";
import { credentialHarnessIssue } from "../agents/config-validate.ts";
import { type LibraryIndex, skillProblem } from "../library/library-index.ts";
import { redactOutput } from "../redact.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { parseCodexToml, parseJson, parseYaml } from "./parse.ts";

/** A profile's bypass mode on a runner that isn't sandboxed (runners spec §5.3). */
export const BYPASS_NEEDS_SANDBOX = "permission_mode: bypass needs a sandboxed runner.";

export interface ValidationContext {
  secrets: Set<string>;
  /** Each credential's name with the harness it is for: a profile's `credential` must be one of its own harness. */
  credentials: Map<string, HarnessId>;
  /** The valid kits a `kits:` entry may name (`KitIndex.validNames`). */
  kits: Set<string>;
  /** Where every listed skill is resolved (spec §6.6). */
  library: Pick<LibraryIndex, "resolveSkill">;
  /** The live runners: the named runner's status (a warning when it is off) and its `sandboxed` capability (bypass). */
  runners: Pick<RunnerRegistry, "get" | "status">;
}

/**
 * How a missing secret key or kit is judged: refused at a write (every write path), a warning at the index scan, so a
 * profile stays valid and spawnable when a secret or kit it uses is deleted, and nothing needs a rescan when one is
 * re-created. A spawned child's start fails closed on it like any agent's.
 */
export type SecretCheck = "write" | "scan";

export interface EffectiveContext extends ValidationContext {
  /** The profile folder, for the `skills/` link checks and the bundled skill names. */
  profileDir?: string;
  /** The profile's folder name, for the credential refusal. */
  profileName?: string;
  mode: SecretCheck;
}

const RESERVED_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  ".claude",
  ".claude-config",
  ".mcp.json",
  ".brownie",
  "projects",
].map((n) => n.toLowerCase());

/** A profile's documents by name, as stored or as they would be written; an absent one is missing. */
export type ProfileTexts = Partial<Record<ProfileFile, string>>;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const segment = (s: string): string | number => (/^\d+$/.test(s) ? Number(s) : s);

const FILE_OF = { profile: "profile.yaml", settings: "settings.json", mcp: "mcp.json" } as const;
type Root = keyof typeof FILE_OF;

const plainRefs = (v: string): string[] =>
  [...v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1] as string);

/** Names of the entries of `<dir>/skills` (the bundled skills), and the errors for links and non-folders. */
async function bundledSkillNames(dir: string | undefined, issues: ProfileIssue[]) {
  const names = new Set<string>();
  if (!dir) return names;
  const root = path.join(dir, "skills");
  const link = (message: string) => issues.push({ severity: "error", file: "skills", message });
  const top = await lstat(root).catch(() => undefined);
  if (!top) return names;
  if (!top.isDirectory()) {
    link("skills/ must be a folder, not a link.");
    return names;
  }
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (name.startsWith(".")) continue;
    const st = await lstat(path.join(root, name)).catch(() => undefined);
    if (st?.isDirectory()) names.add(name);
    else link(`skills/${name} must be a folder, not a link.`);
  }
  return names;
}

/**
 * The semantic rules for a profile's config document. Paths are rooted at `profile.`, `settings.` or `mcp.`.
 * Messages never carry a value.
 */
export async function validateEffective(
  doc: ConfigDoc,
  ctx: EffectiveContext,
): Promise<ProfileIssue[]> {
  const issues: ProfileIssue[] = [];
  // The document's settings are the harness's own file's (Codex: codex.toml): issues name that file.
  const harnessId = harnessIdSchema.safeParse(doc.yaml.harness);
  const settingsFile =
    (harnessId.success ? HARNESSES[harnessId.data].configFiles[0] : undefined) ?? "settings.json";
  const add = (
    severity: ProfileIssue["severity"],
    root: Root,
    at: (string | number)[],
    message: string,
  ) =>
    // Some messages and paths carry a key the user wrote (an env var name) that matched its name
    // rule, so a pasted token can pass as one: redact token shapes rather than echo them.
    issues.push({
      severity,
      file: (root === "settings" ? settingsFile : FILE_OF[root]) as ProfileIssue["file"],
      message: redactOutput(message),
      path: redactOutput([root, ...at].join(".")),
    });

  // The folder name only defaults the display name, which no rule below reads.
  const parsed = profileYamlSchema("").safeParse(doc.yaml);
  if (parsed.success) {
    const config = parsed.data;
    const t = (severity: ProfileIssue["severity"], at: (string | number)[], message: string) =>
      add(severity, "profile", at, message);

    const bundled = await bundledSkillNames(ctx.profileDir, issues);
    for (const [i, n] of config.skills.entries()) {
      // The §7.2 in-layer rule: a skill is defined once per layer, whether or not the Library has it.
      if (bundled.has(n)) {
        issues.push({
          severity: "error",
          file: "skills",
          message: `${n} is bundled here and listed from the Library: pick one.`,
          path: `profile.skills.${i}`,
        });
        continue;
      }
      const found = await ctx.library.resolveSkill(n);
      if (!found.ok) t("error", ["skills", i], skillProblem(n, found));
    }
    // A runner that isn't sandboxed (runners spec §5.3; a name that isn't a live runner counts as one): a warning
    // while it is unavailable (the Host gate off, no such runner), and no bypass on it.
    if (
      config.runner !== undefined &&
      !(ctx.runners.get(config.runner)?.isolation.capabilities.sandboxed ?? false)
    ) {
      const status = ctx.runners.status(config.runner);
      if (status.state === "unavailable") t("warning", ["runner"], status.reason);
      if (config.permissionMode === "bypass") t("error", ["permission_mode"], BYPASS_NEEDS_SANDBOX);
    }

    // `secrets:` (ENV: key, spec §6): past env tier 1 (below; tier 2 is the agent policy's), the key must name a
    // secret. Constant messages only: a pasted token could stand in for the name or the key.
    for (const [name, key] of Object.entries(config.secrets))
      if (!isReservedEnvName(name) && !ctx.secrets.has(key))
        t(ctx.mode === "write" ? "error" : "warning", ["secrets", name], MSG.noSuchSecret);
    // The browser's proxy password names a secret too (browser spec §9): the same rule and constant.
    const proxyPassword = config.browser?.proxy?.password;
    if (proxyPassword !== undefined && !ctx.secrets.has(proxyPassword))
      t(
        ctx.mode === "write" ? "error" : "warning",
        ["browser", "proxy", "password"],
        MSG.noSuchSecret,
      );
    // A credential of the profile's own harness (spec §8); constant messages, like a secret key. A deleted one warns
    // at the scan, like a deleted secret.
    if (config.credential !== undefined) {
      const harness = ctx.credentials.get(config.credential);
      if (harness === undefined)
        t(ctx.mode === "write" ? "error" : "warning", ["credential"], MSG.noSuchCredential);
      else {
        const mismatch = credentialHarnessIssue(
          { name: config.credential, harness },
          `profile ${ctx.profileName ?? ""}`.trim(),
          config.harness,
        );
        if (mismatch) t("error", ["credential"], mismatch);
      }
    }
    // A missing or invalid kit: the same rule as a missing secret. The message names no kit.
    for (const [i, k] of config.kits.entries())
      if (!ctx.kits.has(k))
        t(ctx.mode === "write" ? "error" : "warning", ["kits", i], KIT_MSG.noSuchKit);
  }

  const s = (message: string, at: (string | number)[], severity: ProfileIssue["severity"]) =>
    add(severity, "settings", at, message);
  if (isObj(doc.settings.permissions) && doc.settings.permissions.defaultMode !== undefined)
    s("permissions.defaultMode is set by Brownie.", ["permissions", "defaultMode"], "error");
  // Env has one home, profile.yaml's `env:` (spec §7.3).
  if (settingsEnvRefused(doc.settings))
    s('settings.json can\'t hold "env": set environment in profile.yaml.', ["env"], "error");
  const env = isObj(doc.yaml.env) ? doc.yaml.env : {};
  // A name that fails the name rule may be a pasted value: never echo it.
  for (const name of Object.keys(env))
    if (!ENV_NAME.test(name)) add("error", "profile", ["env"], CONFIG_MSG.envName);
  // Env tier 1, the same rule as a kit's and an agent's. A malformed name is the schema's issue (above for env:, the
  // schema's for secrets:): not reported again here.
  const named = (m: unknown) =>
    Object.fromEntries(Object.entries(isObj(m) ? m : {}).filter(([name]) => ENV_NAME.test(name)));
  for (const t of tier1EnvIssues({
    env: named(env),
    secrets: named(doc.yaml.secrets),
    mcpServers: doc.mcp.mcpServers,
  }))
    add("error", t.file === "mcp" ? "mcp" : "profile", t.path, t.message);

  const servers = doc.mcp.mcpServers;
  if (Object.hasOwn(servers, "brownie"))
    add("error", "mcp", ["mcpServers", "brownie"], 'The MCP server name "brownie" is reserved.');
  const known = new Set<string>([
    ...Object.keys(isObj(doc.yaml.secrets) ? doc.yaml.secrets : {}),
    ...Object.keys(env),
  ]);
  // A secret that can't reach a server (spec 5.5): a warning, the save still succeeds.
  const secretNames = new Set(Object.keys(named(doc.yaml.secrets)));
  for (const [name, server] of Object.entries(servers)) {
    const plan = planMcpSecrets(server, secretNames);
    if (plan.kind === "refused")
      add("warning", "mcp", ["mcpServers", name, ...plan.path], MCP_SECRET_MSG[plan.reason]);
    if (!isObj(server)) continue;
    for (const part of ["env", "headers"] as const) {
      const values = server[part];
      if (!isObj(values)) continue;
      for (const [key, v] of Object.entries(values))
        if (typeof v === "string")
          for (const ref of new Set(plainRefs(v)))
            if (!known.has(ref))
              add(
                "warning",
                "mcp",
                ["mcpServers", name, part, key],
                `${ref} isn't a secret or env var here.`,
              );
    }
  }
  return issues;
}

/**
 * A profile: its documents (`texts`), and under `dir` the trees that stay on disk (`skills/`, `files/`). `name` is the
 * profile's name.
 */
export async function validateProfile(
  texts: ProfileTexts,
  dir: string,
  folderName: string,
  ctx: ValidationContext & { mode: SecretCheck },
): Promise<{
  config?: ProfileConfig;
  issues: ProfileIssue[];
  yaml: Record<string, unknown>;
  /** The real folders under `skills/`, sorted. */
  bundledSkills: string[];
  settings: Record<string, unknown>;
  mcp: { mcpServers: Record<string, unknown> };
}> {
  const issues: ProfileIssue[] = [];
  const add = (i: ProfileIssue) => issues.push(i);
  const err = (file: ProfileIssue["file"], message: string, extra: Partial<ProfileIssue> = {}) =>
    add({ severity: "error", file, message, ...extra });

  let settings: Record<string, unknown> = {};
  let mcp: { mcpServers: Record<string, unknown> } = { mcpServers: {} };
  let config: ProfileConfig | undefined;
  let yaml: Record<string, unknown> = {};

  const yamlText = texts["profile.yaml"];
  const agentsText = texts["AGENTS.md"];
  const fileTexts = new Map<string, string | undefined>();
  for (const f of HARNESS_CONFIG_FILES) fileTexts.set(f, texts[f as ProfileFile]);
  const mcpText = texts["mcp.json"];

  // profile.yaml
  let lineOf: (p: (string | number)[]) => number | undefined = () => undefined;
  if (yamlText === undefined) err("profile.yaml", "profile.yaml is missing.");
  else {
    const y = parseYaml(yamlText);
    lineOf = y.lineOf;
    if (y.error)
      err("profile.yaml", y.error.message, { line: y.error.line, column: y.error.column });
    else {
      const parsed = profileYamlSchema(folderName).safeParse(y.value ?? {});
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const p = issue.path.map((s) => (typeof s === "symbol" ? String(s) : s));
          err("profile.yaml", redactOutput(schemaIssueMessage(p.join("."), issue.message)), {
            line: lineOf(p),
            path: redactOutput(["profile", ...p].join(".")),
          });
        }
      } else config = parsed.data;
      if (isObj(y.value)) yaml = y.value;
    }
  }

  // AGENTS.md
  if (agentsText === undefined) err("AGENTS.md", "AGENTS.md is missing.");

  // The harness-owned file (spec §9.1): the harness's own is the doc's `settings`; another harness's is refused.
  const harness = harnessIdSchema.safeParse(yaml.harness);
  if (harness.success) {
    const own = HARNESSES[harness.data].configFiles[0];
    for (const f of HARNESS_CONFIG_FILES)
      if (f !== own && fileTexts.get(f) !== undefined)
        err(f as ProfileIssue["file"], foreignConfigFile(harness.data, f));
    const text = own ? fileTexts.get(own) : undefined;
    if (text !== undefined && own === "codex.toml") settings = parseCodexToml(text, err);
    else if (text !== undefined) settings = parseSettingsJson(text, err);
  } else {
    const text = fileTexts.get("settings.json");
    if (text !== undefined) settings = parseSettingsJson(text, err);
  }

  // mcp.json
  if (mcpText !== undefined) {
    const m = parseJson(mcpText);
    if (m.error) err("mcp.json", m.error.message, { line: m.error.line, column: m.error.column });
    else if (!isObj(m.value) || !isObj(m.value.mcpServers))
      err("mcp.json", 'mcp.json needs a top-level "mcpServers" object.');
    else {
      mcp = { ...m.value, mcpServers: m.value.mcpServers };
    }
  }

  // Semantic rules (validateEffective).
  const effective = await validateEffective(
    { yaml, settings, mcp },
    {
      ...ctx,
      profileDir: dir,
      profileName: folderName,
    },
  );
  for (const i of effective)
    add(
      (i.file === "profile.yaml" || i.file === "skills") && i.path?.startsWith("profile.")
        ? { ...i, line: lineOf(i.path.slice("profile.".length).split(".").map(segment)) }
        : i,
    );

  for (const entry of await readdir(path.join(dir, "files")).catch(() => [] as string[]))
    if (RESERVED_FILES.includes(entry.toLowerCase()))
      err("files", `files/${entry} would overwrite a file Brownie manages.`, {
        path: `files/${entry}`,
      });

  // Link and non-folder entries are reported by validateEffective above; here only the names.
  const bundledSkills = [...(await bundledSkillNames(dir, []))].sort();
  return { ...(config ? { config } : {}), issues, yaml, settings, mcp, bundledSkills };
}

/** settings.json: a JSON object that can't hold "env". */
function parseSettingsJson(
  text: string,
  err: (file: ProfileIssue["file"], message: string, extra?: Partial<ProfileIssue>) => void,
): Record<string, unknown> {
  const s = parseJson(text);
  if (s.error)
    err("settings.json", s.error.message, { line: s.error.line, column: s.error.column });
  else if (!isObj(s.value)) err("settings.json", "JSON: settings.json must be an object.");
  else return s.value;
  return {};
}
