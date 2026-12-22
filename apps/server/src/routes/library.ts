import {
  folderListingSchema,
  openFileSchema,
  skillDetailSchema,
  skillGroupsResponseSchema,
  skillNamesBodySchema,
  skillPathQuerySchema,
  skillSourceAddBodySchema,
  skillSourcePreviewBodySchema,
  sourceDetailSchema,
  sourcePreviewSchema,
  sourceRemovedSchema,
  sourceUpdateBodySchema,
  sourceViewSchema,
} from "@brownie/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInActor, signedInUser } from "../auth/scope.ts";
import { ApiError } from "../errors.ts";
import { asciiFileName, servedFileHeaders } from "../http/served-file.ts";
import { GitError } from "../library/git.ts";
import { listSkillFolder, openSkillFile, rawSkillFile } from "../library/skill-files.ts";
import { FILE_MIME } from "../uploads/sniff.ts";

const skillParams = z.object({ group: z.string().min(1), name: z.string().min(1) });
const SVG_MIME = "image/svg+xml";
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const idParams = z.object({ id: z.string().min(1) });

/**
 * The Library (spec §9): skills and their sources. Humans only: the auth scope takes a session, never an agent
 * token, and the Brownie MCP server registers no Library tool (spec §11.1). The sources service publishes `library_changed` after every write.
 */
export const libraryRoutes: FastifyPluginAsyncZod = async (app) => {
  const by = (req: FastifyRequest) => {
    const { id, ref, handle } = signedInUser(req);
    return { id, ref, handle };
  };

  // Reads (§9.1).

  app.get(
    "/api/library/skills",
    { schema: { response: { 200: skillGroupsResponseSchema } } },
    async (req) => ({
      hostDir: app.config.hostClaudeDir,
      groups: await app.library.skills(req.viewer),
    }),
  );

  app.get(
    "/api/library/skills/:group/:name",
    { schema: { params: skillParams, response: { 200: skillDetailSchema } } },
    async (req) => app.library.detail(req.params.group, req.params.name, req.viewer),
  );

  // A skill's folder is untrusted content: every read goes through the no-follow walk in skill-files.ts.

  app.get(
    "/api/library/skills/:group/:name/list",
    {
      schema: {
        params: skillParams,
        querystring: skillPathQuerySchema,
        response: { 200: folderListingSchema },
      },
    },
    async (req) => {
      const { dir, walk } = await app.library.skillFiles(
        req.params.group,
        req.params.name,
        req.viewer,
      );
      return listSkillFolder(app.library.drive, dir, req.query.path, walk);
    },
  );

  app.get(
    "/api/library/skills/:group/:name/file",
    {
      schema: {
        params: skillParams,
        querystring: skillPathQuerySchema,
        response: { 200: openFileSchema },
      },
    },
    async (req) => {
      const dir = await app.library.skillDir(req.params.group, req.params.name, req.viewer);
      return openSkillFile(app.library.drive, dir, req.query.path);
    },
  );

  /** An image inline at its sniffed type, an SVG inline under a style-only CSP; everything else (and download=1) an attachment. */
  app.get(
    "/api/library/skills/:group/:name/raw",
    {
      // No automatic HEAD: it would stream the whole file.
      exposeHeadRoute: false,
      schema: { params: skillParams, querystring: skillPathQuerySchema },
    },
    async (req, reply) => {
      const dir = await app.library.skillDir(req.params.group, req.params.name, req.viewer);
      const file = await rawSkillFile(app.library.drive, dir, req.query.path);
      const inlineOk = req.query.download !== "1";
      const mime = inlineOk ? (file.image ?? (file.svg ? SVG_MIME : undefined)) : undefined;
      return servedFileHeaders(reply, {
        mime: mime ?? FILE_MIME,
        type: mime ? "inline" : "attachment",
        asciiName: asciiFileName(file.name),
        originalName: file.name,
        ...(mime === SVG_MIME ? { csp: SVG_CSP } : {}),
      })
        .header("content-length", file.size)
        .send(file.stream ?? Buffer.alloc(0));
    },
  );

  app.get(
    "/api/library/sources/:id",
    { schema: { params: idParams, response: { 200: sourceViewSchema } } },
    async (req) => {
      const detail = await app.skillSources.detailOf(req.params.id, req.viewer);
      if (!detail.updateCommit) return { ...detail, update: null };
      // A view that can't be built (the new commit can't be fetched or checked out) leaves the peek without its
      // changes, not without the source. Anything else is a bug and surfaces as a 500.
      const update = await app.skillSources.updateView(req.params.id).catch((e: unknown) => {
        if (!(e instanceof GitError || e instanceof ApiError)) throw e;
        req.log.warn({ err: e }, "building the update view failed");
        return null;
      });
      return { ...detail, update };
    },
  );

  // Skill sources (§9.2).

  app.post(
    "/api/library/sources/preview",
    { schema: { body: skillSourcePreviewBodySchema, response: { 200: sourcePreviewSchema } } },
    async (req) => app.skillSources.preview(req.body, by(req)),
  );

  app.post(
    "/api/library/sources",
    {
      schema: {
        body: skillSourceAddBodySchema,
        response: { 201: sourceDetailSchema, 202: sourceDetailSchema },
      },
    },
    async (req, reply) => {
      const { status, source } = await app.skillSources.add(req.body, by(req), signedInActor(req));
      return reply.code(status).send(source);
    },
  );

  app.post(
    "/api/library/sources/:id/find",
    { schema: { params: idParams, response: { 200: sourcePreviewSchema } } },
    async (req) => app.skillSources.find(req.params.id),
  );

  app.post(
    "/api/library/sources/:id/add",
    {
      schema: {
        params: idParams,
        body: skillNamesBodySchema,
        response: { 200: sourceDetailSchema },
      },
    },
    async (req) => app.skillSources.addSkills(req.params.id, req.body.skills, by(req)),
  );

  app.post(
    "/api/library/sources/:id/check",
    { schema: { params: idParams, response: { 200: sourceDetailSchema } } },
    async (req) => app.skillSources.check(req.params.id, req.viewer),
  );

  app.post(
    "/api/library/sources/:id/update",
    {
      schema: {
        params: idParams,
        body: sourceUpdateBodySchema,
        response: { 200: sourceDetailSchema },
      },
    },
    async (req) =>
      app.skillSources.update(req.params.id, req.body.commit, by(req), signedInActor(req)),
  );

  app.post(
    "/api/library/sources/:id/fetch",
    { schema: { params: idParams, response: { 200: sourceDetailSchema } } },
    async (req) => app.skillSources.refetch(req.params.id, req.viewer),
  );

  app.post(
    "/api/library/check",
    { schema: { response: { 202: z.object({}) } } },
    async (_req, reply) => {
      // Progress arrives as `library_changed` frames, one per checked source (§9.2).
      await app.skillSources.startCheckAll();
      return reply.code(202).send({});
    },
  );

  // Removal and Undo (§9.4).

  app.delete(
    "/api/library/sources/:id",
    { schema: { params: idParams, response: { 200: sourceRemovedSchema } } },
    async (req) => app.skillSources.remove(req.params.id, req.viewer, signedInActor(req)),
  );

  app.post(
    "/api/library/sources/:id/restore",
    { schema: { params: idParams, response: { 200: sourceDetailSchema } } },
    async (req) => app.skillSources.restore(req.params.id, by(req)),
  );
};
