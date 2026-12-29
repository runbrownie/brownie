import {
  deletedFileSchema,
  folderListingSchema,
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
import { DRIVE_TOO_LARGE } from "../drive/client.ts";
import { EVERYONE } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import { DriveFiles, parseDrivePath } from "../files/drive-files.ts";
import { asciiFileName, servedFileHeaders } from "../http/served-file.ts";
import { bodyStream, UploadIdleError } from "../uploads/body-stream.ts";
import { FILE_MIME } from "../uploads/sniff.ts";
import { MAX_UPLOAD_BYTES } from "../uploads/store.ts";

const wildcard = z.object({ "*": z.string().default("") });

/**
 * Team files: Everyone's folder, which every live agent reads and writes and which keeps history. Any signed-in human
 * browses and changes it, as they do an agent's files, and the drive records each change as theirs. A delete happens
 * at once and can be undone for a short while, because the history lets the drive bring the file back.
 */
export const teamFilesRoutes: FastifyPluginAsyncZod = async (app) => {
  const { drive } = app.library;
  const files = new DriveFiles(drive, EVERYONE);
  const filesAs = (req: FastifyRequest) =>
    new DriveFiles(drive, EVERYONE, drive.as(signedInUser(req).id));

  // Scoped to this plugin: the editor sends a file's text as text/plain; an upload is a raw octet-stream body that the
  // route streams to the drive itself (a stream parser bypasses Fastify's bodyLimit: `DriveFiles.upload` counts).
  app.addContentTypeParser("text/plain", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) =>
    done(null, payload),
  );

  /** `as=list` a folder's rows, `as=file` (the default) what the browser shows, `as=raw` the bytes. */
  for (const url of ["/api/team-files", "/api/team-files/*"])
    app.get(
      url,
      {
        // No automatic HEAD: it would stream the whole file.
        exposeHeadRoute: false,
        schema: {
          params: wildcard,
          querystring: z.object({
            as: z.enum(["list", "file", "raw"]).default("file"),
            download: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        const segments = parseDrivePath(req.params["*"]);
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
    "/api/team-files/*",
    {
      bodyLimit: MAX_TEXT_BYTES,
      schema: {
        params: wildcard,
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
        if (!Buffer.isBuffer(req.body))
          throw new ApiError(415, "unsupported_media_type", "Send the file as text/plain.");
        return savedFileSchema.parse(
          await filesAs(req).save(segments, req.body, ifMatch === "none" ? null : ifMatch),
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
        const out = await filesAs(req).upload(segments, bodyStream(req.raw), {
          replace: req.query.replace === "1",
        });
        return reply.code(201).send(uploadedFileSchema.parse(out));
      } catch (e) {
        // The rest of the body may be unread: close the connection after answering.
        reply.header("connection", "close");
        if (e instanceof UploadIdleError) throw new ApiError(408, "upload_stalled", e.message);
        throw e;
      }
    },
  );

  app.post("/api/team-files/folders", { schema: { body: newFolderSchema } }, async (req, reply) => {
    const out = await filesAs(req).mkdir(parseDrivePath(req.body.path));
    return reply.code(201).send(out);
  });

  /** Deletes at once; the answer carries what the undo needs, or no undo for a link. */
  app.delete("/api/team-files/*", { schema: { params: wildcard } }, async (req) => {
    const { undo } = await filesAs(req).remove(parseDrivePath(req.params["*"]));
    return deletedFileSchema.parse({
      undo: undo && { at: undo.at.toISOString(), undoUntil: undo.undoUntil.toISOString() },
    });
  });

  app.post("/api/team-files/undo", { schema: { body: undoDeleteSchema } }, async (req, reply) => {
    await filesAs(req).undoRemove(parseDrivePath(req.body.path), new Date(req.body.at));
    return reply.code(204).send();
  });
};
