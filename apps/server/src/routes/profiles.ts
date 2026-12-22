import {
  type Actor,
  acknowledgedRiskSchema,
  createProfileBodySchema,
  issuesResponseSchema,
  nameSchema,
  profileConfigResponseSchema,
  profileDetailResponseSchema,
  profileFileSchema,
  profilesListSchema,
  putProfileConfigBodySchema,
  putProfileConfigResponseSchema,
  putProfileFileBodySchema,
  putProfileFileResponseSchema,
  validateProfileBodySchema,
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
import type { Viewer } from "../principals/viewer.ts";
import { profileView } from "../profiles/profile-view.ts";
import { runnerView } from "../runners/view.ts";

/** The lead of the refusal for an import that names what this server lacks (CPO clarification 17). */
export const PROFILE_IMPORT_NEEDS = "This profile needs";

const params = z.object({ name: nameSchema });
const fileParams = z.object({ name: nameSchema, file: profileFileSchema });
const importQuery = z.object({ acknowledgedRisk: acknowledgedRiskSchema.optional() });

export const profilesRoutes: FastifyPluginAsyncZod = async (app) => {
  const humanOf = (req: FastifyRequest): Extract<Actor, { kind: "human" }> => {
    const { ref, handle } = signedInUser(req);
    return { kind: "human", ref, handle };
  };

  /** The detail with its effective view (`default`, its kits, its own). */
  const detailOf = async (name: string, viewer: Viewer) => {
    const profile = await app.profiles.detail(name, viewer);
    const capabilities = await profileView(app.db, app.kits, profile);
    return capabilities ? { ...profile, capabilities } : profile;
  };

  app.get("/api/profiles", { schema: { response: { 200: profilesListSchema } } }, async (req) => {
    const rows = await app.profiles.scan();
    const counts = await app.profiles.spawnableByCounts(req.viewer);
    // What spawning a profile grants beyond `default` (every agent carries that): its own secrets and its kits'. A
    // profile's `kits:` can't list `default` (validation refuses it), so its secrets never appear here.
    const kitSecrets = new Map(
      (await app.kits.indexed()).map((k) => [k.name, k.config.secrets ?? {}]),
    );
    const envNamesOf = (
      config: Awaited<ReturnType<typeof app.profiles.scan>>[number]["config"],
    ) => {
      const names = new Set(Object.keys(config?.secrets ?? {}));
      for (const kit of config?.kits ?? [])
        for (const n of Object.keys(kitSecrets.get(kit) ?? {})) names.add(n);
      return [...names].sort();
    };
    return {
      profiles: rows.map((r) => ({
        name: r.name,
        // An unparseable profile.yaml still lists, under its folder name.
        displayName: r.config?.displayName ?? r.name,
        description: r.config?.description ?? "",
        ...(r.config?.runner ? { runner: runnerView(app.runners, r.config.runner) } : {}),
        ...(r.config?.harness ? { harness: r.config.harness } : {}),
        ...(r.config?.credential ? { credential: r.config.credential } : {}),
        // Codex has no permission mode.
        ...(r.config?.harness === "claude" ? { permissionMode: r.config.permissionMode } : {}),
        errors: r.issues.filter((i) => i.severity === "error").length,
        warnings: r.issues.filter((i) => i.severity === "warning").length,
        spawnableBy: counts.get(r.name) ?? 0,
        secretEnvNames: envNamesOf(r.config),
      })),
    };
  });

  app.get(
    "/api/profiles/:name",
    { schema: { params, response: { 200: profileDetailResponseSchema } } },
    async (req) => ({ profile: await detailOf(req.params.name, req.viewer) }),
  );

  /**
   * U2 §15.3: the profile's `avatar.svg` (on the drive, in its folder), never through a link (`readAvatar`). The folder
   * is the indexed profile's, never the URL's; anything absent, rejected or over 256 KB is 404. The SVG is locked down:
   * no sniffing, and a CSP that forbids scripts and fetches and sandboxes it even when opened directly. It's loaded by
   * signed link (spec §4.6), whose URL changes at every mint: a short private cache, never `immutable`.
   */
  app.get("/api/profiles/:name/avatar.svg", { schema: { params } }, async (req, reply) => {
    const row = await app.profiles.scanOne(req.params.name);
    const avatar = row ? await app.profiles.avatar(row.name) : null;
    if (!avatar) throw new ApiError(404, "avatar_not_found", "This profile has no avatar.");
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

  /** Blank, a copy of a profile (`from`), or Save as profile (`fromAgent`, spec §8.2). */
  app.post(
    "/api/profiles",
    { schema: { body: createProfileBodySchema, response: { 201: profileDetailResponseSchema } } },
    async (req, reply) => {
      const { from, fromAgent, ...b } = req.body;
      const actor = humanOf(req);
      if (from !== undefined) await app.profiles.copyFrom({ ...b, from }, actor);
      else if (fromAgent !== undefined)
        await app.profiles.fromAgent({ ...b, agentRef: fromAgent }, actor);
      else await app.profiles.create(b, actor);
      return reply.code(201).send({ profile: await detailOf(b.name, req.viewer) });
    },
  );

  app.put(
    "/api/profiles/:name/files/:file",
    {
      schema: {
        params: fileParams,
        body: putProfileFileBodySchema,
        response: { 200: putProfileFileResponseSchema },
      },
    },
    async (req) =>
      app.profiles.writeFile(
        req.params.name,
        req.params.file,
        req.body.content,
        req.body.baseHash,
        humanOf(req),
        req.body.acknowledgedRisk,
      ),
  );

  app.get(
    "/api/profiles/:name/config",
    { schema: { params, response: { 200: profileConfigResponseSchema } } },
    async (req) => ({
      ...(await app.profiles.readConfig(req.params.name)),
      host: { sysbox: await app.sysbox(), defaultImage: app.config.defaultImage },
    }),
  );

  app.put(
    "/api/profiles/:name/config",
    {
      schema: {
        params,
        body: putProfileConfigBodySchema,
        response: { 200: putProfileConfigResponseSchema },
      },
    },
    async (req) => {
      const { changed: _changed, ...saved } = await app.profiles.writeConfig(
        req.params.name,
        req.body.doc,
        req.body.baseHashes,
        humanOf(req),
        req.body.acknowledgedRisk,
      );
      return saved;
    },
  );

  app.post(
    "/api/profiles/:name/validate",
    {
      schema: { params, body: validateProfileBodySchema, response: { 200: issuesResponseSchema } },
    },
    async (req) => ({
      issues: await app.profiles.validate(req.params.name, req.body.file, req.body.content),
    }),
  );

  // The export zip arrives as a raw body; the import's size is capped here, then again when it is unpacked.
  app.addContentTypeParser(
    "application/zip",
    { parseAs: "buffer", bodyLimit: MAX_EXPORT_ZIP_BYTES },
    (_req, body, done) => done(null, body),
  );

  app.get("/api/profiles/:name/export", { schema: { params } }, async (req, reply) => {
    const docs = await app.profiles.exportDocuments(req.params.name);
    return reply
      .header("Content-Type", "application/zip")
      .header(
        "Content-Disposition",
        `attachment; filename="${exportFileName("profile", req.params.name)}"`,
      )
      .send(
        Buffer.from(
          exportBundle(
            "profile",
            req.params.name,
            docs,
            await app.profiles.exportTree(req.params.name),
          ),
        ),
      );
  });

  // The body is the zip, so a local profile's acknowledgement (spec §13.1) rides in the query.
  app.post("/api/profiles/import", { schema: { querystring: importQuery } }, async (req, reply) => {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/zip"))
      throw new ApiError(415, "unsupported_media_type", EXPORT_MSG.noZipBody);
    const bundle = importBundle(new Uint8Array(req.body as Buffer));
    expectKind(bundle, "profile");
    // One message names everything this server lacks; nothing is written.
    const missing = await app.profiles.missingReferences(bundle.documents, bundle.files);
    if (hasMissing(missing))
      throw new ApiError(400, "invalid_config", missingMessage(PROFILE_IMPORT_NEEDS, missing), {
        issues: [],
        missing,
      });
    try {
      await app.profiles.importDocuments(
        bundle.name,
        bundle.documents,
        humanOf(req),
        req.query.acknowledgedRisk,
        bundle.files,
      );
    } catch (e) {
      // A refusal carries the archive's own name, so the web titles its risk dialog from it, not from the file's name.
      if (e instanceof ApiError && e.code === "invalid_config")
        throw new ApiError(e.status, e.code, e.message, { ...e.extra, name: bundle.name });
      throw e;
    }
    return reply.code(201).send({ profile: await detailOf(bundle.name, req.viewer) });
  });

  app.delete("/api/profiles/:name", { schema: { params } }, async (req, reply) => {
    await app.profiles.remove(req.params.name, humanOf(req));
    return reply.code(204).send();
  });
};
