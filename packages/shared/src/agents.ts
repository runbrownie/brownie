import { z } from "zod";
import { AGENT_CONFIG_FILES } from "./agent-config.ts";
import { avatarColorSchema } from "./avatar.ts";
import { backgroundSchema } from "./background.ts";
import { capabilityViewSchema } from "./capabilities.ts";
import { chiefDisplayNameSchema } from "./chief-of-staff.ts";
import { CONFIG_LIMITS } from "./config-base.ts";
import { hostFactsSchema } from "./docker-config.ts";
import { sessionEventSchema } from "./events.ts";
import { handleSchema } from "./handle.ts";
import { harnessCapabilitiesSchema } from "./harnesses/api.ts";
import { harnessIdSchema } from "./harnesses/index.ts";
import { MSG } from "./messages.ts";
import { modelSchema } from "./models.ts";
import { nameSchema } from "./names.ts";
import {
  acknowledgedRiskSchema,
  effortSchema,
  imageRefSchema,
  profileIssueSchema,
} from "./profiles.ts";
import { projectSchema } from "./projects.ts";
import { normaliseRef } from "./ref.ts";
import { runnerViewSchema } from "./runners.ts";
import { liveCronSchema } from "./schedules.ts";
import { browserStateSchema } from "./viewport.ts";

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_FOCUS_CHARS = 2000;
const utf8 = new TextEncoder();

export const agentStatusSchema = z.enum([
  "hibernated",
  "queued",
  "working",
  "waiting",
  "idle",
  "rate_limited",
  "paused",
  "errored",
  "terminated",
]);
export type AgentStatus = z.infer<typeof agentStatusSchema>;

export const errorKindSchema = z.enum([
  "start",
  "resume",
  "resume_unrecoverable",
  "crash",
  "stop_failed",
  "internal",
  /** B2 Q90: a session's fork couldn't be taken (or was lost, or carried the parent's turn); only a Restart forks again. */
  "fork_failed",
]);
export type ErrorKind = z.infer<typeof errorKindSchema>;

/** What a takeover is waiting for before the driver gets the browser. */
export const pausingForSchema = z.enum(["turn", "compaction", "start", "stop", "tasks"]);
export type PausingFor = z.infer<typeof pausingForSchema>;

/** A viewport takeover in progress: who holds the agent's browser and whether the agent has paused yet. */
export const takeoverLiveSchema = z.object({
  /** The driver's `<@ref>` mention. */
  by: z.string(),
  name: z.string(),
  since: z.string(),
  phase: z.enum(["pausing", "held"]),
  pausingFor: pausingForSchema.optional(),
});
export type TakeoverLive = z.infer<typeof takeoverLiveSchema>;

/**
 * The agent's open handoff request (viewport spec §5.5, §6): who it asked and why. `reason` is the agent's own text:
 * shown as plain text only (never markdown), and never in a push.
 */
export const handoffLiveSchema = z.object({
  reason: z.string(),
  to: z.object({ ref: z.string(), name: z.string() }),
  at: z.string(),
});
export type HandoffLive = z.infer<typeof handoffLiveSchema>;

/**
 * Browser spec §11: an open handoff request expires 24 hours after it was made or last updated. Derived, never
 * stored: `coalesce(updated_at, created_at) + HANDOFF_TTL_MS`.
 */
export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * T-11 §8.2: an agent's Docker inside state, from its last start (`no_sysbox`, `unknown`, `no_engine` and `failed` are the
 * fallbacks): `off` (the setting is off), `ignored` (the setting is on, but the agent's runner isn't sandboxed and
 * ignores it).
 */
export const dockerInsideSchema = z.enum([
  "off",
  "on",
  "no_sysbox",
  "unknown",
  "no_engine",
  "failed",
  "ignored",
]);
export type DockerInsideState = z.infer<typeof dockerInsideSchema>;

/** Live fields shared by the agent summary and the `agent_status` frame. */
export const agentLiveShape = {
  rateLimitedUntil: z.string().optional(),
  rateLimitExact: z.boolean().optional(),
  /** Why the agent's runner, one that isn't sandboxed, is turned off (Host runners off on this server); a Restart would fail. */
  runnerOff: z.string().optional(),
  /**
   * A move waiting for the agent's other sessions to stop (runners spec §6.6): `to` is the label of the runner it moves
   * to, `from` the label of the one it is on (null when that one isn't live here). Not an error: the agent isn't errored
   * meanwhile. Null or absent when none.
   */
  pendingMove: z.object({ to: z.string(), from: z.string().nullable() }).nullable().optional(),
  errorKind: errorKindSchema.optional(),
  /** Docker agents: the image of the live process (null when none runs) and the one the config resolves to now. */
  image: z.object({ running: z.string().nullable(), next: z.string() }).optional(),
  pulling: z.boolean().optional(),
  /** U3: when the open turn started (ISO), so the UI can time it. */
  turnStartedAt: z.string().optional(),
  /** U3: a compaction is running. */
  compacting: z.boolean().optional(),
  /** I2 §7.3: the config change lines a pending restart applies (empty when none is pending). */
  restartChanges: z.array(z.string()),
  /** A viewport takeover of the agent's browser (null or absent when none). */
  takeover: takeoverLiveSchema.nullable().optional(),
  /** The open handoff request (null or absent when none). */
  handoff: handoffLiveSchema.nullable().optional(),
  /** The agent's built-in browser (null or absent when none); the port stays server-side. */
  browser: z.object({ state: browserStateSchema }).nullable().optional(),
  /**
   * #358: the browser still running while the restart that turns its setting off waits for the turn (absent otherwise).
   * `browser` is already null then: the setting is off for the view, viewers and takeovers; this is for Agent details.
   */
  browserUntilRestart: z.object({ state: browserStateSchema }).optional(),
  /** T-11 §8.2: the Docker inside state (null when none applies: a local agent with the setting off, or no start yet). */
  dockerInside: dockerInsideSchema.nullable().optional(),
};

/** I9 §4.5: who an agent reports to; never null. A persistent agent's manager is an agent or a human, an ephemeral agent's its spawner. `handle` is bare. */
export const reportsToSchema = z.object({
  kind: z.enum(["agent", "human"]),
  ref: z.string(),
  handle: z.string(),
});
export type ReportsTo = z.infer<typeof reportsToSchema>;

/** The ref of an agent or a person (a typed or copied one is normalised). Whether it exists is the service's to judge. */
export const managerRefSchema = z
  .string()
  .trim()
  .min(1, MSG.managerRequired)
  .transform((s) => normaliseRef(s) ?? "")
  .pipe(z.string().min(1, MSG.managerUnknown));

/** How an archived session ended (spec §10, from `archived_with_parent` then `archived_by`). */
export const SESSION_ENDED_HOW = ["handed_back", "parent", "human", "idle", "with_parent"] as const;
export type SessionEndedHow = (typeof SESSION_ENDED_HOW)[number];

export const agentSummarySchema = z.object({
  /** The agent's principal ref: what URLs and protocol keys name it by. `handle` is its current, renamable name. */
  ref: z.string(),
  handle: z.string(),
  displayName: z.string(),
  description: z.string(),
  status: agentStatusSchema,
  turnOpen: z.boolean(),
  /** The runner its agent.yaml names (runners spec §14); null when agent.yaml can't be read or names none. */
  runner: runnerViewSchema.nullable(),
  /** The agent's harness (agent.yaml, fixed at creation) and what it supports: the UI offers only those controls. Both null when agent.yaml can't be read or names no valid harness. */
  harness: harnessIdSchema.nullable(),
  harnessCapabilities: harnessCapabilitiesSchema.nullable(),
  lastError: z.string().optional(),
  kind: z.enum(["persistent", "ephemeral", "session"]),
  /** A human's private personal agent: always reports to its owner, can't be archived, manages no agents. */
  chiefOfStaff: z.boolean(),
  reportsTo: reportsToSchema,
  /** The agent's own model (agent.yaml); null = Claude Code's default. */
  model: z.string().nullable(),
  /** The agent's own effort (agent.yaml); null = Claude Code's default. */
  effort: z.string().nullable(),
  /** Direct reports, as the Org count: a session isn't one. */
  reports: z.number().int().nonnegative().default(0),
  /** B2 §5: the agent's sessions, live and archived (the web fetches the session list only when there is one). */
  sessionCount: z.number().int().nonnegative().default(0),
  /** Whether a session can start from this main now: it has finished a turn (false for a session). */
  canStartFromMain: z.boolean().default(false),
  /**
   * A session only: its name (null = unnamed), the brief's first line, its parent's ref, when it started and whether its
   * parent is archived (B3 §8.2: Restore is disabled then). An archived session also says how it ended (spec §10):
   * `handed_back` (itself), `parent`, `human` (with `endedByName`), `idle` (Brownie) or `with_parent` (the cascade).
   */
  session: z
    .object({
      name: z.string().nullable(),
      /** Another not-deleted session of the agent, live or ended, has this name (spec 3.2, M2). */
      nameRepeats: z.boolean().optional(),
      firstLine: z.string(),
      parentRef: z.string(),
      startedAt: z.string(),
      parentArchived: z.boolean(),
      /** The parent is a Chief of Staff: its ex-main's Restore is hidden (it stays its owner's to read). */
      parentChiefOfStaff: z.boolean().optional(),
      /** An ex-main only: when it stopped being its agent's main (Start over, or a failed restore, left it). */
      wasMainUntil: z.string().optional(),
      endedHow: z.enum(SESSION_ENDED_HOW).optional(),
      endedByName: z.string().optional(),
    })
    .optional(),
  /** Whether the Session button is drawn: absent = not drawn (Chief of Staff, spawned, archived, terminated), "offered" (a live session too: it starts a sibling), "unavailable" = the harness can't start sessions. */
  sessions: z.enum(["offered", "unavailable"]).optional(),
  /** S8: open and in-progress tasks assigned to it (the session strip's link). */
  openTasks: z.number().int().nonnegative().default(0),
  /** U2: the version of the agent's avatar (`/avatars/<ref>.svg` on the drive) (cache-busting), null when it has none. */
  avatarVersion: z.string().nullable().default(null),
  /** I2 §11: identity colour 1..12 (`AVATAR_HUES`), null = Auto. */
  color: avatarColorSchema.nullable().default(null),
  /** The credential its next start would use (its own, else its spawner's); null when none resolves. */
  credential: z.string().nullable(),
  depth: z.number().int().nonnegative(),
  archivedAt: z.string().nullable(),
  terminatedAt: z.string().optional(),
  /** Who ended it; null when Brownie did (the idle TTL). Absent while the agent isn't terminated. */
  terminatedBy: z.object({ ref: z.string(), handle: z.string() }).nullable().optional(),
  workspacePinned: z.boolean().optional(),
  workspaceGraceEndsAt: z.string().optional(),
  workspaceDeletedAt: z.string().optional(),
  stuck: z.literal(true).optional(),
  restartPending: z.boolean(),
  restartWaitingOn: z.number().int().nonnegative(),
  background: backgroundSchema.default({ tasks: [], crons: 0 }),
  /** S9: the live in-session crons, the zone their text is written in, and a pending Stop crons. */
  crons: z.array(liveCronSchema).default([]),
  cronZone: z.string().default("UTC"),
  stopCronsPending: z.boolean().default(false),
  /** S9: schedules targeting it that are neither deleted nor done. */
  scheduleCount: z.number().int().nonnegative().default(0),
  ...agentLiveShape,
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const queueItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["message", "compact", "notice", "raw"]),
  body: z.string().optional(),
  /** S9: a scheduled row's due time. */
  dueAt: z.string().optional(),
  waitReason: z.enum(["turn", "stopping", "paused"]).optional(),
  clientMessageId: z.string().uuid().optional(),
  focus: z.string().optional(),
  urgent: z.boolean().optional(),
  from: z.string(),
  /** What `from` is; the UI never guesses it from the handle. */
  fromKind: z.enum(["human", "agent", "system"]),
  taskKey: z.string().optional(),
  taskTitle: z.string().optional(),
  commentId: z.string().optional(),
  scheduleKey: z.string().optional(),
  firings: z.number().int().positive().optional(),
  late: z.boolean().optional(),
  createdAt: z.string(),
});
export type QueueItem = z.infer<typeof queueItemSchema>;

export const agentListSchema = z.object({
  agents: z.array(agentSummarySchema),
  /** `ended=only` (S7 §14): older ended agents exist beyond the newest 200 shown. */
  more: z.boolean().default(false),
  running: z.object({ count: z.number().int().nonnegative() }),
});
/**
 * `GET /api/agents/:ref/docker-usage` (T-11 spec §6.6): the bytes of the agent's Docker data folder, `bytes: null` when
 * it wasn't measured in time, or `folder: false` when the agent has no such folder.
 */
export const dockerUsageSchema = z.union([
  z.object({ bytes: z.number().int().nonnegative().nullable() }),
  z.object({ folder: z.literal(false) }),
]);
export type DockerUsage = z.infer<typeof dockerUsageSchema>;

export const agentDetailSchema = z.object({
  agent: agentSummarySchema,
  queue: z.array(queueItemSchema),
  lastSeq: z.number().int().nonnegative(),
});
export type AgentDetail = z.infer<typeof agentDetailSchema>;

export const eventsQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  around: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const eventsPageSchema = z.object({
  events: z.array(sessionEventSchema),
  hasMore: z.object({ before: z.boolean(), after: z.boolean() }),
});
export type EventsPage = z.infer<typeof eventsPageSchema>;

/** I1 §6.6: one human message to one to ten agents; attachments only with a single recipient. */
export const sendMessagesBodySchema = z.object({
  /** Refs of the recipients (agents or people). */
  to: z.array(z.string().min(1).max(65)).min(1).max(10),
  body: z
    .string()
    .trim()
    .min(1, "Message is empty")
    .refine((s) => utf8.encode(s).length <= MAX_BODY_BYTES, "Message is larger than 64 KB"),
  urgent: z.boolean().default(false),
  clientMessageId: z.string().uuid().optional(),
  /** U3 §13.5: upload ids from `POST /api/agents/:ref/uploads`, at most 10. */
  attachments: z.array(z.string().min(1).max(64)).max(10).optional(),
});
/** Why a recipient was refused: the router's codes, so a client never parses `reason`. */
export const REFUSAL_CODES = [
  "not_found",
  "reserved",
  "channel",
  "self",
  "archived",
  "terminated",
  "disabled",
  "human",
  "invalid_attachment",
  "too_large",
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];
/** One recipient's outcome: `start_failed` keeps its row pending; `refused` wrote nothing. */
export const sendMessagesResultSchema = z.object({
  to: z.string(),
  status: z.enum(["queued", "start_failed", "refused"]),
  id: z.string().optional(),
  item: queueItemSchema.optional(),
  reason: z.string().optional(),
  /** Set when `status` is `refused`. */
  code: z.enum(REFUSAL_CODES).optional(),
  /**
   * B3 §8.3: `to` is an archived session and the message went to its parent: the parent's mention, and the note
   * "<@session> has ended; delivered to <@parent>."
   */
  deliveredTo: z.array(z.string()).optional(),
  note: z.string().optional(),
});
export const sendMessagesResponseSchema = z.object({ results: z.array(sendMessagesResultSchema) });
export type SendMessagesResponse = z.infer<typeof sendMessagesResponseSchema>;
export const sendMessageToolSchema = z.object({
  to: z
    .array(
      z
        .string()
        .max(80)
        .refine((s) => s.trim().length > 0, "Name a recipient"),
    )
    .min(1)
    .max(10, "Send to at most 10 recipients at once."),
  body: sendMessagesBodySchema.shape.body,
  urgent: z.boolean().default(false),
});
/** `reply(message_id, body)` (vis §6.1): the only way to answer a Chief of Staff. */
export const replyToolSchema = z.object({
  message_id: z.string().max(80),
  body: sendMessagesBodySchema.shape.body,
});
export const sendCommandToolSchema = z.object({
  target: z.string().max(80), // a mention <@ref|handle>, a ref or an @handle
  command: z.string(),
});
export const listPeersToolSchema = z.object({
  /** Omitted: the neighborhood (manager, peers, reports and the humans). */
  relation: z.enum(["manager", "peers", "reports", "below", "all"]).optional(),
  status: z
    .array(z.enum([...agentStatusSchema.options, "archived"]))
    .min(1)
    .optional(),
});
/** `read_session` (A2 §4.4): an agent below the caller, a page of its session, and optionally tool results by call id. */
export const readSessionToolSchema = z.object({
  agent: z.string().max(80),
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(40),
  results: z.array(z.string().max(200)).max(5).optional(),
});
export const compactBodySchema = z.object({
  focus: z.string().trim().max(MAX_FOCUS_CHARS).optional(),
});
export const queueItemResponseSchema = z.object({ item: queueItemSchema });
/** I7 §9.4: a human's Restart now. `force` restarts even when background work would be stopped. */
export const restartAgentBodySchema = z.object({ force: z.boolean().optional() });
/** I7 §9.2: what `restartNow` did; it never waits for the start. */
export const restartStatusSchema = z.enum([
  "restarting",
  "restart_pending",
  "not_running",
  "restarted_idle",
]);
export const restartAgentResponseSchema = z.object({ status: restartStatusSchema });
export type RestartStatus = z.infer<typeof restartStatusSchema>;

// Strict: `?archived=` was renamed to `?ended=` in S7, and an old caller must get a 400, not a silently changed list.
// `only` never lists a session: sessions are listed under their parent (Sessions page).
export const agentListQuerySchema = z.strictObject({
  ended: z.enum(["exclude", "only"]).default("exclude"),
});
export const SPAWN_SUFFIX_PATTERN = /^[a-z0-9-]+$/;
export const spawnAgentToolSchema = (profiles: [string, ...string[]]) =>
  z.strictObject({
    profile: z.enum(profiles),
    suffix: z
      .string()
      .regex(SPAWN_SUFFIX_PATTERN)
      .optional()
      .describe("Optional; a random 5-character ending is always added. Use the returned mention."),
    description: z.string().describe("What this agent is for (one or two sentences)"),
    prompt: z.string().describe("The brief; it becomes the agent's first message"),
  });
export const terminateAgentToolSchema = z.strictObject({ target: z.string().min(1).max(80) });
/**
 * Create copies the profile into the agent's `config/` (spec §8.1). Profile stays required until fast create (PR 5).
 * `displayName` unset: the handle (spec §5.2: a profile's display name labels the profile, not its agents).
 * `description` unset or empty: the profile's. `credential` unset: the pick, else the only credential, else refused.
 * `runner` unset: the profile's, else a kit's, else the team's default runner (runners spec §6.3); written into
 * agent.yaml, fixed from then on. `null` on `image`, `model` or
 * `effort` removes the profile's own; `description: ""` is an explicit empty description over the profile's.
 */
export const createAgentBodySchema = z.object({
  profile: nameSchema.optional(),
  /** Required for a blank agent; with a profile it is the profile's (a different one is refused). */
  harness: harnessIdSchema.optional(),
  handle: handleSchema,
  displayName: chiefDisplayNameSchema.optional(),
  description: z.string().trim().max(500).optional(),
  reportsTo: managerRefSchema,
  credential: nameSchema.optional(),
  /** Written to agent.yaml when given; unset keeps the profile's (or the default), `null` removes the profile's. */
  image: imageRefSchema.nullable().optional(),
  model: modelSchema.nullable().optional(),
  effort: effortSchema.nullable().optional(),
  kits: z.array(nameSchema).optional(),
  maySpawn: z.array(nameSchema).optional(),
  runner: nameSchema.optional(),
  acknowledgedRisk: acknowledgedRiskSchema.optional(),
  /** The ids of the projects the new agent is added to, once it is created. */
  projects: z.array(z.string()).max(100).optional(),
});
export type CreateAgentBody = z.infer<typeof createAgentBodySchema>;
/** An agent's identity fields as a save names them (the DB row and its principal, never a config file). */
const identityFields = {
  displayName: chiefDisplayNameSchema,
  handle: handleSchema,
  description: z.string().trim().max(500),
  reportsTo: managerRefSchema,
  color: avatarColorSchema.nullable(),
};
/**
 * The identity fields a save changes (Configure's `identity`, the `update_agent` tool), each optional. Identity only:
 * configuration is saved as files (`PUT /api/agents/:ref/configure`), and the identity path never changes the runner.
 */
export const identityChangesSchema = z.strictObject(identityFields).partial();
export type IdentityChanges = z.infer<typeof identityChangesSchema>;
export const agentResponseSchema = z.object({ agent: agentSummarySchema });
/** `POST /api/agents`: the agent, and the projects asked for that it couldn't be added to. */
export const createdAgentSchema = agentResponseSchema.extend({
  notAdded: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type CreatedAgent = z.infer<typeof createdAgentSchema>;

const configFileStateSchema = z.object({
  content: z.string().nullable(),
  hash: z.string().nullable(),
});
/** An agent's config files as read: content and hash, both null when the file is absent. */
export const agentConfigFilesSchema = z.object({
  "agent.yaml": configFileStateSchema,
  "persona.md": configFileStateSchema,
  "settings.json": configFileStateSchema,
  "mcp.json": configFileStateSchema,
  "codex.toml": configFileStateSchema,
  "antigravity.json": configFileStateSchema,
});

/**
 * `GET /api/agents/:ref/config` (spec §8.3, §13.3). `effective` is the resolved run settings with where each came from,
 * null while the files have issues. `status`: "restarting" when a restart is pending, "next_start" when the running
 * process started on a different effective config (a hand edit), else null.
 */
export const agentConfigResponseSchema = z.object({
  files: agentConfigFilesSchema,
  issues: z.array(profileIssueSchema),
  effective: z
    .object({
      values: z.object({
        model: z.string().optional(),
        effort: effortSchema.optional(),
        image: z.string(),
        warmWindowMinutes: z.number().int(),
        credential: z.string(),
        runner: runnerViewSchema,
      }),
      sources: z.object({
        warmWindowMinutes: z.enum(["agent", "default"]),
        /** Whether the image is the agent's own or the server's default (what a start without one runs). */
        image: z.enum(["agent", "default"]),
      }),
    })
    .nullable(),
  /** The server host's facts (Sysbox, for the Docker inside setting). */
  host: hostFactsSchema,
  status: z.enum(["restarting", "next_start"]).nullable(),
  /** The secret-safe change lines behind the status ("What changed"); empty when there is no status. */
  changes: z.array(z.string()),
  /** The agent's bundled skills: the folder names under `config/skills/`, sorted (shown read-only in Configure). */
  bundledSkills: z.array(z.string()),
  /**
   * The effective capabilities with sources (spec §7.2): `default`, the carried kits in order, the agent's own. Shown
   * even when `effective` is null for a missing or invalid kit (marked `missing: "kit"`), so Configure can fix it; null
   * only while the files don't parse.
   */
  capabilities: capabilityViewSchema.nullable(),
  /**
   * The identity Configure edits (spec §13.3a), read with its `version`: a hash of these fields, never `updated_at`
   * (which every turn end moves). `PUT …/configure` sends the version back and is refused as stale when it differs.
   */
  identity: z.object({
    values: z.object({
      displayName: z.string(),
      handle: z.string(),
      description: z.string(),
      reportsTo: reportsToSchema,
      color: avatarColorSchema.nullable(),
    }),
    version: z.string(),
  }),
  /** The profile a spawned agent was copied from (its `spawned` event), for its read-only line; null otherwise. */
  spawnedFrom: z.string().nullable(),
});
export type AgentConfigResponse = z.infer<typeof agentConfigResponseSchema>;

/** Configure's changed files, each with the hash it was read at (null: it was absent). */
export const agentConfigChangesSchema = z.partialRecord(
  z.enum(AGENT_CONFIG_FILES),
  z.object({ content: z.string().max(CONFIG_LIMITS.bytes), baseHash: z.string().nullable() }),
);

/** A save's change to an agent's projects: the ids added and removed, never the whole list. */
const projectChangeSchema = z
  .strictObject({ add: z.array(z.string()).max(100), remove: z.array(z.string()).max(100) })
  .refine((p) => !p.add.some((id) => p.remove.includes(id)), {
    message: "A project is either added or removed.",
  });

/**
 * `PUT /api/agents/:ref/configure` (spec §13.3a): Configure's one save. `identity` carries the changed fields and the
 * `version` it was read at (`AgentConfigResponse.identity.version`); `files` the changed files with their base hashes;
 * `projects` the ids of the projects added and removed. At least one part has a change.
 */
export const configureAgentBodySchema = z
  .strictObject({
    identity: z
      .strictObject({ ...identityChangesSchema.shape, version: z.string().min(1) })
      .optional(),
    files: agentConfigChangesSchema.optional(),
    projects: projectChangeSchema.optional(),
    /** Required with a human's `runner: this-machine-host` change of an agent whose harness has a `localRisk` (spec §13.1). */
    acknowledgedRisk: acknowledgedRiskSchema.optional(),
  })
  .refine(
    (b) =>
      b.identity !== undefined ||
      (b.files && Object.keys(b.files).length > 0) ||
      (b.projects && b.projects.add.length + b.projects.remove.length > 0),
    { message: "Change the identity, a file or a project." },
  );
export type ConfigureAgentBody = z.infer<typeof configureAgentBodySchema>;

/** Spec §13.3a: the files saved and the identity write then failed (files are written first, so never the reverse). */
export const IDENTITY_NOT_SAVED = "Configuration saved; identity not saved. Try again.";

/** The projects saved, and what was to be saved after them didn't (projects spec §6.2). */
export const REST_NOT_SAVED = "Couldn't save everything. The projects were saved; the rest wasn't.";

/**
 * What a configure saved. `saved.projects`: projects were part of the save and are saved; `projects`: those that changed,
 * as they are now, left out when they couldn't be read. `files` when files were part of the save and saved. `identity`
 * when the identity saved: its values and version read back after the write, so a following edit needs no refetch.
 * `failed` comes with its `message`: `"identity"` (`IDENTITY_NOT_SAVED`) when the files saved and the identity write
 * failed, so the files are the new baseline and the identity stays dirty; `"rest"` (`REST_NOT_SAVED`) when the projects
 * saved and nothing after them did. `restart.self`: this save asks the agent to restart when idle (any identity change
 * but the colour alone, or an effective file change; never for projects); `restart.reports`: the live direct reports
 * asked to restart (a display name, description, manager or handle change).
 */
export const configureAgentResponseSchema = z.object({
  agent: agentSummarySchema,
  files: agentConfigFilesSchema.optional(),
  identity: agentConfigResponseSchema.shape.identity.optional(),
  saved: z.object({ projects: z.boolean(), identity: z.boolean(), files: z.boolean() }),
  // Read before the files are written, so a runner change in the same save isn't in them: the web refetches.
  projects: z.array(projectSchema).optional(),
  failed: z.enum(["identity", "rest"]).optional(),
  message: z.enum([IDENTITY_NOT_SAVED, REST_NOT_SAVED]).optional(),
  restart: z.object({ self: z.boolean(), reports: z.number().int().nonnegative() }),
});
export type ConfigureAgentResponse = z.infer<typeof configureAgentResponseSchema>;

/** B2 §5: a brief is 1 to 20,000 characters; a tool's name 1 to 24 (the real limit can be lower, spec §5). */
export const BRIEF_MAX = 20_000;
const briefSchema = z
  .string()
  .refine((s) => s.trim().length > 0, "Write a brief.")
  .refine((s) => s.length <= BRIEF_MAX, `A brief can be at most ${BRIEF_MAX} characters.`);

/** Where a new session's conversation starts: main's current one, or a fresh one (spec §4.1). */
export const SESSION_FROM = ["main", "empty"] as const;
export type SessionFrom = (typeof SESSION_FROM)[number];

/** Spec §5.1: `start_session(brief, name?, from?)`; `brief` is required for an agent and becomes the first message. */
export const startSessionToolSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(24)
    .optional()
    .describe("The topic in a word or two; the session's handle is yours plus this name"),
  brief: briefSchema.describe(
    "Its first message: what the topic is and what you want back. With from: main it already knows what you knew before this turn.",
  ),
  from: z
    .enum(SESSION_FROM)
    .default("main")
    .describe(
      'from: "main" (the default) starts it knowing everything you knew before this turn, so the brief can be short: say what the topic is and what you want back. from: "empty" starts a fresh conversation in the same workspace, files and memory; give it the whole context in the brief.',
    ),
});

/** Spec §7: `POST /api/agents/:ref/sessions`; nothing is required. A first message is the human's message to the session. */
export const startSessionBodySchema = z.object({
  from: z.enum(SESSION_FROM).default("main"),
  name: z.string().max(200).optional(),
  firstMessage: z.string().optional(),
});

/**
 * `GET /api/agents/:ref/session-info` (a session only): who started it (the `started_by` column, whoever wrote first),
 * when, from where, and the first message to it (derived: the earliest, from anyone; null while none was written).
 * `wasMainUntil` is when a session that was once an agent's main stopped being it.
 */
export const sessionInfoSchema = z.object({
  startedBy: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("human"), name: z.string() }),
      z.object({ kind: z.literal("agent"), ref: z.string(), handle: z.string() }),
    ])
    .nullable(),
  startedAt: z.string(),
  startedFrom: z.enum(SESSION_FROM).nullable(),
  wasMainUntil: z.string().nullable(),
  firstMessage: z.object({ id: z.string(), body: z.string(), at: z.string() }).nullable(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;

/** Who started a session: a person (by name) or an agent; null for an ex-main, which nobody started. */
export const sessionStarterSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("human"), name: z.string() }),
    z.object({ kind: z.literal("agent"), ref: z.string(), handle: z.string() }),
  ])
  .nullable();

/** A row's `endedHow`: the summary's, plus `was_main` (an ex-main still as Start over, or a failed restore, left it; spec §7.1). */
export const SESSION_ROW_ENDED_HOW = [...SESSION_ENDED_HOW, "was_main"] as const;

/** `GET /api/agents/:ref/sessions` (spec §7.1): `show` picks live or ended, `q` searches, `limit` is the page size. */
export const sessionListQuerySchema = z.object({
  show: z.enum(["live", "ended"]).default("live"),
  q: z.string().max(200).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});
export type SessionListQuery = z.infer<typeof sessionListQuerySchema>;

/** One row of a parent's sessions list (spec §7.1). Main is never a row. */
export const sessionRowSchema = z.object({
  ref: z.string(),
  handle: z.string(),
  name: z.string().nullable(),
  /** The handle's last segment. */
  id: z.string(),
  /** Another not-deleted session of the agent, live or ended, has this name. */
  nameRepeats: z.boolean(),
  status: agentStatusSchema,
  startedFrom: z.enum(SESSION_FROM).nullable(),
  startedBy: sessionStarterSchema,
  wasMainUntil: z.string().nullable(),
  /** An ended session only. */
  endedHow: z.enum(SESSION_ROW_ENDED_HOW).optional(),
  endedAt: z.string().optional(),
  endedByName: z.string().optional(),
  errorKind: errorKindSchema.nullable(),
  lastActivityAt: z.string(),
  /** The first line of the derived first message ("" while none was written). */
  firstLine: z.string(),
  /** The session's latest message to its parent, with its time. */
  latestToMain: z.object({ body: z.string(), at: z.string() }).nullable(),
});
export type SessionRow = z.infer<typeof sessionRowSchema>;

/** A page of rows; `counts` are the matches while `q` is set; `nextCursor` is null on the last page. */
export const sessionListSchema = z.object({
  rows: z.array(sessionRowSchema),
  counts: z.object({ live: z.number().int(), ended: z.number().int() }),
  nextCursor: z.string().nullable(),
});
export type SessionList = z.infer<typeof sessionListSchema>;
