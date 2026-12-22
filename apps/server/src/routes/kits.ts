import {
  type Actor,
  createKitBodySchema,
  kitDetailResponseSchema,
  kitsListResponseSchema,
  nameSchema,
  putKitFilesBodySchema,
} from "@brownie/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInUser } from "../auth/scope.ts";
import {
  EXPORT_MSG,
  expectKind,
  exportBundle,
  exportFileName,
  hasMissing,
  importBundle,
  MAX_EXPORT_ZIP_BYTES,
  missingMessage,
} from "../config-docs/export.ts";
import { ApiError } from "../errors.ts";
import { DEFAULT_KIT, type KitCarriers } from "../kits/kit-index.ts";

/** The lead of the refusal for an import that names what this server lacks (CPO clarification 17). */
export const KIT_IMPORT_NEEDS = "This kit needs";

const params = z.object({ name: nameSchema });

/**
 * Kits (spec §5, §13.4): list, create, read, a multi-file write and delete. Kit names are permanent: there is no rename
 * and no PATCH, and a `name` in any body but create's is an Unknown field. (strict schemas).
 */
export const kitsRoutes: FastifyPluginAsyncZod = async (app) => {
  const humanOf = (req: FastifyRequest): Extract<Actor, { kind: "human" }> => {
    const { ref, handle } = signedInUser(req);
    return { kind: "human", ref, handle };
  };

  /** Rescans; `default` first, then by name. */
  app.get("/api/kits", { schema: { response: { 200: kitsListResponseSchema } } }, async (req) => {
    const rows = await app.kits.scan();
    rows.sort((a, b) =>
      a.name === DEFAULT_KIT ? -1 : b.name === DEFAULT_KIT ? 1 : a.name.localeCompare(b.name),
    );
    const kits = [];
    const carriers = await app.kits.carriedByEach(
      rows.map((r) => r.name),
      req.viewer,
    );
    for (const r of rows) {
      const c = carriers.get(r.name) as KitCarriers;
      kits.push({
        name: r.name,
        displayName: r.config?.display_name ?? r.name,
        description: r.config?.description ?? "",
        valid: r.valid,
        issues: r.issues.length,
        carriedBy: { agents: c.agents.length, profiles: c.profiles.length },
      });
    }
    return { kits };
  });

  /** Blank, or a copy of another kit (`from`). */
  app.post(
    "/api/kits",
    { schema: { body: createKitBodySchema, response: { 201: kitDetailResponseSchema } } },
    async (req, reply) => {
      await app.kits.create(req.body, humanOf(req));
      return reply.code(201).send({ kit: await app.kits.detail(req.body.name, req.viewer) });
    },
  );

  app.get(
    "/api/kits/:name",
    { schema: { params, response: { 200: kitDetailResponseSchema } } },
    async (req) => ({ kit: await app.kits.detail(req.params.name, req.viewer) }),
  );

  // One PUT for several files, so an editor save touching kit.yaml and mcp.json is all or none.
  app.put(
    "/api/kits/:name/files",
    {
      schema: { params, body: putKitFilesBodySchema, response: { 200: kitDetailResponseSchema } },
    },
    async (req) => {
      await app.kits.writeFiles(req.params.name, req.body.files, humanOf(req));
      return { kit: await app.kits.detail(req.params.name, req.viewer) };
    },
  );

  // The export zip arrives as a raw body; the import's size is capped here, then again when it is unpacked.
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer", bodyLimit: MAX_EXPORT_ZIP_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.get("/api/kits/:name/export", { schema: { params } }, async (req, reply) => {
    const docs = await app.kits.exportDocuments(req.params.name);
    return reply
      .header("Content-Type", "application/zip")
      .header(
        "Content-Disposition",
        `attachment; filename="${exportFileName("kit", req.params.name)}"`,
      )
      .send(
        Buffer.from(
          exportBundle("kit", req.params.name, docs, await app.kits.exportTree(req.params.name)),
        ),
      );
  });

  app.post("/api/kits/import", {}, async (req, reply) => {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/zip"))
      throw new ApiError(415, "unsupported_media_type", EXPORT_MSG.noZipBody);
    const bundle = importBundle(new Uint8Array(req.body as Buffer));
    expectKind(bundle, "kit");
    // One message names everything this server lacks; nothing is written.
    const missing = await app.kits.missingReferences(bundle.documents, bundle.files);
    if (hasMissing(missing))
      throw new ApiError(400, "invalid_config", missingMessage(KIT_IMPORT_NEEDS, missing), {
        issues: [],
        missing,
      });
    await app.kits.importDocuments(bundle.name, bundle.documents, humanOf(req), bundle.files);
    return reply.code(201).send({ kit: await app.kits.detail(bundle.name, req.viewer) });
  });

  app.delete("/api/kits/:name", { schema: { params } }, async (req, reply) => {
    await app.kits.remove(req.params.name, humanOf(req));
    return reply.code(204).send();
  });
};
