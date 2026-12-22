import { z } from "zod";
import { toBrowserConfig } from "./browser-config.ts";
import {
  addInLayerEnvIssues,
  CONFIG_LIMITS,
  envMapSchema,
  gitMapSchema,
  isRecord,
  strict,
} from "./config-base.ts";
import { toDockerConfig } from "./docker-config.ts";
import {
  HARNESS_CONFIG_FILES,
  HARNESSES,
  type HarnessId,
  isForeignYamlKey,
} from "./harnesses/index.ts";
import { hostSkillSchema, nameSchema } from "./names.ts";
import { profileYamlShape } from "./profiles.ts";

/**
 * The documents an agent's configuration lives in (`config_documents`, owned by its principal id). Of the
 * harness-owned files (`settings.json`, `codex.toml`) a config holds only its own harness's (spec §9.1).
 */
export const AGENT_CONFIG_FILES = [
  "agent.yaml",
  "persona.md",
  "settings.json",
  "mcp.json",
  "codex.toml",
] as const;
export type AgentConfigFile = (typeof AGENT_CONFIG_FILES)[number];

/**
 * The files an agent of this harness can hold: the neutral ones and its own harness-owned file (Codex `codex.toml`,
 * Claude Code `settings.json`). Every file while the harness is unknown (a hand-broken agent.yaml).
 */
export const agentConfigFilesFor = (
  harness: HarnessId | null | undefined,
): readonly AgentConfigFile[] =>
  harness
    ? AGENT_CONFIG_FILES.filter(
        (f) => !HARNESS_CONFIG_FILES.includes(f) || HARNESSES[harness].configFiles.includes(f),
      )
    : AGENT_CONFIG_FILES;

const list = <T extends z.ZodType>(item: T) => z.array(item).max(CONFIG_LIMITS.listItems);

/**
 * agent.yaml as written (snake_case, strict), transformed into AgentYaml. Not here on purpose: `chief_of_staff`, `description`
 * and `may_spawn` (identity and authority live in the database, ADR 0025).
 */
export const agentYamlSchema = strict(
  {
    harness: profileYamlShape.harness,
    /** The runner, resolved once at creation and written here (runners spec §6.3); never layered from kits. */
    runner: nameSchema,
    model: profileYamlShape.model,
    effort: profileYamlShape.effort,
    image: profileYamlShape.image,
    warm_window_minutes: profileYamlShape.warm_window_minutes,
    permission_mode: z.enum(["auto", "bypass"]).default("auto"),
    credential: nameSchema.optional(),
    projects: list(nameSchema).default([]),
    may_spawn: list(nameSchema).default([]),
    skills: list(hostSkillSchema).default([]),
    kits: profileYamlShape.kits.default([]),
    env: envMapSchema.default({}),
    secrets: profileYamlShape.secrets.default({}),
    /** Git host -> secret key: the token `bwn git-credential` hands git for that host (runners spec §10.4). */
    git: gitMapSchema.default({}),
    browser: profileYamlShape.browser,
    docker: profileYamlShape.docker,
  },
  isForeignYamlKey,
)
  .superRefine(addInLayerEnvIssues)
  .transform((y) => ({
    harness: y.harness,
    runner: y.runner,
    ...(y.model ? { model: y.model } : {}),
    ...(y.effort ? { effort: y.effort } : {}),
    ...(y.image ? { image: y.image } : {}),
    ...(y.warm_window_minutes !== undefined ? { warmWindowMinutes: y.warm_window_minutes } : {}),
    permissionMode: y.permission_mode,
    ...(y.credential ? { credential: y.credential } : {}),
    projects: y.projects,
    maySpawn: y.may_spawn,
    skills: y.skills,
    kits: y.kits,
    env: y.env,
    secrets: y.secrets,
    git: y.git,
    ...(y.browser ? { browser: toBrowserConfig(y.browser) } : {}),
    ...(y.docker ? { docker: toDockerConfig(y.docker) } : {}),
  }));
export type AgentYaml = z.output<typeof agentYamlSchema>;

/** `settings.json` may not hold `env`: environment lives in agent.yaml / profile.yaml `env:` (spec §7.3). */
export const settingsEnvRefused = (settings: unknown): boolean =>
  isRecord(settings) && Object.hasOwn(settings, "env");
