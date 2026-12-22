import { runnerListSchema, THIS_MACHINE_DOCKER, THIS_MACHINE_HOST } from "@brownie/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { resolveRunnerAtCreate } from "../runners/registry.ts";
import { agentsPerRunner } from "../runners/runners-service.ts";
import { runnerView } from "../runners/view.ts";

const THIS_MACHINE = [THIS_MACHINE_DOCKER, THIS_MACHINE_HOST];

/**
 * `GET /api/runners` (runners spec §14): every runner with its status, the reason when it isn't ready, its
 * capabilities and how many agents name it; this machine's two first, then the rest by name; and the runner a new agent
 * gets when nothing names one. For any signed-in user: the runner field lists them.
 */
export const runnerRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get("/api/runners", { schema: { response: { 200: runnerListSchema } } }, async () => {
    const all = app.runners.all();
    // Asked again, so a Docker Engine started after boot is found.
    await Promise.all(all.map((r) => app.runners.recheck(r.name)));
    const counts = await agentsPerRunner(app.db);
    const teamDefault = app.teamSettings.get().defaultRunner;
    const rank = (name: string) => {
      const i = THIS_MACHINE.indexOf(name);
      return i === -1 ? THIS_MACHINE.length : i;
    };
    return {
      runners: all
        .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
        .map((r) => ({ ...runnerView(app.runners, r.name), agents: counts.get(r.name) ?? 0 })),
      defaultRunner: resolveRunnerAtCreate({
        kits: [],
        ...(teamDefault ? { teamDefault } : {}),
      }),
    };
  });
};
