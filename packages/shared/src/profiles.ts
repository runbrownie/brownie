import { z } from "zod";
import { browserConfigSchema, browserYamlSchema, toBrowserConfig } from "./browser-config.ts";
import { capabilityViewSchema } from "./capabilities.ts";
import { addInLayerEnvIssues, envMapSchema, secretsMapSchema, strict } from "./config-base.ts";
import { dockerConfigSchema, dockerYamlSchema, toDockerConfig } from "./docker-config.ts";
import { harnessIdSchema, isForeignYamlKey } from "./harnesses/index.ts";
import { kitsListSchema } from "./kits.ts";
import { MSG } from "./messages.ts";
import { modelSchema } from "./models.ts";
import { hostSkillSchema, nameSchema } from "./names.ts";
import { REF_PATTERN } from "./ref.ts";
import { runnerViewSchema } from "./runners.ts";

/** An effort's shape only: which ones a harness and model accept is the validator's (`validateConfigWrite`, spec §13.6). */
export const effortSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "Use a lowercase effort name.");
/** The files a profile folder holds; the harness-owned ones (`HARNESS_CONFIG_FILES`) are checked against this list in tests. */
export const PROFILE_FILES = [
  "profile.yaml",
  "AGENTS.md",
  "settings.json",
  "codex.toml",
  "mcp.json",
] as const;
export type ProfileFile = (typeof PROFILE_FILES)[number];
export const profileFileSchema = z.enum(PROFILE_FILES);

// The Docker image reference grammar (distribution/reference): `[registry[:port]/]path[:tag][@algo:hex]`.
const domainPart = "(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])";
const pathPart = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_REF = new RegExp(
  `^(?:${domainPart}(?:\\.${domainPart})*(?::[0-9]+)?/)?${pathPart}(?:/${pathPart})*` +
    "(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?" +
    // Only the digest Docker accepts: a malformed one is a validation error, not a Docker 400.
    "(?:@sha256:[0-9a-f]{64})?$",
);
/** An image reference only (no `..`, whitespace, `?` or `#`): it reaches Docker API paths that aren't encoded. */
export const imageRefSchema = z.string().max(255).regex(IMAGE_REF, "Not a valid image reference.");

export const PROFILE_DESCRIPTION_MSG = {
  empty: "Add a one-line description.",
  tooLong: "200 characters at most.",
  oneLine: "One line only.",
} as const;
/** A profile's one-line description: trimmed, 1 to 200 characters, no line break. */
export const profileDescriptionSchema = z
  // A missing description is the empty one (Review Focus 1), not zod's type message.
  .string({ error: PROFILE_DESCRIPTION_MSG.empty })
  .trim()
  .min(1, PROFILE_DESCRIPTION_MSG.empty)
  .max(200, PROFILE_DESCRIPTION_MSG.tooLong)
  .refine((s) => !/[\r\n]/.test(s), PROFILE_DESCRIPTION_MSG.oneLine);

/**
 * A human's explicit acknowledgement of a harness's risk on a runner that isn't sandboxed (spec §13.1): the harness's
 * `localRisk` id ("codex-local"), carried by the write that creates or moves an agent or profile onto such a runner.
 * Never stored.
 */
export const acknowledgedRiskSchema = z.string().min(1).max(64);
const displayNameSchema = z.string().trim().min(1).max(80);

export const profileConfigSchema = z.object({
  displayName: displayNameSchema,
  description: profileDescriptionSchema,
  harness: harnessIdSchema,
  /** A creation-time seed for the agent's runner (runners spec §6.3), never a run-time layer. */
  runner: nameSchema.optional(),
  image: imageRefSchema.optional(),
  permissionMode: z.enum(["auto", "bypass"]),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  /** A credential of this profile's harness, which a child spawned from it runs on (spec §8). */
  credential: nameSchema.optional(),
  skills: z.array(hostSkillSchema),
  kits: z.array(nameSchema),
  secrets: z.record(z.string(), z.string()),
  env: z.record(z.string(), z.string()),
  warmWindowMinutes: z.number().int().min(1).max(1440).optional(),
  /** The Browser setting (humans only); absent when the profile doesn't write it. */
  browser: browserConfigSchema.optional(),
  /** The Docker inside setting (humans only); absent when the profile doesn't write it. */
  docker: dockerConfigSchema.optional(),
});
export type ProfileConfig = z.infer<typeof profileConfigSchema>;
/** What the `profiles` index stores: the config plus the real folder names under `skills/`. */
export type ProfileIndexed = ProfileConfig & { bundledSkills: string[] };

/** The field schemas of profile.yaml, with no defaults and no transform. agent.yaml (agent-config.ts) picks from this shape. */
export const profileYamlShape = {
  display_name: displayNameSchema,
  description: profileDescriptionSchema,
  harness: harnessIdSchema,
  runner: nameSchema.optional(),
  image: imageRefSchema.optional(),
  permission_mode: z.enum(["auto", "bypass"]).optional(),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  credential: nameSchema.optional(),
  skills: z.array(hostSkillSchema).max(200).optional(),
  kits: kitsListSchema.optional(),
  secrets: secretsMapSchema.optional(),
  env: envMapSchema.optional(),
  warm_window_minutes: z.number().int().min(1).max(1440).optional(),
  browser: browserYamlSchema.optional(),
  docker: dockerYamlSchema.optional(),
};

/**
 * profile.yaml as written (snake_case, strict), transformed into ProfileConfig. The folder name is permanent and not
 * a key: it is the default display name.
 */
export const profileYamlSchema = (name: string) =>
  strict(
    {
      ...profileYamlShape,
      display_name: profileYamlShape.display_name.optional(),
      permission_mode: profileYamlShape.permission_mode.default("auto"),
      skills: profileYamlShape.skills.default([]),
      kits: kitsListSchema.default([]),
      secrets: profileYamlShape.secrets.default({}),
      env: envMapSchema.default({}),
    },
    isForeignYamlKey,
  )
    .superRefine(addInLayerEnvIssues)
    .transform(
      (y): ProfileConfig => ({
        displayName: y.display_name ?? name,
        description: y.description,
        harness: y.harness,
        ...(y.runner ? { runner: y.runner } : {}),
        ...(y.image ? { image: y.image } : {}),
        permissionMode: y.permission_mode,
        ...(y.model ? { model: y.model } : {}),
        ...(y.effort ? { effort: y.effort } : {}),
        ...(y.credential ? { credential: y.credential } : {}),
        skills: y.skills,
        kits: y.kits,
        secrets: y.secrets,
        env: y.env,
        ...(y.warm_window_minutes !== undefined
          ? { warmWindowMinutes: y.warm_window_minutes }
          : {}),
        ...(y.browser ? { browser: toBrowserConfig(y.browser) } : {}),
        ...(y.docker ? { docker: toDockerConfig(y.docker) } : {}),
      }),
    );
export const parseProfileYaml = (name: string, y: unknown) => profileYamlSchema(name).safeParse(y);

export const profileIssueSchema = z.object({
  severity: z.enum(["error", "warning"]),
  file: z.enum([...PROFILE_FILES, "agent.yaml", "persona.md", "kit.yaml", "skills", "files"]),
  message: z.string(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  path: z.string().optional(),
});
export type ProfileIssue = z.infer<typeof profileIssueSchema>;

export const profileSummarySchema = z.object({
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  /** The runner profile.yaml names, when it does: a creation seed for New agent. */
  runner: runnerViewSchema.optional(),
  /** Absent only when profile.yaml doesn't parse: the Create form lists a harness's own profiles. */
  harness: harnessIdSchema.optional(),
  /** The credential the profile names, when it does. */
  credential: nameSchema.optional(),
  /** Claude Code's only: Codex has no permission mode. */
  permissionMode: z.enum(["auto", "bypass"]).optional(),
  errors: z.number().int(),
  warnings: z.number().int(),
  /** How many agents list it in `may_spawn`. */
  spawnableBy: z.number().int().nonnegative(),
  /** The sorted env names of the profile's own `secrets` map (the consent note when spawning from it). */
  secretEnvNames: z.array(z.string()),
});
export const profilesListSchema = z.object({
  dir: z.string(),
  profiles: z.array(profileSummarySchema),
});
export const profileFileStateSchema = z.object({
  file: profileFileSchema,
  content: z.string().nullable(),
  hash: z.string().nullable(),
});
export const profileDetailSchema = z.object({
  name: z.string(),
  path: z.string(),
  config: profileConfigSchema.optional(),
  files: z.array(profileFileStateSchema),
  issues: z.array(profileIssueSchema),
  /** The agents whose `may_spawn` lists it (archived ones too). */
  spawnableBy: z.array(z.object({ ref: z.string(), handle: z.string(), archived: z.boolean() })),
  /** The folder's `avatar.svg` version (null when absent or rejected) and whether it is over 256 KB. */
  avatar: z.object({ version: z.string().nullable(), tooLarge: z.boolean() }),
  /**
   * What a child spawned from it carries (spec §7.2): `default`, its kits in order, its own. Kit projects are left
   * out (a child's projects are its spawner's). Absent while profile.yaml doesn't parse.
   */
  capabilities: capabilityViewSchema.optional(),
});
export type ProfileDetail = z.infer<typeof profileDetailSchema>;
export const profileDetailResponseSchema = z.object({ profile: profileDetailSchema });
/** The web's static route beside `/profiles/$name` (`/profiles/new`). A profile with this name would be
 *  unreachable by URL, so creation refuses it. */
export const RESERVED_PROFILE_NAMES: readonly string[] = ["new"];
export const isReservedProfileName = (name: string) => RESERVED_PROFILE_NAMES.includes(name);
/** Create copies `from` (a profile) or `fromAgent` (an agent's config), never both. */
export const createProfileBodySchema = z
  .object({
    name: nameSchema.refine((n) => !isReservedProfileName(n), MSG.nameReserved),
    displayName: z.string().trim().min(1).max(80).optional(),
    description: profileDescriptionSchema,
    /** The new scaffold's harness. A copy takes its source's, which it can't differ from. */
    harness: harnessIdSchema.optional(),
    from: nameSchema.optional(),
    fromAgent: z.string().regex(REF_PATTERN).optional(),
    /** Required to copy a profile or agent whose harness has a `localRisk` onto a runner that isn't sandboxed (spec §13.1). */
    acknowledgedRisk: acknowledgedRiskSchema.optional(),
  })
  .refine((b) => b.from === undefined || b.fromAgent === undefined, {
    message: "Pick a profile or an agent to copy, not both.",
    path: ["fromAgent"],
  })
  .refine((b) => b.harness !== undefined || b.from !== undefined || b.fromAgent !== undefined, {
    message: "Pick a harness.",
    path: ["harness"],
  });
export const putProfileFileBodySchema = z.object({
  content: z.string().max(512 * 1024),
  baseHash: z.string().nullable(),
  acknowledgedRisk: acknowledgedRiskSchema.optional(),
});
export const putProfileFileResponseSchema = z.object({
  hash: z.string(),
  issues: z.array(profileIssueSchema),
});
export const validateProfileBodySchema = z.object({
  file: profileFileSchema,
  content: z.string().max(512 * 1024),
});
export const issuesResponseSchema = z.object({ issues: z.array(profileIssueSchema) });
