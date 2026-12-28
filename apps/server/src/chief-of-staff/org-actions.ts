import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import {
  type ActionParts,
  type ActionSubjectKind,
  type ActionTarget,
  type ActionVerb,
  type Actor,
  type ChatAction,
  type ChatActionActor,
  cleanProjectName,
  formatKey,
  HANDLE_PATTERN,
  NAME_PATTERN,
  normalizeRepo,
  parseKey,
  parseTaskKey,
  projectNameKey,
  projectNameProblem,
  stripUnsafeText,
  TASK_STATUSES,
  taskKey,
} from "@brownie/shared";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { EventBus } from "../agents/event-bus.ts";
import { resolveAgentArg, resolveArg } from "../principals/principal-args.ts";
import { principalsByRefs } from "../principals/principal-store.ts";
import { actorViewer, viewerOfAgent } from "../principals/viewer.ts";

/** One org write, as a service reports it: what was done to what. Names and references only, never a value. */
export type OrgAction = {
  verb: ActionVerb;
  subjectKind: ActionSubjectKind;
  subject: string;
  /** A sensitive change's sentence (spec §6.2). */
  effect?: string;
  /** The second name a sentence needs (`ChatAction.detail`): an assignee's or target's ref, a task's new
   *  status. */
  detail?: string;
  /** The refs of the agents added to or removed from a project. Their handles are snapshotted when the row is
   *  stored (`record`). */
  agents?: string[];
  /** A project subject's id (`ChatAction.projectId`). A refused action is stored without it. */
  projectId?: string;
  /** A kit row's one visible carrier's ref (`ChatAction.carrierRef`). */
  carrierRef?: string;
  /** A sensitive row's parts (`ChatAction`'s `change`, `object`, `target`, `count`), so a client renders it from them.
   *  The agents' handles are snapshotted when the row is stored (`record`). */
  parts?: PartsGiven;
  /** A refused write: `reason` is the refusal sentence. */
  failed?: boolean;
  reason?: string;
};

/** A sensitive row's parts as a service gives them: an agent target by its ref alone. */
export type PartsGiven = Omit<ActionParts, "handle" | "target"> & {
  target: { kind: "agent"; ref: string } | Extract<ActionTarget, { kind: "kit" }> | null;
};

/** The longest reason a failed row stores. */
const REASON_MAX = 200;
/**
 * A refusal sentence as a row stores it: one line, no URL userinfo (`://user:pass@`), at most 200 characters. The
 * sentence may echo what the agent typed, so what it stores is bounded and stripped; what the tool answers is not.
 */
export function storedReason(sentence: string): string {
  const s = sentence
    .replace(/\s+/g, " ")
    .replace(/:\/\/[^\s/?#@]*@/g, "://")
    .trim();
  return s.length > REASON_MAX ? `${s.slice(0, REASON_MAX - 1)}…` : s;
}

/** Who acted. A service that knows only the principal's id (schedules) passes that. */
export type ActionActor = Actor | { kind: "agent" | "human"; id: string };
type AgentActionActor = Extract<Actor, { kind: "agent" }> | { kind: "agent"; id: string };
const agentOf = (a: ActionActor): AgentActionActor | undefined =>
  a.kind === "agent" ? (a as AgentActionActor) : undefined;

/** What a service needs of `OrgActions`: an optional dependency, so a service built without it emits nothing. */
export type OrgActionsPort = Pick<OrgActions, "emit" | "refused">;

/**
 * The kinds every human hears about from an agent actor (I7 §8.3): today's `org_action` frames. A Chief of Staff's
 * other verbs go to its owner only (spec §6.2).
 */
const BROADCAST: ReadonlySet<ActionVerb> = new Set([
  "agent_created",
  "agent_archived",
  "agent_unarchived",
  "profile_created",
]);

/**
 * The only verbs whose `org_action` frame may carry `detail` (a task's status, an assignee's or a schedule target's
 * ref). Fail closed: every other verb, including one added later,
 * and every frame of a broadcast kind, sends none; the stored row keeps its detail for every verb.
 */
export const FRAME_DETAIL_VERBS: ReadonlySet<ActionVerb> = new Set([
  "task_assigned",
  "task_status",
  "schedule_created",
]);

/**
 * The shape of the argument a refused call's subject is read from. A refused argument may be anything the agent
 * typed (a URL with a token in it, a path), so a subject is never the raw text: it is what the argument resolves to
 * (an agent's ref, a secret's display name, a source's repo or folder name), an identifier that matches its pattern
 * (a new handle, a name, a task or schedule key), a repo's normalised `owner/repo`, or "".
 */
type SubjectForm =
  | "handle"
  | "target"
  | "name"
  | "secretKey"
  | "repo"
  | "sourceId"
  | "taskKey"
  | "scheduleKey"
  | "team"
  | "project"
  | "archivedProject"
  | "none";

type ToolAction = {
  /** The verb, or a function of the arguments for a tool that does several things (`update_task`: one per change). */
  verb: ActionVerb | ((args: Record<string, unknown>) => ActionVerb[]);
  subjectKind: ActionSubjectKind;
  arg: string;
  form: SubjectForm;
};
const act = (
  verb: ToolAction["verb"],
  subjectKind: ActionSubjectKind,
  form: SubjectForm,
  arg = "",
): ToolAction => ({ verb, subjectKind, arg, form });

/**
 * The verb a refused tool call was attempting, by tool name (spec §6.2: a refusal emits one `failed` action), with the
 * argument that names its subject and that argument's form. Only writes are here: a read that fails records nothing.
 */
export const TOOL_ACTIONS: Readonly<Record<string, ToolAction>> = {
  create_agent: act("agent_created", "agent", "handle", "handle"),
  update_agent: act("agent_updated", "agent", "target", "target"),
  write_agent_file: act("agent_updated", "agent", "target", "target"),
  archive_agent: act("agent_archived", "agent", "target", "target"),
  unarchive_agent: act("agent_unarchived", "agent", "target", "target"),
  restart_agent: act("agent_restarted", "agent", "target", "target"),
  create_profile: act("profile_created", "profile", "name", "name"),
  write_profile_file: act("profile_updated", "profile", "name", "name"),
  delete_profile: act("profile_deleted", "profile", "name", "name"),
  create_kit: act("kit_created", "kit", "name", "name"),
  write_kit_file: act("kit_updated", "kit", "name", "name"),
  delete_kit: act("kit_deleted", "kit", "name", "name"),
  add_skill_source: act("source_added", "source", "repo", "repo"),
  update_skill_source: act("source_updated", "source", "sourceId", "id"),
  remove_skill_source: act("source_removed", "source", "sourceId", "id"),
  rename_secret: act("secret_renamed", "secret", "secretKey", "key"),
  delete_secret: act("secret_deleted", "secret", "secretKey", "key"),
  delete_credential: act("credential_removed", "credential", "name", "name"),
  update_team_settings: act("settings_changed", "settings", "team"),
  // A create with an assignee is two actions, created then assigned (TaskService.run's order). An empty one names
  // nobody, so it isn't an assignment.
  create_task: act(
    (a) => ["task_created", ...(a.assignee ? (["task_assigned"] as const) : [])],
    "task",
    "none",
  ),
  // Only an assignment or a status change is an action (spec §6.1); a refused title edit records nothing. The order is
  // a success's (TaskService.run emits the assignment, then the status).
  update_task: act(
    (a) => [
      ...(a.assignee !== undefined ? (["task_assigned"] as const) : []),
      ...(a.status !== undefined ? (["task_status"] as const) : []),
    ],
    "task",
    "taskKey",
    "id",
  ),
  create_project: act("project_created", "project", "project", "name"),
  update_project: act("project_updated", "project", "project", "project"),
  add_to_project: act("project_agents_added", "project", "project", "project"),
  remove_from_project: act("project_agents_removed", "project", "project", "project"),
  archive_project: act("project_archived", "project", "project", "project"),
  restore_project: act("project_restored", "project", "archivedProject", "project"),
  schedule_message: act("schedule_created", "schedule", "none"),
  cancel_schedule: act("schedule_cancelled", "schedule", "scheduleKey", "id"),
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isHandle = (s: string) => s.length >= 2 && s.length <= 40 && HANDLE_PATTERN.test(s);
/**
 * A source as a row names it: its repo, or a folder by its last segment only (never the host path), without a control
 * or bidi character (a folder's name is anything the file system allows).
 */
export const sourceName = (s: { repo: string | null; path: string | null }) =>
  s.repo ?? (s.path ? stripUnsafeText(path.basename(s.path)) : "");

/**
 * What a failure is logged with: its class and its Postgres code, never the error itself (a driver error's `detail`
 * and a query error's `params` carry the row it refused).
 */
export function errorClass(err: unknown): { error: string; code?: string } {
  const error = err instanceof Error ? err.constructor.name : typeof err;
  for (let x = err as { code?: unknown; cause?: unknown } | undefined; x; x = x.cause as typeof x)
    if (typeof x.code === "string") return { error, code: x.code };
  return { error };
}

/** Whether a row's subject is an agent's ref: an agent subject, other than a failed create's tried handle. */
const agentSubject = (a: OrgAction) =>
  a.subjectKind === "agent" && a.subject !== "" && !(a.verb === "agent_created" && a.failed);

/** A Chief of Staff as its actions need it: the owner its rows and frames go to, and its ref (`org_action.by`). */
type Chief = { owner: string; ref: string };

/**
 * The one recording path for org writes (spec §6.2, CTO R2): every service write that takes an actor calls `emit`
 * once its write has committed, and every refused write tool calls `refused` with the sentence it answers. A failed
 * action publishes no frame.
 * - A plain agent's four broadcast kinds go to every human as today's `org_action` frame.
 * - A Chief of Staff's every action is stored as a `chat_action` row from it to its owner, delivered, with no Inbox
 *   item (it is inserted here, never through `createHumanMessage`), and its owner's chat is told (`chat_changed`). Its
 *   frame goes to its owner for every verb. The four broadcast kinds go to everyone instead (the owner included, so
 *   each socket gets one frame), with `by` its ref, which others resolve to the redacted principal (vis §5.1), unless
 *   the subject is a Chief of Staff (itself, or one hidden from others): then to its owner only.
 * A Chief of Staff whose owner is disabled still records: its rows wait unseen until the owner is enabled again.
 *
 * Neither ever throws: the write it follows stands whatever happens here, and a failure is logged with the verb, the
 * error's class and its code only.
 */
export class OrgActions {
  constructor(
    private readonly d: {
      db: Db;
      bus: Pick<EventBus, "publishAll" | "publishToUser">;
      log: Pick<FastifyBaseLogger, "error">;
      now?: () => Date;
    },
  ) {}

  /** The last instant a row was stamped with (ms since the epoch). */
  private last = 0;
  /**
   * The instant a row is stored with: now, or a millisecond past the last row's when that is later. The rows of one
   * write are emitted within one millisecond, and the chat orders rows at one place by (instant, id); strictly
   * increasing instants keep that order the order they were emitted in (the six sensitive changes, assigned then
   * status). Taken when `emit` is called, before any read, so concurrent calls keep their call order too.
   */
  private stamp(): Date {
    const t = Math.max((this.d.now?.() ?? new Date()).getTime(), this.last + 1);
    this.last = t;
    return new Date(t);
  }

  async emit(by: ActionActor, given: OrgAction): Promise<void> {
    const actor = agentOf(by);
    if (!actor) return;
    const at = this.stamp();
    // A subject or effect can quote a name an agent set (a secret's display name, a folder's name), stored before the
    // rule that refuses them or from outside it: no control or bidi character reaches a row or a frame.
    const action: OrgAction = {
      ...given,
      subject: stripUnsafeText(given.subject),
      ...(given.effect !== undefined ? { effect: stripUnsafeText(given.effect) } : {}),
      ...(given.parts
        ? {
            parts: {
              ...given.parts,
              object: given.parts.object === null ? null : stripUnsafeText(given.parts.object),
            },
          }
        : {}),
    };
    let chief: Chief | undefined;
    try {
      chief = await this.chiefOf(actor);
    } catch (err) {
      this.d.log.error(
        { ...errorClass(err), verb: action.verb, agent: actor.id },
        "Recording a Chief of Staff's action failed",
      );
      return;
    }
    if (chief) {
      try {
        await this.record(actor, action, chief, at);
        this.d.bus.publishToUser(chief.owner, { type: "chat_changed", agent: chief.ref });
      } catch (err) {
        this.d.log.error(
          { ...errorClass(err), verb: action.verb, agent: actor.id },
          "Recording a Chief of Staff's action failed",
        );
      }
    }
    if (action.failed) return;
    try {
      const frame = (ref: string) =>
        ({
          type: "org_action",
          action: action.verb,
          subjectKind: action.subjectKind,
          by: ref,
          subject: action.subject,
          // A task's status or an assignee's or target's ref, so a toast can name it; a Review key is no name.
          ...(action.detail && FRAME_DETAIL_VERBS.has(action.verb)
            ? { detail: action.detail }
            : {}),
          // Only a project's changes have these two, and those go to the owner alone.
          ...(action.agents && !BROADCAST.has(action.verb) ? { agents: action.agents } : {}),
          ...(action.projectId && !BROADCAST.has(action.verb)
            ? { projectId: action.projectId }
            : {}),
        }) as const;
      if (!chief) {
        if ("ref" in actor && BROADCAST.has(action.verb)) this.d.bus.publishAll(frame(actor.ref));
      } else if (BROADCAST.has(action.verb) && !(await this.aboutAChief(action)))
        this.d.bus.publishAll(frame(chief.ref));
      else this.d.bus.publishToUser(chief.owner, frame(chief.ref));
    } catch (err) {
      this.d.log.error(
        { ...errorClass(err), verb: action.verb },
        "Publishing an org action failed",
      );
    }
  }

  /** Whether the action's subject is a Chief of Staff's ref: one only its owner may see (vis §7). */
  private async aboutAChief(action: OrgAction): Promise<boolean> {
    if (action.subjectKind !== "agent" || action.subject === "") return false;
    const [row] = await this.d.db
      .select({ id: schema.agents.id })
      .from(schema.principals)
      .innerJoin(schema.agents, eq(schema.agents.id, schema.principals.id))
      .where(and(eq(schema.principals.ref, action.subject), eq(schema.agents.chiefOfStaff, true)));
    return row !== undefined;
  }

  /**
   * A refused call of a write tool (spec §6.1 "success or failure"): one `failed` action whose reason is `reason`, the
   * sentence the tool answered. Its subject is resolved without echoing what the agent typed (`SubjectForm`).
   */
  async refused(by: ActionActor, tool: string, args: unknown, reason: string): Promise<void> {
    const t = TOOL_ACTIONS[tool];
    const actor = agentOf(by);
    if (!t || !actor) return;
    const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
    const verbs = typeof t.verb === "function" ? t.verb(a) : [t.verb];
    const [verb] = verbs;
    if (!verb) return;
    try {
      // Resolving the subject reads the database: only for an actor whose action would be stored.
      if (!(await this.chiefOf(actor))) return;
      const subject = await this.refusedSubject(actor, t.form, a, t.arg);
      // One row per attempted change, in the order a success emits them (`TOOL_ACTIONS.update_task`).
      for (const v of verbs) {
        const detail = await this.refusedDetail(actor, v, a);
        await this.emit(actor, {
          verb: v,
          subjectKind: t.subjectKind,
          subject,
          ...(detail ? { detail } : {}),
          failed: true,
          reason: storedReason(reason),
        });
      }
    } catch (err) {
      this.d.log.error(
        { ...errorClass(err), verb, agent: actor.id },
        "Recording a Chief of Staff's action failed",
      );
    }
  }

  /**
   * The second name a refused change's sentence takes ("Couldn't assign T-12 to @dev"), resolved like its subject:
   * the assignee's or the schedule's target's ref as the actor sees it, or a valid status; else undefined.
   */
  private async refusedDetail(
    actor: AgentActionActor,
    verb: ActionVerb,
    args: Record<string, unknown>,
  ): Promise<string | undefined> {
    const arg =
      verb === "task_assigned" ? args.assignee : verb === "schedule_created" ? args.to : undefined;
    if (verb === "task_status")
      return typeof args.status === "string" &&
        (TASK_STATUSES as readonly string[]).includes(args.status)
        ? args.status
        : undefined;
    const raw = typeof arg === "string" ? arg.trim() : "";
    if (raw === "" || raw.length > 200) return undefined;
    const viewer = "ref" in actor ? actorViewer(actor) : await viewerOfAgent(this.d.db, actor.id);
    const r = await resolveArg(this.d.db, raw, viewer);
    return r.kind === "principal" ? r.p.ref : undefined;
  }

  /** The subject a refused argument is stored as (`SubjectForm`): never the raw text unless it is an identifier. */
  private async refusedSubject(
    actor: AgentActionActor,
    form: SubjectForm,
    args: Record<string, unknown>,
    arg: string,
  ): Promise<string> {
    if (form === "team") return "team";
    if (form === "none") return "";
    const v = args[arg];
    const raw = typeof v === "string" ? v.trim() : "";
    const { db } = this.d;
    switch (form) {
      case "handle":
        return isHandle(raw) ? raw : "";
      case "name":
        return NAME_PATTERN.test(raw) ? raw : "";
      case "project": {
        // The live project's own name; for a create, the tried one if it is a name a project may have.
        const [row] = await db
          .select({ name: schema.projects.name })
          .from(schema.projects)
          .where(
            and(
              eq(schema.projects.nameKey, projectNameKey(raw)),
              isNull(schema.projects.archivedAt),
            ),
          );
        if (row) return row.name;
        return arg === "name" && !projectNameProblem(raw) ? cleanProjectName(raw) : "";
      }
      case "archivedProject": {
        const [row] = await db
          .select({ name: schema.projects.name })
          .from(schema.projects)
          .where(
            and(
              eq(schema.projects.nameKey, projectNameKey(raw)),
              isNotNull(schema.projects.archivedAt),
            ),
          );
        return row?.name ?? "";
      }
      case "taskKey": {
        const n = parseTaskKey(raw);
        return n === null ? "" : taskKey(n);
      }
      case "scheduleKey": {
        const n = parseKey("S", raw);
        return n === null ? "" : formatKey("S", n);
      }
      case "repo": {
        // A folder's path is never shown; a repo only in its normal form (no userinfo, query or fragment).
        if (args.kind !== "github") return "";
        const n = normalizeRepo(raw);
        return n ? `${n.owner}/${n.repo}` : "";
      }
      case "target": {
        // Resolved as the actor sees it, so a Chief of Staff it can't see stays unnamed.
        if (raw === "" || raw.length > 200) return "";
        const viewer = "ref" in actor ? actorViewer(actor) : await viewerOfAgent(db, actor.id);
        const r = await resolveAgentArg(db, raw, viewer);
        return r.kind === "agent" ? r.ref : "";
      }
      case "secretKey": {
        if (!NAME_PATTERN.test(raw)) return "";
        const [row] = await db
          .select({ displayName: schema.secrets.displayName })
          .from(schema.secrets)
          .where(eq(schema.secrets.key, raw));
        return row?.displayName ?? "";
      }
      case "sourceId": {
        if (!UUID.test(raw)) return "";
        const [row] = await db
          .select({ repo: schema.skillSources.repo, path: schema.skillSources.path })
          .from(schema.skillSources)
          .where(eq(schema.skillSources.id, raw));
        return row ? sourceName(row) : "";
      }
    }
  }

  /**
   * The Chief of Staff `actor` is, with the owner whose chat stores its actions; undefined for anyone else. A built
   * actor without the server's Chief of Staff marker is a plain agent and needs no read; a marked one, or a bare id
   * (the schedule and task tools'), is read, so the row always goes to the owner the database names.
   */
  private async chiefOf(actor: AgentActionActor): Promise<Chief | undefined> {
    if ("ref" in actor && !actor.chiefOfStaff) return undefined;
    const [agent] = await this.d.db
      .select({
        chiefOfStaff: schema.agents.chiefOfStaff,
        owner: schema.agents.reportsTo,
        ref: schema.principals.ref,
      })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      .where(eq(schema.agents.id, actor.id));
    return agent?.chiefOfStaff && agent.owner ? { owner: agent.owner, ref: agent.ref } : undefined;
  }

  /**
   * Stores the action as a `chat_action` row when `actor` is a Chief of Staff with an owner; else nothing. `chief` is
   * the caller's read of who it is, when it has one; `at` the row's instant (`stamp`).
   */
  async record(
    actor: AgentActionActor,
    action: OrgAction,
    chief?: Chief,
    at: Date = this.stamp(),
  ): Promise<void> {
    const owner = (chief ?? (await this.chiefOf(actor)))?.owner;
    if (!owner) return;
    // The turn the write happened in: the agent's open one (a tool call runs inside a turn).
    await this.storeRow(actor.id, owner, action, at, { turnOf: actor.id });
  }

  /**
   * B2 §10 (Q79): an action shown in an agent's own Chat with each of `humans` (a session's start, in its parent's
   * Chat): one `chat_action` row from `from` to each, carrying who acted, then that human's Chat is told. No frame and
   * no Inbox item. `turnOf` is the agent whose open turn the action happened in, when an agent acted. Never throws.
   */
  async chatRows(
    from: { id: string; ref: string },
    humans: string[],
    action: OrgAction,
    o: { actor: ChatActionActor; turnOf?: string },
  ): Promise<void> {
    const at = this.stamp();
    for (const human of new Set(humans)) {
      try {
        await this.storeRow(
          from.id,
          human,
          { ...action, subject: stripUnsafeText(action.subject) },
          at,
          {
            actor: o.actor,
            ...(o.turnOf ? { turnOf: o.turnOf } : {}),
          },
        );
        this.d.bus.publishToUser(human, { type: "chat_changed", agent: from.ref });
      } catch (err) {
        this.d.log.error(
          { ...errorClass(err), verb: action.verb, agent: from.id },
          "Recording an action in an agent's chat failed",
        );
      }
    }
  }

  /**
   * One delivered `chat_action` row from the agent `fromId` to the human `owner`. Agent handles are snapshotted as
   * `owner` sees them; `turnOf`'s open turn, if any, is the row's turn.
   */
  private async storeRow(
    fromId: string,
    owner: string,
    action: OrgAction,
    at: Date,
    o: { turnOf?: string; actor?: ChatActionActor },
  ): Promise<void> {
    const { db } = this.d;
    const [turn] = o.turnOf
      ? await db
          .select({ id: schema.turns.id })
          .from(schema.turns)
          .where(and(eq(schema.turns.agentId, o.turnOf), isNull(schema.turns.endedAt)))
          .orderBy(desc(schema.turns.startedAt))
          .limit(1)
      : [];
    const given = action.parts?.target ?? null;
    const handles = await this.handlesSeenBy(owner, [
      ...(agentSubject(action) ? [action.subject] : []),
      ...(given?.kind === "agent" ? [given.ref] : []),
      ...(action.agents ?? []),
    ]);
    const payload: ChatAction = {
      verb: action.verb,
      subjectKind: action.subjectKind,
      subject: action.subject,
      effect: action.effect ?? null,
      detail: action.detail ?? null,
      ...(action.agents
        ? { agents: action.agents.map((ref) => ({ ref, handle: handles.get(ref) ?? null })) }
        : {}),
      ...(action.projectId && !action.failed ? { projectId: action.projectId } : {}),
      ...(action.carrierRef ? { carrierRef: action.carrierRef } : {}),
      handle: agentSubject(action) ? (handles.get(action.subject) ?? null) : null,
      change: action.parts?.change ?? null,
      object: action.parts?.object ?? null,
      target:
        given?.kind === "agent"
          ? { kind: "agent", ref: given.ref, handle: handles.get(given.ref) ?? null }
          : given,
      count: action.parts?.count ?? null,
      failed: action.failed ?? false,
      reason: action.reason ?? null,
      turnId: turn?.id ?? null,
      ...(o.actor ? { actor: o.actor } : {}),
    };
    await db.insert(schema.messages).values({
      id: randomUUID(),
      kind: "system",
      notice: "chat_action",
      fromId,
      toId: owner,
      body: "",
      state: "delivered",
      createdAt: at,
      deliveredAt: at,
      action: payload,
    });
  }

  /**
   * The handles of the agents among `refs` that `owner` can see now, by ref: what a row snapshots, so its chat can
   * name an agent that is gone since. A Chief of Staff hidden from the owner (another human's) is absent.
   */
  private async handlesSeenBy(owner: string, refs: string[]): Promise<Map<string, string>> {
    if (!refs.length) return new Map();
    const found = await principalsByRefs(this.d.db, refs, { kind: "human", userId: owner });
    return new Map(
      [...found.values()].filter((p) => p.kind === "agent").map((p) => [p.ref, p.handle]),
    );
  }
}
