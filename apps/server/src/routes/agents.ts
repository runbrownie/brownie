import { schema } from "@brownie/db";
import { neutraliseEnvelopeTags } from "@brownie/harness";
import {
  type Actor,
  agentCommandsResponseSchema,
  agentConfigResponseSchema,
  agentDetailSchema,
  agentListQuerySchema,
  agentListSchema,
  agentResponseSchema,
  agentUsageSchema,
  chatPageSchema,
  chatQuerySchema,
  classifyInput,
  compactBodySchema,
  configureAgentBodySchema,
  configureAgentResponseSchema,
  createAgentBodySchema,
  dockerUsageSchema,
  eventsPageSchema,
  eventsQuerySchema,
  inputBodySchema,
  MAX_BODY_BYTES,
  MAX_FOCUS_CHARS,
  queueItemResponseSchema,
  restartAgentBodySchema,
  restartAgentResponseSchema,
  sessionInfoSchema,
  sessionListQuerySchema,
  sessionListSchema,
  startSessionBodySchema,
  stopCronsResponseSchema,
} from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import type { AgentRuntime } from "../agents/agent-runtime.ts";
import type { ChatThread } from "../agents/chat-store.ts";
import { commandsResponse, knownCommandNames } from "../agents/commands.ts";
import {
  AgentArchivedError,
  AgentStartError,
  AgentTerminatedError,
  CommandsUnsupportedError,
  CompactingError,
  InvalidCursorError,
  NoOpenTurnError,
  RecoveryRefusedError,
} from "../agents/errors.ts";
import {
  AgentEndedError,
  AlreadyDeliveredError,
  NotSenderError,
} from "../agents/message-cancel.ts";
import { restartChanges } from "../agents/restart-changes.ts";
import { ownerRef } from "../agents/workspace-owner.ts";
import { signedInUser } from "../auth/scope.ts";
import { ApiError, FieldError } from "../errors.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import { principalById } from "../principals/principal-store.ts";
import { conversationWindow } from "../sessions/conversation-window.ts";
import { NO_AGENT_AT_REF, refParams, refSchema } from "./ref-params.ts";
import { parseDays } from "./usage.ts";

const queueItemParams = z.object({ ref: refSchema, messageId: z.string().min(1) });
const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message } });
const notFound = (reply: FastifyReply) => err(reply, 404, "agent_not_found", NO_AGENT_AT_REF);
const utf8 = new TextEncoder();

export const agentsRoutes: FastifyPluginAsyncZod<{ harnesses: HarnessRegistry }> = async (
  app,
  { harnesses },
) => {
  const human = (req: FastifyRequest): Actor => {
    const { ref, handle } = signedInUser(req);
    return { kind: "human", ref, handle };
  };

  app.get(
    "/api/agents",
    { schema: { querystring: agentListQuerySchema, response: { 200: agentListSchema } } },
    async (req) => ({
      ...(await app.agents.list(req.query.ended, req.viewer)),
      running: app.runtimes.supervisor.running(),
    }),
  );

  app.get(
    "/api/agents/:ref/usage",
    { schema: { params: refParams, response: { 200: agentUsageSchema } } },
    async (req, reply) => {
      // The usage figures are the usage service's (vis row 19); whether this viewer may see the agent is decided here.
      if (!(await app.store.agentByRef(req.params.ref, req.viewer))) return notFound(reply);
      const u = await app.usage.agent(req.params.ref, parseDays(req.query));
      if (!u) return notFound(reply);
      return u;
    },
  );

  // Spec §8.1: the agent's Docker data volume, measured through the Docker API. Signed-in humans only: an agent token
  // is refused by the session check, like every route here.
  app.get(
    "/api/agents/:ref/docker-usage",
    { schema: { params: refParams, response: { 200: dockerUsageSchema } } },
    async (req, reply) => {
      if (!(await app.store.agentByRef(req.params.ref, req.viewer))) return notFound(reply);
      return (await app.dockerVolumes.usage(req.params.ref)) ?? { folder: false as const };
    },
  );

  // T-12: the agent's tools live in its home volume now (spec §8.1): that volume, measured the same way and open to the
  // same viewers as `docker-usage`.
  app.get(
    "/api/agents/:ref/tools-usage",
    { schema: { params: refParams, response: { 200: dockerUsageSchema } } },
    async (req, reply) => {
      if (!(await app.store.agentByRef(req.params.ref, req.viewer))) return notFound(reply);
      return (await app.dockerVolumes.homeUsage(req.params.ref)) ?? { folder: false as const };
    },
  );

  // I1 §6.3: this human's thread with the agent, with turn outcomes and the runtime's `working` fact.
  app.get(
    "/api/agents/:ref/chat",
    {
      schema: {
        params: refParams,
        querystring: chatQuerySchema,
        response: { 200: chatPageSchema },
      },
    },
    async (req, reply) => {
      const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
      if (!rt) return notFound(reply);
      const me = signedInUser(req);
      const { before, around, limit } = req.query;
      if (before !== undefined && around !== undefined)
        return err(reply, 400, "validation_error", "before and around can't be combined");
      // Read synchronously, before the query: a close that commits meanwhile has its outcome in the page or is
      // not yet visible to either read, never both missing (§6.3 read order). The reminder working line below is
      // read after the page, but it is DB state with the outcome (an ended reminder turn drops it and shows the
      // outcome), and a page that holds the outcome clears it via `answered`.
      const working = rt.workingFor(me.id);
      // The runtime's row can be stale (archived since): a rejected row's reason reads the stored one.
      const row = (await app.store.agentByRef(req.params.ref, req.viewer)) ?? rt.agent;
      // Start over's window: main's Chat starts at its latest Start over, an ex-main's reads main's rows inside its own.
      const thread: ChatThread = {
        agent: {
          id: row.id,
          archivedAt: row.archivedAt,
          terminatedAt: row.terminatedAt,
          chiefOfStaff: row.chiefOfStaff,
          reportsTo: row.reportsTo,
        },
        user: { id: me.id, handle: me.handle },
        window: await conversationWindow(app.db, row),
      };
      let slice: Awaited<ReturnType<typeof app.chat.page>>;
      try {
        slice = await app.chat.page(thread, {
          limit,
          ...(before !== undefined ? { before } : {}),
          ...(around !== undefined ? { around } : {}),
        });
      } catch (e) {
        if (e instanceof InvalidCursorError) throw new FieldError("before", e.message);
        throw e;
      }
      if (!slice)
        return err(reply, 404, "message_not_found", `Message ${around} isn't in this chat`);
      // Spec §4.5: a reminder loop still running is the same working line, the outcome waiting for its end.
      const live = working ?? (await app.chat.reminderWorking(thread));
      const answered = slice.entries.some((e) => e.kind === "turn_outcome" && e.key === live?.key);
      return { ...slice, working: answered ? null : live };
    },
  );

  app.post(
    "/api/agents",
    { schema: { body: createAgentBodySchema, response: { 201: agentResponseSchema } } },
    async (req, reply) =>
      reply.code(201).send({ agent: await app.agents.create(req.body, human(req)) }),
  );

  app.get("/api/agents/:ref", { schema: { params: refParams } }, async (req, reply) => {
    const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
    if (!rt) return notFound(reply);
    const [agent, lastSeq] = await Promise.all([
      app.agents.summary(req.params.ref, req.viewer),
      app.store.lastSeq(rt.agent.id),
    ]);
    return agentDetailSchema.parse({ agent, queue: rt.queueItems(), lastSeq });
  });

  // U3 §13.3: the commands this agent may run (the allowed set the dispatch route enforces too).
  app.get(
    "/api/agents/:ref/commands",
    { schema: { params: refParams, response: { 200: agentCommandsResponseSchema } } },
    async (req, reply) => {
      const row = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!row) return notFound(reply);
      // The skills the next start would have, never `started`: a stored session list is the running process's own,
      // so against `started` it could never be stale. Before the first start they are the list itself.
      const harness = await app.resolver.harnessOf(row, undefined);
      return commandsResponse(
        await app.store.agentCommands(row.id),
        await app.resolver.skillsOf(row, undefined),
        harness ? harnesses.get(harness).preStartCommands : [],
      );
    },
  );

  // Spec §8.3: the agent's config files with their hashes, issues, resolved run settings and restart status.
  app.get(
    "/api/agents/:ref/config",
    { schema: { params: refParams, response: { 200: agentConfigResponseSchema } } },
    async (req) => app.configs.getConfig(req.params.ref, req.viewer),
  );

  // Spec §13.3a: Configure's one save, identity and files, checked together and written files first.
  app.put(
    "/api/agents/:ref/configure",
    {
      schema: {
        params: refParams,
        body: configureAgentBodySchema,
        response: { 200: configureAgentResponseSchema },
      },
    },
    async (req) => app.configs.configure(req.params.ref, req.body, human(req)),
  );

  /**
   * U2 §15.3: the agent's `config/avatar.svg` (copied from its profile at creation, spec §5.1), served from the handle
   * the link checks ran on. Anything absent, rejected or over 256 KB is 404. The SVG is locked down as the profile
   * avatar route's is. It's loaded by signed link (spec §4.6), whose URL changes at every mint: a short private cache,
   * never `immutable`.
   */
  app.get("/api/agents/:ref/avatar.svg", { schema: { params: refParams } }, async (req, reply) => {
    const avatar = await app.agents.avatar(req.params.ref, req.viewer);
    if (!avatar) throw new ApiError(404, "avatar_not_found", "This agent has no avatar.");
    return reply
      .header("Content-Type", "image/svg+xml")
      .header("X-Content-Type-Options", "nosniff")
      .header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
      )
      .header("Cache-Control", "private, max-age=60")
      .header("ETag", `"${avatar.version}"`)
      .send(avatar.body);
  });

  /**
   * Spec §7: a human's Session request. The agent must be visible to them; asked of a session, it resolves to its agent
   * (a session is always a sibling, and From main is main's conversation). Nothing is required; a first message becomes
   * the human's message to the session.
   */
  app.post(
    "/api/agents/:ref/sessions",
    {
      schema: {
        params: refParams,
        body: startSessionBodySchema,
        response: { 201: agentResponseSchema },
      },
    },
    async (req, reply) => {
      const source = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!source) return notFound(reply);
      const parent =
        source.kind === "session" ? await app.store.agentByIdSystem(source.reportsTo) : source;
      if (!parent) return notFound(reply);
      const { session } = await app.sessions.start({
        agent: parent,
        starter: { kind: "human", id: signedInUser(req).id },
        from: req.body.from,
        ...(req.body.name !== undefined ? { name: req.body.name } : {}),
        ...(req.body.firstMessage !== undefined ? { firstMessage: req.body.firstMessage } : {}),
      });
      return reply.code(201).send({ agent: await app.agents.summary(session.ref, req.viewer) });
    },
  );

  // Spec §7.1: a page of an agent's live or ended sessions, searchable, with the counts of both; deleted ones are left out.
  app.get(
    "/api/agents/:ref/sessions",
    {
      schema: {
        params: refParams,
        querystring: sessionListQuerySchema,
        response: { 200: sessionListSchema },
      },
    },
    async (req) => app.agents.sessionList(req.params.ref, req.viewer, req.query),
  );

  // Spec §7: who started a session (the `started_by` column, whoever wrote first), when and from where, and its first
  // message: derived, the earliest message to it from anyone. A session with none yet has `firstMessage` null.
  app.get(
    "/api/agents/:ref/session-info",
    { schema: { params: refParams, response: { 200: sessionInfoSchema } } },
    async (req, reply) => {
      const row = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!row) return notFound(reply);
      if (row.kind !== "session")
        return err(reply, 409, "not_a_session", "This agent isn't a session.");
      const first = await app.store.firstMessageOf(row.id);
      let startedBy: z.infer<typeof sessionInfoSchema>["startedBy"] = null;
      if (row.startedBy) {
        const p = await principalById(app.db, row.startedBy);
        if (p?.kind === "human") {
          const [u] = await app.db
            .select({ name: schema.users.name })
            .from(schema.users)
            .where(eq(schema.users.id, p.id));
          startedBy = { kind: "human", name: u?.name ?? "" };
        } else if (p) startedBy = { kind: "agent", ref: p.ref, handle: p.handle };
      }
      const from = row.startedFrom;
      const startedFrom: "main" | "empty" | null =
        from === "main" ? "main" : from === "empty" ? "empty" : null;
      return {
        startedBy,
        startedAt: row.createdAt.toISOString(),
        startedFrom,
        wasMainUntil: row.wasMainUntil?.toISOString() ?? null,
        firstMessage: first ? { id: first.id, body: first.body, at: first.at.toISOString() } : null,
      };
    },
  );

  // B3 §8.1 (Q61): without `confirm`, an archive that would end more than the agent is refused with 409
  // `confirm_required` and what would end (`sessions`, `working`); the web confirms and calls again with it.
  app.post(
    "/api/agents/:ref/archive",
    {
      schema: {
        params: refParams,
        body: z.object({ confirm: z.boolean().optional() }).nullish(),
        response: { 200: agentResponseSchema },
      },
    },
    async (req) => ({
      agent: await app.agents.archive(req.params.ref, human(req), {
        confirm: req.body?.confirm === true,
      }),
    }),
  );

  app.post(
    "/api/agents/:ref/unarchive",
    { schema: { params: refParams, response: { 200: agentResponseSchema } } },
    async (req) => ({ agent: await app.agents.unarchive(req.params.ref, human(req)) }),
  );

  // B3 §8.5: a human deletes an archived session (409 for a live session or any other agent); the workspace stays.
  app.delete("/api/agents/:ref", { schema: { params: refParams } }, async (req, reply) => {
    await app.agents.deleteSession(req.params.ref, human(req));
    return reply.code(204).send();
  });

  /** S7 §8: the one termination path, with the human as `by`. Idempotent: a terminated agent stays as it is. */
  app.post(
    "/api/agents/:ref/terminate",
    { schema: { params: refParams, response: { 200: agentResponseSchema } } },
    async (req, reply) => {
      const row = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!row) return notFound(reply);
      const { id, ref, handle } = signedInUser(req);
      await app.terminator.terminate(row.id, { id, kind: "human", ref, handle });
      return { agent: await app.agents.summary(req.params.ref, req.viewer) };
    },
  );

  /**
   * S7 §10.4: pin or unpin a terminated agent's workspace. Under the workspace lock the sweep's deletion takes, with the
   * row re-read under it: a pin that returned success always keeps the workspace.
   */
  const setPin =
    (pinned: boolean) =>
    async (
      req: Pick<FastifyRequest, "viewer"> & { params: { ref: string } },
      reply: FastifyReply,
    ) => {
      const ref = req.params.ref;
      const found = await app.store.agentByRef(ref, req.viewer);
      if (!found) return notFound(reply);
      const outcome = await app.workspace.lock.run(await ownerRef(app.db, found), async () => {
        const row = await app.store.agentByIdSystem(found.id);
        if (!row) return "not_found" as const;
        if (!row.terminatedAt) return "not_terminated" as const;
        if (row.workspaceDeletedAt) return "workspace_deleted" as const;
        await app.store.setWorkspacePinned(row.id, pinned);
        return "ok" as const;
      });
      if (outcome === "not_found") return notFound(reply);
      if (outcome === "not_terminated")
        return err(
          reply,
          409,
          "not_terminated",
          "Only a terminated agent's workspace can be pinned.",
        );
      if (outcome === "workspace_deleted")
        return err(reply, 409, "workspace_deleted", "This agent's workspace was already deleted.");
      return { agent: await app.agents.summary(ref, req.viewer) };
    };
  const pinRoute = { schema: { params: refParams, response: { 200: agentResponseSchema } } };
  app.put("/api/agents/:ref/workspace-pin", pinRoute, setPin(true));
  app.delete("/api/agents/:ref/workspace-pin", pinRoute, setPin(false));

  app.get(
    "/api/agents/:ref/events",
    { schema: { params: refParams, querystring: eventsQuerySchema } },
    async (req, reply) => {
      const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
      if (!rt) return notFound(reply);
      const { before, around, limit } = req.query;
      if (before !== undefined && around !== undefined) {
        return err(reply, 400, "validation_error", "before and around can't be combined");
      }
      // A cursor past the end behaves like no cursor: the newest page.
      const last = await app.store.lastSeq(rt.agent.id);
      const clamped = before !== undefined ? Math.min(before, last + 1) : undefined;
      const page = await app.store.page(rt.agent.id, {
        limit,
        ...(clamped !== undefined ? { before: clamped } : {}),
        ...(around !== undefined ? { around } : {}),
      });
      if (!page) return err(reply, 404, "event_not_found", `Event ${around} isn't in this session`);
      return eventsPageSchema.parse(page);
    },
  );

  /**
   * U3 §6.4: cancel a held message, and Undo it. The runtime checks the sender (403 `not_sender`) and that nothing
   * has written it (409 `already_delivered`); a restore to an ended agent is 409 `agent_ended`. Every attempt leaves
   * an audit line with the user, the agent and the message.
   */
  const queueRefusal = (
    e: unknown,
  ): [status: number, code: string, message: string] | undefined => {
    if (e instanceof NotSenderError) return [403, e.code, e.message];
    if (e instanceof AlreadyDeliveredError || e instanceof AgentEndedError)
      return [409, e.code, e.message];
    if (e instanceof AgentArchivedError) return [409, "agent_archived", e.message];
    if (e instanceof AgentTerminatedError) return [409, "agent_terminated", e.message];
    if (e instanceof AgentStartError) return [503, "agent_start_failed", e.message];
    return undefined;
  };
  /** The audit line (U3 §6.4): who, which agent, which message, and the refusal when there was one. */
  const queueAction = async <T>(
    action: "cancel" | "restore",
    req: Pick<FastifyRequest, "user" | "viewer"> & { params: { ref: string; messageId: string } },
    reply: FastifyReply,
    run: (rt: AgentRuntime, userId: string) => Promise<T>,
  ) => {
    const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
    if (!rt) return notFound(reply);
    const o = {
      user: signedInUser(req).id,
      agent: req.params.ref,
      messageId: req.params.messageId,
    };
    try {
      const out = await run(rt, o.user);
      app.log.info(o, `queued message ${action}`);
      return out;
    } catch (e) {
      const refused = queueRefusal(e);
      if (!refused) throw e;
      app.log.info({ ...o, refused: refused[1] }, `queued message ${action} refused`);
      return err(reply, ...refused);
    }
  };

  app.delete(
    "/api/agents/:ref/queue/:messageId",
    { schema: { params: queueItemParams, response: { 200: queueItemResponseSchema } } },
    (req, reply) =>
      queueAction("cancel", req, reply, async (rt, userId) => ({
        item: await rt.cancelQueued(req.params.messageId, userId),
      })),
  );

  app.post(
    "/api/agents/:ref/queue/:messageId/restore",
    { schema: { params: queueItemParams } },
    (req, reply) =>
      queueAction("restore", req, reply, async (rt, userId) => {
        await rt.restoreQueued(req.params.messageId, userId);
        return reply.code(204).send();
      }),
  );

  app.post(
    "/api/agents/:ref/compact",
    { schema: { params: refParams, body: compactBodySchema } },
    async (req, reply) => {
      const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
      if (!rt) return notFound(reply);
      try {
        const item = await rt.compact({
          ...(req.body.focus ? { focus: req.body.focus } : {}),
          by: mentionOf(signedInUser(req).ref),
          userId: signedInUser(req).id,
        });
        return reply.code(202).send(queueItemResponseSchema.parse({ item }));
      } catch (e) {
        if (e instanceof AgentArchivedError) return err(reply, 409, "agent_archived", e.message);
        if (e instanceof AgentTerminatedError)
          return err(reply, 409, "agent_terminated", e.message);
        if (e instanceof AgentStartError) return err(reply, 503, "agent_start_failed", e.message);
        throw e;
      }
    },
  );

  /**
   * I1 §5.1: a human types into the session. Humans only (the REST API never reads agent tokens). The text is a
   * command when its first token is a known name or on the denylist, free text otherwise; either way envelope tags
   * are neutralised and every other byte is as typed. `compact` takes the Compact flow, everything else is held and
   * written raw. Every outcome is audited with the kind and refusal code, never the text.
   */
  app.post(
    "/api/agents/:ref/input",
    { schema: { params: refParams, body: inputBodySchema } },
    async (req, reply) => {
      const u = signedInUser(req);
      const row = await app.store.agentByRef(req.params.ref, req.viewer);
      const rt = row && (await app.runtimes.byRef(req.params.ref, req.viewer));
      if (!row || !rt) return notFound(reply);
      const { clientMessageId } = req.body;
      const text = req.body.text.trimEnd();
      const audit = { user: u.id, agent: req.params.ref };
      const refuse = (kind: string, status: number, code: string, message: string) => {
        app.log.info({ ...audit, kind, refused: code }, "input refused");
        return err(reply, status, code, message);
      };
      if (!text) return refuse("text", 400, "validation_error", "Input is empty.");
      if (utf8.encode(text).length > MAX_BODY_BYTES)
        return refuse("text", 400, "validation_error", "Input is larger than 64 KB.");
      const harness = await app.resolver.harnessOf(row, rt.started);
      const known = knownCommandNames(
        (await app.store.agentCommands(row.id))?.commands,
        await app.resolver.skillsOf(row, rt.started),
        harness ? harnesses.get(harness).preStartCommands : [],
      );
      const cls = classifyInput(text, known);
      if (cls.kind === "command") {
        if (cls.denied) return refuse("command", 422, "command_denied", cls.denied);
        if (cls.multiline)
          return refuse("command", 400, "validation_error", "A command must be one line.");
        if (cls.name === "compact" && cls.args.length > MAX_FOCUS_CHARS)
          return refuse(
            "command",
            400,
            "validation_error",
            `The compact focus is longer than ${MAX_FOCUS_CHARS} characters.`,
          );
      }
      const kind = cls.kind === "command" ? "command" : "text";
      try {
        const item =
          cls.kind === "command" && cls.name === "compact"
            ? await rt.compact({
                ...(cls.args.trim() ? { focus: cls.args.trim() } : {}),
                by: mentionOf(u.ref),
                userId: u.id,
                clientMessageId,
              })
            : await rt.rawInput({
                text: neutraliseEnvelopeTags(cls.kind === "command" ? text.trimStart() : text),
                userId: u.id,
                by: mentionOf(u.ref),
                clientMessageId,
              });
        app.log.info({ ...audit, kind: cls.kind === "command" ? cls.name : kind }, "input queued");
        return reply.code(202).send(queueItemResponseSchema.parse({ item }));
      } catch (e) {
        if (e instanceof CommandsUnsupportedError) return refuse(kind, 501, e.code, e.message);
        if (e instanceof AgentArchivedError) return refuse(kind, 409, "agent_archived", e.message);
        if (e instanceof AgentTerminatedError)
          return refuse(kind, 409, "agent_terminated", e.message);
        if (e instanceof AgentStartError) return refuse(kind, 503, "agent_start_failed", e.message);
        throw e;
      }
    },
  );

  /** Restart and Start a new session share their refusals (spec §9.7). */
  const recoveryError = (reply: FastifyReply, e: unknown) => {
    if (e instanceof RecoveryRefusedError)
      return reply.code(409).send({
        error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) },
      });
    if (e instanceof AgentArchivedError) return err(reply, 409, "agent_archived", e.message);
    if (e instanceof AgentTerminatedError) return err(reply, 409, "agent_terminated", e.message);
    if (e instanceof AgentStartError) return err(reply, 503, "agent_start_failed", e.message);
    throw e;
  };

  app.post(
    "/api/agents/:ref/restart",
    {
      schema: {
        params: refParams,
        body: restartAgentBodySchema.nullish(), // a bodyless POST arrives as null
        response: { 202: restartAgentResponseSchema },
      },
    },
    async (req, reply) => {
      const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
      if (!rt) return notFound(reply);
      try {
        // The row is read fresh, not the runtime's (it can be stale), so the config is the one a start would use.
        const row = await app.store.agentByRef(req.params.ref, req.viewer);
        if (!row) return notFound(reply);
        // Q90: a session whose fork failed (or is gone) forks again first; a fork that fails again refuses here.
        await app.sessions.forkBeforeRestart(row.id, rt);
        const outcome = await rt.restartNow({
          by: mentionOf(signedInUser(req).ref),
          force: req.body?.force ?? false,
          changes: await restartChanges(app, row),
          // A Restart certain to fail isn't offered (spec §13).
          runnerOff: await app.runtimes.runnerTurnedOff(row.ref),
        });
        return reply.code(202).send({ status: outcome.status });
      } catch (e) {
        return recoveryError(reply, e);
      }
    },
  );

  // S9 §10.3: a human stops the agent's in-session crons (its process hibernates, with the passive notice waiting).
  app.post(
    "/api/agents/:ref/stop-crons",
    { schema: { params: refParams, response: { 200: stopCronsResponseSchema } } },
    async (req, reply) => {
      const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
      if (!rt) return notFound(reply);
      try {
        return await rt.stopCrons(mentionOf(signedInUser(req).ref));
      } catch (e) {
        return recoveryError(reply, e);
      }
    },
  );

  app.post("/api/agents/:ref/start-over", { schema: { params: refParams } }, async (req, reply) => {
    const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
    if (!rt) return notFound(reply);
    try {
      const user = signedInUser(req);
      const { endedSession } = await rt.startOver({ by: mentionOf(user.ref), byId: user.id });
      return reply.code(202).send({ endedSession });
    } catch (e) {
      return recoveryError(reply, e);
    }
  });

  app.post("/api/agents/:ref/interrupt", { schema: { params: refParams } }, async (req, reply) => {
    const rt = await app.runtimes.byRef(req.params.ref, req.viewer);
    if (!rt) return notFound(reply);
    try {
      await rt.interrupt({ by: mentionOf(signedInUser(req).ref) });
      return reply.code(202).send({});
    } catch (e) {
      if (e instanceof AgentArchivedError) return err(reply, 409, "agent_archived", e.message);
      if (e instanceof AgentTerminatedError) return err(reply, 409, "agent_terminated", e.message);
      if (e instanceof NoOpenTurnError)
        return err(reply, 409, "no_open_turn", "Nothing to interrupt");
      if (e instanceof CompactingError) return err(reply, 409, "compacting", e.message);
      throw e;
    }
  });
};
