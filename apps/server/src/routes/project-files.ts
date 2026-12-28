import { schema } from "@brownie/db";
import {
  deletedFileSchema,
  folderListingSchema,
  lastChangesSchema,
  MAX_TEXT_BYTES,
  newFolderSchema,
  openFileSchema,
  savedFileSchema,
  undoDeleteSchema,
  uploadedFileSchema,
} from "@brownie/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInUser } from "../auth/scope.ts";
import { DRIVE_TOO_LARGE, type DriveClient } from "../drive/client.ts";
import { EVERYONE, projectFolder } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import { DriveFiles, type FileRootSpec, parseDrivePath } from "../files/drive-files.ts";
import { asciiFileName, servedFileHeaders } from "../http/served-file.ts";
import { lastChanges } from "../projects/last-changes.ts";
import { projectArchived } from "../projects/project-errors.ts";
import { bodyStream, UploadIdleError } from "../uploads/body-stream.ts";
import { FILE_MIME } from "../uploads/sniff.ts";
import { MAX_UPLOAD_BYTES } from "../uploads/store.ts";

/** Everyone's folder has no project; this stands in for a project's id. */
const EVERYONE_ID = "everyone";

const idParams = z.object({ id: z.string() });
const fileParams = idParams.extend({ "*": z.string().default("") });

/**
 * The files of a project, or of Everyone (`everyone` as the id). Any signed-in human browses and changes them, as they do
 * an agent's files, and the drive records each change as theirs. A delete happens at once and can be undone for a short
 * while, because these folders keep history. An archived project's files can only be read.
 * `looker`: the drive with a limit on each call, for what only looks.
 */
export const projectFilesRoutes: FastifyPluginAsyncZod<{ looker: DriveClient }> = async (
  app,
  { looker },
) => {
  const { drive } = app.library;
  /** The folder with its id as stored now, read for each request: the job that puts a folder back can store another. */
  const root = async (id: string, to: "read" | "change"): Promise<FileRootSpec> => {
    if (id !== EVERYONE_ID) {
      const project = await app.projects.folder(id);
      if (to === "change" && project.archived) throw projectArchived();
      return shared(project.id, projectFolder(project.folder), project.folderId);
    }
    const [row] = await app.db
      .select({ folderId: schema.teamSettings.everyoneFolderId })
      .from(schema.teamSettings);
    return shared(id, EVERYONE, row?.folderId ?? null);
  };
  const shared = (id: string, path: string, folderId: string | null): FileRootSpec => ({
    kind: "shared",
    path,
    folderId,
    blocked: () => app.acl.blocked(id),
    away: () => app.acl.putBack(id),
  });
  /** The files at the request's id, changed as the signed-in person. */
  const filesOf = async (req: FastifyRequest<{ Params: { id: string } }>, to: "read" | "change") =>
    new DriveFiles(drive, await root(req.params.id, to), drive.as(signedInUser(req).id), looker);
  /**
   * Every change of the files goes through here. A project's is counted from before the project is read, so it is either
   * counted before an archive is saved, or sees the archive (`ProjectWrites`).
   */
  const changing = <T>(
    req: FastifyRequest<{ Params: { id: string } }>,
    change: (files: DriveFiles) => Promise<T>,
  ): Promise<T> => {
    const run = async () => change(await filesOf(req, "change"));
    const { id } = req.params;
    return id === EVERYONE_ID ? run() : app.projectWrites.during(id, run);
  };

  app.get(
    "/api/projects/last-changes",
    { schema: { response: { 200: lastChangesSchema } } },
    async (req) => {
      const projects = (await app.projects.folders()).map(({ id, folder }) => ({
        id,
        path: projectFolder(folder),
      }));
      const folders = [{ id: EVERYONE_ID, path: EVERYONE }, ...projects];
      return { changes: await lastChanges({ drive: looker, log: req.log }, folders) };
    },
  );

  // Scoped to this plugin: the editor sends a file's text as text/plain; an upload is a raw octet-stream body that the
  // route streams to the drive itself (a stream parser bypasses Fastify's bodyLimit: `DriveFiles.upload` counts).
  app.addContentTypeParser("text/plain", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) =>
    done(null, payload),
  );

  /** `as=list` a folder's rows, `as=file` (the default) what the browser shows, `as=raw` the bytes. */
  for (const url of ["/api/projects/:id/files", "/api/projects/:id/files/*"])
    app.get(
      url,
      {
        // No automatic HEAD: it would stream the whole file.
        exposeHeadRoute: false,
        schema: {
          params: fileParams,
          querystring: z.object({
            as: z.enum(["list", "file", "raw"]).default("file"),
            download: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        const segments = parseDrivePath(req.params["*"]);
        const files = await filesOf(req, "read");
        if (req.query.as === "list") return folderListingSchema.parse(await files.list(segments));
        if (req.query.as === "file") return openFileSchema.parse(await files.open(segments));
        const file = await files.raw(segments);
        const image = req.query.download === "1" ? undefined : file.image;
        return servedFileHeaders(reply, {
          mime: image ?? FILE_MIME,
          type: image ? "inline" : "attachment",
          asciiName: asciiFileName(file.name),
          originalName: file.name,
        })
          .header("content-length", file.size)
          .send(file.stream ?? Buffer.alloc(0));
      },
    );

  /**
   * text/plain saves a file's text if it is still what the editor opened (`ifMatch`: the hash it showed, or "none" for
   * a new file); an octet-stream body is an upload, which refuses a name that is taken unless `replace=1`.
   */
  app.put(
    "/api/projects/:id/files/*",
    {
      bodyLimit: MAX_TEXT_BYTES,
      schema: {
        params: fileParams,
        querystring: z.object({
          ifMatch: z
            .string()
            .regex(/^([0-9a-f]{64}|none)$/)
            .optional(),
          replace: z.string().optional(),
        }),
      },
    },
    async (req, reply) => {
      const segments = parseDrivePath(req.params["*"]);
      const type = String(req.headers["content-type"] ?? "");
      if (type.startsWith("text/plain")) {
        const { ifMatch } = req.query;
        if (ifMatch === undefined)
          throw new ApiError(400, "validation_error", "ifMatch is required to save a file.");
        const content = req.body;
        if (!Buffer.isBuffer(content))
          throw new ApiError(415, "unsupported_media_type", "Send the file as text/plain.");
        return savedFileSchema.parse(
          await changing(req, (files) =>
            files.save(segments, content, ifMatch === "none" ? null : ifMatch),
          ),
        );
      }
      if (!type.startsWith("application/octet-stream"))
        throw new ApiError(
          415,
          "unsupported_media_type",
          "Send the file as text/plain or application/octet-stream.",
        );
      const declared = Number(req.headers["content-length"]);
      if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
        reply.header("connection", "close");
        throw new ApiError(413, "too_large", DRIVE_TOO_LARGE);
      }
      try {
        const out = await changing(req, (files) =>
          files.upload(segments, bodyStream(req.raw), { replace: req.query.replace === "1" }),
        );
        return reply.code(201).send(uploadedFileSchema.parse(out));
      } catch (e) {
        // The rest of the body may be unread: close the connection after answering.
        reply.header("connection", "close");
        if (e instanceof UploadIdleError) throw new ApiError(408, "upload_stalled", e.message);
        // The client left before the body was whole: not the server's error.
        if (req.raw.aborted && !(e instanceof ApiError))
          throw new ApiError(400, "upload_aborted", "The upload was cut off.");
        throw e;
      }
    },
  );

  app.post(
    "/api/projects/:id/folders",
    { schema: { params: idParams, body: newFolderSchema } },
    async (req, reply) => {
      const segments = parseDrivePath(req.body.path);
      const out = await changing(req, (files) => files.mkdir(segments));
      return reply.code(201).send(out);
    },
  );

  /** Deletes at once; the answer carries what the undo needs, or no undo for a link. */
  app.delete("/api/projects/:id/files/*", { schema: { params: fileParams } }, async (req) => {
    const segments = parseDrivePath(req.params["*"]);
    const { undo } = await changing(req, (files) => files.remove(segments));
    return deletedFileSchema.parse({
      undo: undo && { at: undo.at.toISOString(), undoUntil: undo.undoUntil.toISOString() },
    });
  });

  app.post(
    "/api/projects/:id/undo",
    { schema: { params: idParams, body: undoDeleteSchema } },
    async (req, reply) => {
      const segments = parseDrivePath(req.body.path);
      await changing(req, (files) => files.undoRemove(segments, new Date(req.body.at)));
      return reply.code(204).send();
    },
  );
};
