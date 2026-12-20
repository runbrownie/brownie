import { schema } from "@brownie/db";
import {
  runnerDetailSchema,
  runnerListSchema,
  THIS_MACHINE_DOCKER,
  THIS_MACHINE_HOST,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInActor, signedInUser } from "../auth/scope.ts";
import { ApiError } from "../errors.ts";
import { hiddenOwnerLabels, labelsOf } from "../principals/hidden-agents.ts";
import type { Viewer } from "../principals/viewer.ts";
import { resolveRunnerAtCreate, UNKNOWN_RUNNER } from "../runners/registry.ts";
import {
  agentsPage,
  agentsPerRunner,
  namedRunners,
  type RunnerAgentRow,
  RunnerChecks,
  runnerUsers,
} from "../runners/runners-service.ts";
import { runnerView } from "../runners/view.ts";

const THIS_MACHINE = [THIS_MACHINE_DOCKER, THIS_MACHINE_HOST];

const nameParams = z.object({ name: z.string() });

/**
 * The runners API (runners spec §14), for any signed-in user.
 *
 * `GET /api/runners`: every runner with its status, the reason when it isn't ready, its capabilities, how many agents
 * name it, its warning count and when it was last checked; this machine's two first, then the rest by name; and the
 * runner a new agent gets when nothing names one.
 * `GET /api/runners/:name`: the same runner with its checks, agents (five a page, `?agentsOffset=`), profiles, kits
 * and connection details. `POST /api/runners/:name/check` runs its checks in the background (202).
 * `DELETE /api/runners/:name`: 204; 409 `{ agents, profiles, kits }` while anything names it or an agent's workload
 * still lives on it. A deleted runner that was the team's default is no longer it (new agents get This machine (Docker)).
 * An agent the viewer can't see (another person's Chief of Staff) is never listed: its owner's label is, in
 * `chiefsOfStaff` (vis §8).
 */
export const runnerRoutes: FastifyPluginAsyncZod = async (app) => {
  /** The agents `viewer` may see, and the owner labels of those it can't (vis §8). */
  const shownTo = async (viewer: Viewer, all: RunnerAgentRow[]) => {
    const hidden = await hiddenOwnerLabels(
      app.db,
      viewer,
      all.map((a) => a.id),
    );
    return { agents: all.filter((a) => !hidden.has(a.id)), chiefsOfStaff: labelsOf(hidden) };
  };

  const checks = new RunnerChecks({
    onError: (err) => app.log.warn({ err }, "a runner check failed"),
  });

  app.get("/api/runners", { schema: { response: { 200: runnerListSchema } } }, async () => {
    const all = app.runners.all();
    // Asked again, so a Docker Engine started after boot is found.
    await Promise.all(all.map((r) => app.runners.recheck(r.name)));
    const counts = await agentsPerRunner(app.db);
    const rows = new Map(
      (await app.db.select().from(schema.runners)).map((row) => [row.name, row] as const),
    );
    const teamDefault = app.teamSettings.get().defaultRunner;
    const rank = (name: string) => {
      const i = THIS_MACHINE.indexOf(name);
      return i === -1 ? THIS_MACHINE.length : i;
    };
    return {
      runners: all
        .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
        .map((r) => {
          const row = rows.get(r.name);
          return {
            ...runnerView(app.runners, r.name),
            kind: row?.connection ?? "this_machine",
            isolation: row?.isolation ?? "docker",
            ...(row?.sshHost ? { host: row.sshHost } : {}),
            ...(row?.sshUser ? { user: row.sshUser } : {}),
            ...(row?.sshPort ? { port: row.sshPort } : {}),
            agents: counts.get(r.name) ?? 0,
            warnings: checks.warnings(r.name),
            lastCheckedAt: checks.get(r.name).lastCheckedAt?.toISOString() ?? null,
          };
        }),
      defaultRunner: resolveRunnerAtCreate({
        kits: [],
        ...(teamDefault ? { teamDefault } : {}),
      }),
    };
  });

  app.get(
    "/api/runners/:name",
    {
      schema: {
        params: nameParams,
        querystring: z.object({ agentsOffset: z.coerce.number().int().min(0).default(0) }),
        response: { 200: runnerDetailSchema },
      },
    },
    async (req) => {
      const { name } = req.params;
      const [row] = await app.db.select().from(schema.runners).where(eq(schema.runners.name, name));
      if (!row) throw new ApiError(404, "not_found", UNKNOWN_RUNNER(name));
      await app.runners.recheck(name);
      const names = (await namedRunners(app.db)).get(name);
      const { agents, chiefsOfStaff } = await shownTo(req.viewer, names?.agents ?? []);
      const state = checks.get(name);
      const offset = req.query.agentsOffset;
      return {
        ...runnerView(app.runners, name),
        warnings: checks.warnings(name),
        lastCheckedAt: state.lastCheckedAt?.toISOString() ?? null,
        checks: state.checks,
        checking: state.checking,
        connection: {
          kind: row.connection,
          isolation: row.isolation,
          ...(row.sshHost ? { host: row.sshHost } : {}),
          ...(row.sshPort ? { port: row.sshPort } : {}),
          ...(row.sshUser ? { user: row.sshUser } : {}),
          ...(row.sshPublicKey ? { publicKey: row.sshPublicKey } : {}),
          ...(row.sshHostKey ? { hostKey: row.sshHostKey } : {}),
          ...(row.serverAddress ? { serverAddress: row.serverAddress } : {}),
        },
        agents: {
          total: agents.length,
          offset,
          items: agentsPage(agents, offset),
        },
        ...(chiefsOfStaff.length ? { chiefsOfStaff } : {}),
        profiles: names?.profiles ?? [],
        kits: names?.kits ?? [],
      };
    },
  );

  app.post("/api/runners/:name/check", { schema: { params: nameParams } }, async (req, reply) => {
    const runner = app.runners.get(req.params.name);
    if (!runner) throw new ApiError(404, "not_found", UNKNOWN_RUNNER(req.params.name));
    // The run is the background's: the page reads `checking` and the rows from the runner's detail.
    void checks.start(runner);
    return reply.code(202).send({ checking: true });
  });

  app.delete("/api/runners/:name", { schema: { params: nameParams } }, async (req, reply) => {
    const { name } = req.params;
    const [row] = await app.db.select().from(schema.runners).where(eq(schema.runners.name, name));
    if (!row) throw new ApiError(404, "not_found", UNKNOWN_RUNNER(name));
    if (row.connection === "this_machine")
      throw new ApiError(
        400,
        "this_machine_runner",
        "This machine's runners are built in, so they can't be deleted.",
      );
    const users = await runnerUsers(app.db, row);
    if (users.agents.length || users.profiles.length || users.kits.length) {
      const { agents, chiefsOfStaff } = await shownTo(req.viewer, users.agents);
      throw new ApiError(
        409,
        "runner_in_use",
        "This runner is still used by agents, profiles or kits.",
        {
          agents: agents.map(({ ref, handle, displayName }) => ({ ref, handle, displayName })),
          ...(chiefsOfStaff.length ? { chiefsOfStaff } : {}),
          profiles: users.profiles,
          kits: users.kits,
        },
      );
    }
    await app.db.delete(schema.runners).where(eq(schema.runners.id, row.id));
    checks.forget(name);
    await app.runners.reload();
    // New agents start on This machine (Docker) again, as when the team never picked one.
    if (app.teamSettings.get().defaultRunner === name) {
      await app.teamSettings.update(
        { defaultRunner: undefined },
        signedInUser(req).id,
        signedInActor(req),
      );
      app.bus.publishAll({ type: "settings_changed" });
    }
    return reply.code(204).send();
  });
};
