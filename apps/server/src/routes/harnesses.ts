import {
  HARNESSES,
  harnessIdSchema,
  harnessListSchema,
  harnessModelsSchema,
} from "@brownie/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { ApiError } from "../errors.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";

/** The harnesses and whether the boot probe found each installed (spec §6.2). */
export const harnessRoutes: FastifyPluginAsyncZod<{ harnesses: HarnessRegistry }> = async (
  app,
  { harnesses },
) => {
  app.get("/api/harnesses", { schema: { response: { 200: harnessListSchema } } }, async () => ({
    harnesses: harnesses.all().map((a) => ({
      id: a.id,
      label: a.label,
      installed: harnesses.installed(a.id),
      harnessCapabilities: a.harnessCapabilities,
      credentialKinds: [...a.credentialKinds],
      ...(HARNESSES[a.id].localRisk ? { localRisk: HARNESSES[a.id].localRisk } : {}),
    })),
  }));
  /** The models a harness offers, with each one's efforts where it has them (spec §13.6); Configure's suggestions. */
  app.get(
    "/api/harnesses/:id/models",
    {
      schema: {
        params: z.object({ id: z.string() }),
        response: {
          200: harnessModelsSchema,
        },
      },
    },
    async (req) => {
      const id = harnessIdSchema.safeParse(req.params.id);
      if (!id.success) throw new ApiError(404, "harness_not_found", "No such harness");
      return { models: await harnesses.get(id.data).models() };
    },
  );
};
