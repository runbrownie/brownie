import { z } from "zod";
import { AGENT_CONFIG_FILES } from "./agent-config.ts";
import { MAX_BODY_BYTES } from "./agents.ts";
import { CONFIG_LIMITS } from "./config-base.ts";
import { HARNESSES, harnessIdSchema } from "./harnesses/index.ts";
import { KIT_FILES } from "./kits.ts";
import { nameSchema } from "./names.ts";
import { acknowledgedRiskSchema, createProfileBodySchema, profileFileSchema } from "./profiles.ts";
import { projectArg } from "./projects.ts";
import { secretDisplayNameSchema } from "./settings.ts";

/**
 * MCP inputs of the org tools (I7 spec §7.1; snake_case like the task tools). Names stay loose strings: the services
 * judge them and answer with the same sentence a human gets. Parameter semantics only; rules live in CLAUDE.md.
 */
const ref = z.string().trim().min(1).max(80);
const principalRef = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .describe("An agent or person: their mention <@ref|handle>, ref, or @handle");

/**
 * The human path's `acknowledgedRisk` (spec §13.1): the harness's own local-risk id, asked for only by a harness that
 * declares one, when a write makes an agent or profile run locally. Listed from the registry, never a harness name.
 */
const acknowledgedRisk = acknowledgedRiskSchema.optional().describe(
  `Only when this makes an agent or profile run locally on a harness that asks for an acknowledgement, and your owner agreed: that harness's risk id (${Object.values(
    HARNESSES,
  )
    .flatMap((h) => (h.localRisk ? [`${h.label}: ${h.localRisk}`] : []))
    .join("; ")}). Others need none.`,
);

export const getProfileToolSchema = z.object({ name: ref.describe("The profile's name") });

/** Refused while any agent's may_spawn names the profile (spec §14); the name is permanent, so there is no rename. */
export const deleteProfileToolSchema = z.strictObject({ name: ref.describe("The profile's name") });

export const getAgentToolSchema = z.object({ target: principalRef });

/** B3 §8.1 (Q61): `confirm` agrees to what ends with the agent (its sessions, or a session's working spawned agents). */
export const archiveAgentToolSchema = z.object({
  target: principalRef,
  confirm: z
    .boolean()
    .optional()
    .describe(
      "true to also end what the refusal named: its sessions, or its working spawned agents",
    ),
});

/** Create copies the profile into the new agent's config files (spec §8.1); config is changed with write_agent_file. */
export const createAgentToolSchema = z.strictObject({
  handle: ref.describe("The new agent's handle"),
  reports_to: ref
    .optional()
    .describe(
      "Who it reports to: an agent or a person, as their mention <@ref|handle>, ref, or @handle. Default: your owner.",
    ),
  harness: harnessIdSchema.describe(
    "The agent's harness: claude (Claude Code) or codex (Codex). Fixed for good; with profile it must be the profile's.",
  ),
  profile: ref.optional().describe("A profile's name to copy in (default: none, a blank agent)"),
  display_name: z.string().trim().min(1).max(80).optional().describe("Default: the handle"),
  description: z.string().trim().max(500).optional(),
  credential: ref
    .optional()
    .describe(
      "A credential's name. Optional when the team has exactly one credential; otherwise required.",
    ),
  kits: z
    .array(ref)
    .optional()
    .describe("Kit names, after the default kit (default: the profile's)"),
  may_spawn: z
    .array(ref)
    .optional()
    .describe("Profile names it may spawn (default: none, so it gets no spawn tools)"),
  runner: ref
    .optional()
    .describe(
      "The runner's name, e.g. this-machine-docker (sandboxed) or this-machine-host (full access to the host). Default: the profile's, else a kit's, else the team's default runner. Fixed at creation.",
    ),
  acknowledged_risk: acknowledgedRisk,
  projects: z
    .array(projectArg)
    .max(100)
    .optional()
    .describe("Projects to add it to, by name (default: none)"),
});

/** Identity only: configuration is the agent's files, changed with write_agent_file (spec §11). */
export const updateAgentToolSchema = z.strictObject({
  target: principalRef,
  display_name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  reports_to: ref
    .optional()
    .describe(
      "Who it reports to now: an agent or a person, as their mention <@ref|handle>, ref, or @handle",
    ),
});

/** A persona (an agent's `persona.md`, a profile's `AGENTS.md`) through a tool is at most this many bytes, so the
 * JSON-escaped call fits the MCP body limit. */
export const AGENTS_MD_MAX_BYTES = 256 * 1024;

const agentsMdFits = (v: { file: string; content: string }, ctx: z.RefinementCtx) => {
  if (
    (v.file === "AGENTS.md" || v.file === "persona.md") &&
    new TextEncoder().encode(v.content).length > AGENTS_MD_MAX_BYTES
  )
    ctx.addIssue({ code: "custom", path: ["content"], message: `${v.file} is at most 256 KiB.` });
};

/** One of an agent's config files, replaced whole (spec §11): the only way to change an agent's configuration. */
export const writeAgentFileToolSchema = z
  .strictObject({
    target: principalRef,
    file: z
      .enum(AGENT_CONFIG_FILES)
      .describe("Which config file (settings.json for Claude Code, codex.toml for Codex)"),
    content: z.string().max(CONFIG_LIMITS.bytes).describe("The whole new content of the file"),
    base_hash: z
      .string()
      .nullable()
      .describe("The file's hash get_agent gave you; null only for a file that doesn't exist yet"),
    acknowledged_risk: acknowledgedRisk,
  })
  .superRefine(agentsMdFits);

/** I7 §9.1: `restart_agent`; the note is an ordinary message, at most the message body limit. */
export const restartAgentToolSchema = z.object({
  target: principalRef.describe(
    "A direct report: their mention <@ref|handle>, ref, or @handle; a Chief of Staff: any agent",
  ),
  note: z
    .string()
    .refine(
      (s) => new TextEncoder().encode(s).length <= MAX_BODY_BYTES,
      "The note is larger than 64 KB.",
    )
    .optional()
    .describe("A message to the target, sent after the restart"),
  force: z
    .boolean()
    .optional()
    .describe("Restart even when background tasks or crons would be stopped"),
});

export const listLibraryToolSchema = z.object({
  query: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Case-insensitive substring of a name or description"),
});

/** Every list in `list_library` is cut here, with `more: true` and a note to narrow `query`. */
export const LIBRARY_LIST_MAX = 200;

/** A new scaffold, a copy of a profile (`from`) or Save as profile (`from_agent`, spec §8.2). */
export const createProfileToolSchema = z
  .strictObject({
    name: createProfileBodySchema.shape.name.describe(
      "The new profile's name; it can't be changed later",
    ),
    display_name: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe("The profile's display name (default: its name)"),
    description: createProfileBodySchema.shape.description.describe(
      "One line on what the profile is for",
    ),
    harness: harnessIdSchema.describe(
      "The profile's harness: claude (Claude Code) or codex (Codex). Fixed for good; with from or from_agent it must be the source's.",
    ),
    credential: nameSchema
      .optional()
      .describe(
        "A credential of the profile's harness for a child spawned from it to run on (a new scaffold only)",
      ),
    from: ref
      .optional()
      .describe("A profile to copy its files and skills from (default: a new scaffold)"),
    from_agent: principalRef
      .optional()
      .describe(
        "An agent to copy its config from, without its credential and may_spawn: their mention <@ref|handle>, ref, or @handle (not with from)",
      ),
    acknowledged_risk: acknowledgedRisk,
  })
  .refine((b) => b.from === undefined || b.from_agent === undefined, {
    message: "Pick a profile or an agent to copy, not both.",
    path: ["from_agent"],
  })
  .refine(
    (b) => b.credential === undefined || (b.from === undefined && b.from_agent === undefined),
    {
      message: "A copy keeps its source's credential: set it in profile.yaml.",
      path: ["credential"],
    },
  );

export const writeProfileFileToolSchema = z
  .strictObject({
    name: ref.describe("The profile's name"),
    file: profileFileSchema.describe("Which of the four files"),
    content: z
      .string()
      .max(512 * 1024)
      .describe("The whole new content of the file"),
    base_hash: z
      .string()
      .nullable()
      .describe("The hash get_profile gave you; null only for a file that doesn't exist yet"),
    acknowledged_risk: acknowledgedRisk,
  })
  .superRefine(agentsMdFits);

export const getKitToolSchema = z.object({ name: ref.describe("The kit's name") });

/** Refused for `default` and while any agent (archived ones too) or profile carries the kit; there is no rename. */
export const deleteKitToolSchema = z.strictObject({ name: ref.describe("The kit's name") });

/** A new kit.yaml with the identity given, or a copy of a kit (`from`) with its mcp.json and skills (spec §5). */
export const createKitToolSchema = z.strictObject({
  name: ref.describe("The new kit's name; it can't be changed later"),
  display_name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe("The kit's display name (default: its name)"),
  // Loose like the create body: the kit's own copy (one line, under 200 characters) comes from the service.
  description: z.string().max(400).optional().describe("One line on what the kit gives an agent"),
  from: ref
    .optional()
    .describe("A kit to copy its kit.yaml, mcp.json and skills from (default: an empty kit)"),
});

export const writeKitFileToolSchema = z.strictObject({
  name: ref.describe("The kit's name"),
  file: z.enum(KIT_FILES).describe("Which of the two files"),
  content: z.string().max(CONFIG_LIMITS.bytes).describe("The whole new content of the file"),
  base_hash: z
    .string()
    .nullable()
    .describe("The hash get_kit gave you; null only for a file that doesn't exist yet"),
});

/**
 * The patch is judged by `patchTeamSettingsSchema` in the handler, so a bad value answers with the same range
 * sentence the Settings page shows (a schema here would answer in the SDK's words).
 */
export const updateTeamSettingsToolSchema = z.strictObject({
  patch: z
    .record(z.string(), z.unknown())
    .describe(
      "Settings to change, any of: name (the team's display name, up to 40 characters; empty resets it to Brownie), warmWindowMinutes, loopGuardMessages, loopGuardWindowMinutes (the last three whole numbers; the sentence of a refused one names its range). Others are left alone.",
    ),
});

export const deleteCredentialToolSchema = z.strictObject({
  name: ref.describe("The credential's name"),
});

/**
 * A Library skill source, added in one step: a folder on the host, or a GitHub repo (its preview is made for you). The
 * service judges the fields and answers with the sentences the Library page shows.
 */
export const addSkillSourceToolSchema = z.strictObject({
  kind: z.enum(["folder", "github"]).describe("folder: a folder on the host; github: a repo"),
  path: z
    .string()
    .max(4096)
    .optional()
    .describe("folder: the absolute path (or ~/path) of the folder that holds the skill folders"),
  repo: z
    .string()
    .max(200)
    .optional()
    .describe("github: owner/repo or a github.com URL (no credentials in it)"),
  subpath: z
    .string()
    .max(400)
    .optional()
    .describe("github: the folder in the repo (default: root)"),
  branch: z.string().max(200).optional().describe("github: the branch (default: the repo's own)"),
  skills: z
    .array(z.string().trim().min(1).max(80))
    .min(1)
    .describe("The skill folder names to take from the source"),
});

const sourceId = z.string().trim().min(1).max(80).describe("The source's id, from list_library");
export const updateSkillSourceToolSchema = z.strictObject({ id: sourceId });
export const removeSkillSourceToolSchema = z.strictObject({ id: sourceId });

/** A secret's key is permanent; only its label changes. There is no tool that takes a secret's value. */
export const renameSecretToolSchema = z.strictObject({
  key: z.string().trim().min(1).max(80).describe("The secret's key, from list_org_resources"),
  display_name: secretDisplayNameSchema.describe("The new display name"),
});
export const deleteSecretToolSchema = z.strictObject({
  key: z.string().trim().min(1).max(80).describe("The secret's key, from list_org_resources"),
});

/** Projects spec §5. Names and descriptions stay loose strings: `ProjectService` judges them. */
const projectNameArg = z.string().describe("The project's name, up to 40 characters");
const projectDescriptionArg = z
  .string()
  .describe("What the project is about, up to 300 characters");
const projectAgentsArg = z.array(principalRef).max(100);

export const createProjectToolSchema = z.strictObject({
  name: projectNameArg,
  description: projectDescriptionArg.optional(),
  agents: projectAgentsArg.optional().describe("Agents to assign: mentions, refs or @handles"),
});
export const updateProjectToolSchema = z.strictObject({
  project: projectArg,
  name: projectNameArg.optional(),
  description: projectDescriptionArg.optional(),
});
export const addToProjectToolSchema = z.strictObject({
  project: projectArg,
  agents: projectAgentsArg.min(1).describe("Agents to assign: mentions, refs or @handles"),
});
export const removeFromProjectToolSchema = z.strictObject({
  project: projectArg,
  agent: principalRef,
});
/** `archive_project` and `restore_project`. */
export const namedProjectToolSchema = z.strictObject({ project: projectArg });
