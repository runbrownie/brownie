import {
  createdProjectSchema,
  createProjectSchema,
  projectFolderPreviewSchema,
  projectSchema,
  projectsSchema,
  updateProjectSchema,
} from "@brownie/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInActor } from "../auth/scope.ts";
import { agentNotFound } from "../projects/project-errors.ts";
import { refSchema } from "./ref-params.ts";

const idParams = z.object({ id: z.string() });
const agentParams = idParams.extend({ ref: refSchema });
const answersProject = { response: { 200: projectSchema } };

/**
 * Projects for people (projects spec §5): any signed-in person may use all of it, and an agent's token none of it.
 * What a project is and who may be assigned are `ProjectService`'s to say; a route only turns refs into agents.
 */
export const projectsRoutes: FastifyPluginAsyncZod = async (app) => {
  /** The id of the agent at a ref. One this person may not see answers like one that doesn't exist. */
  const agentId = async (req: FastifyRequest, ref: string): Promise<string> => {
    const agent = await app.store.agentByRef(ref, req.viewer);
    if (!agent) throw agentNotFound();
    return agent.id;
  };

  app.get("/api/projects", { schema: { response: { 200: projectsSchema } } }, () =>
    app.projects.list(),
  );

  app.get(
    "/api/projects/folder",
    {
      schema: {
        querystring: z.object({ name: z.string() }),
        response: { 200: projectFolderPreviewSchema },
      },
    },
    async (req) => ({ folder: await app.projects.previewFolder(req.query.name) }),
  );

  app.get("/api/projects/:id", { schema: { params: idParams, ...answersProject } }, (req) =>
    app.projects.get(req.params.id),
  );

  app.post(
    "/api/projects",
    { schema: { body: createProjectSchema, response: { 201: createdProjectSchema } } },
    async (req, reply) => {
      const { name, description, agents = [] } = req.body;
      const agentIds: string[] = [];
      for (const ref of agents) agentIds.push(await agentId(req, refSchema.parse(ref)));
      const created = await app.projects.create(signedInActor(req), {
        name,
        description,
        agentIds,
      });
      return reply.code(201).send(created);
    },
  );

  app.patch(
    "/api/projects/:id",
    { schema: { params: idParams, body: updateProjectSchema, ...answersProject } },
    (req) => app.projects.update(signedInActor(req), req.params.id, req.body),
  );

  app.put(
    "/api/projects/:id/agents/:ref",
    { schema: { params: agentParams, ...answersProject } },
    async (req) =>
      app.projects.addAgents(signedInActor(req), req.params.id, [
        await agentId(req, req.params.ref),
      ]),
  );

  app.delete(
    "/api/projects/:id/agents/:ref",
    { schema: { params: agentParams, ...answersProject } },
    async (req) =>
      app.projects.removeAgent(
        signedInActor(req),
        req.params.id,
        await agentId(req, req.params.ref),
      ),
  );
};
