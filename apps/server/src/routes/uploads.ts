import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInUser } from "../auth/scope.ts";
import {
  DRIVE_NAME_REFUSED,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  DriveError,
  isOutsideFolder,
} from "../drive/client.ts";
import { servedFileHeaders } from "../http/served-file.ts";
import { bodyStream, UploadIdleError } from "../uploads/body-stream.ts";
import { UploadAgentEndedError, UploadLimitError } from "../uploads/service.ts";
import { MAX_UPLOAD_BYTES, UploadExistsError, UploadTooLargeError } from "../uploads/store.ts";
import { NO_AGENT_AT_REF, refParams, refSchema } from "./ref-params.ts";

const uploadParams = z.object({ ref: refSchema, id: z.string().min(1).max(64) });
const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.code(status).send({ error: { code, message } });
const TOO_LARGE = DRIVE_TOO_LARGE;
const WORKSPACE_GONE = "This agent's workspace no longer exists.";
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The longest original name kept for the chip (characters, after decoding). */
const MAX_NAME_CHARS = 255;

/**
 * U3 §13.5: uploads into an agent's workspace (D4: a raw body, the name in a header, no multipart dependency), stored on the drive. Access
 * is the access to send that agent a message: a signed-in human, an agent that exists and hasn't ended. An unsent
 * upload is visible to its uploader only; a sent one is part of the session (any signed-in human may preview it).
 */
export const uploadsRoutes: FastifyPluginAsyncZod = async (app) => {
  // A pass-through parser: the route streams the body itself and counts its bytes, so Fastify's bodyLimit (which a
  // stream parser bypasses) is not what caps it. Scoped to this plugin.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) =>
    done(null, payload),
  );

  const user = (req: FastifyRequest) => {
    return signedInUser(req);
  };

  app.post("/api/agents/:ref/uploads", { schema: { params: refParams } }, async (req, reply) => {
    // Review M7: another type was already consumed by Fastify's own parsers; say so instead of "empty".
    if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream"))
      return err(
        reply,
        415,
        "unsupported_media_type",
        "Send the file as application/octet-stream.",
      );
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES)
      return err(reply, 413, "too_large", TOO_LARGE);
    const header = req.headers["x-upload-name"];
    let name: string;
    try {
      name = typeof header === "string" ? decodeURIComponent(header).normalize("NFC") : "";
    } catch {
      return err(reply, 400, "validation_error", "X-Upload-Name isn't valid percent-encoding.");
    }
    if (!name.trim()) return err(reply, 400, "validation_error", "X-Upload-Name is required.");
    // Review I2: C0/C1 controls (a NUL can't even be stored) are refused, not sanitized.
    if (CONTROL.test(name))
      return err(reply, 400, "validation_error", "The file name contains control characters.");
    if (name.length > MAX_NAME_CHARS)
      return err(reply, 400, "validation_error", "The file name is too long.");

    const agent = await app.store.agentByRef(req.params.ref, req.viewer);
    if (!agent) return err(reply, 404, "agent_not_found", NO_AGENT_AT_REF);
    if (agent.terminatedAt)
      return err(
        reply,
        409,
        "agent_terminated",
        `@${await app.store.handleOfAgent(agent.id)} was terminated.`,
      );
    if (agent.archivedAt)
      return err(
        reply,
        409,
        "agent_archived",
        `@${await app.store.handleOfAgent(agent.id)} is archived.`,
      );

    try {
      const r = await app.uploads.create(agent, user(req).id, name, bodyStream(req.raw));
      if ("status" in r) return err(reply, r.status, "empty_file", r.reason);
      return reply.code(201).send(r);
    } catch (e) {
      // The rest of the body may be unread: close the connection after answering.
      reply.header("connection", "close");
      if (e instanceof UploadTooLargeError) return err(reply, 413, "too_large", TOO_LARGE);
      if (e instanceof UploadLimitError) return err(reply, 429, "too_many_uploads", e.message);
      if (e instanceof UploadIdleError) return err(reply, 408, "upload_stalled", e.message);
      if (e instanceof UploadAgentEndedError) return err(reply, 409, e.code, e.message);
      if (e instanceof UploadExistsError) return err(reply, 409, "upload_exists", e.message);
      // The drive's own answers reach the person as its messages, never a 500.
      if (e instanceof DriveError && e.code === "too_large")
        return err(reply, 413, "too_large", TOO_LARGE);
      if (e instanceof DriveError && e.code === "name_refused")
        return err(reply, 422, "name_refused", DRIVE_NAME_REFUSED);
      if (isOutsideFolder(e)) return err(reply, 422, "outside_folder", DRIVE_OUTSIDE_FOLDER);
      if (e instanceof DriveError) {
        req.log.warn({ err: e, agent: agent.id }, "upload.drive_error");
        return err(reply, 502, "drive_error", "The drive couldn't save the file.");
      }
      throw e;
    }
  });

  app.get(
    "/api/agents/:ref/uploads/:id",
    { schema: { params: uploadParams } },
    async (req, reply) => {
      const agent = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!agent) return err(reply, 404, "agent_not_found", NO_AGENT_AT_REF);
      const row = await app.uploads.get(agent.id, req.params.id);
      if (!row || (row.messageId === null && row.uploaderId !== user(req).id))
        return err(reply, 404, "upload_not_found", "No such upload.");
      const file = await app.uploads.read(agent, row);
      if (file === "gone") return err(reply, 410, "workspace_gone", WORKSPACE_GONE);
      if (file === "changed")
        return err(reply, 409, "upload_changed", "The file changed on disk since it was uploaded.");
      const safe = row.storedPath
        .slice(row.storedPath.lastIndexOf("/") + 1)
        .replace(/^\d{8}-[0-9a-f-]{36}-/, "");
      return servedFileHeaders(reply, {
        mime: file.mime,
        type: row.kind === "image" ? "inline" : "attachment",
        asciiName: safe,
        originalName: row.originalName,
      }).send(file.data);
    },
  );

  app.delete(
    "/api/agents/:ref/uploads/:id",
    { schema: { params: uploadParams } },
    async (req, reply) => {
      const agent = await app.store.agentByRef(req.params.ref, req.viewer);
      if (!agent) return err(reply, 404, "agent_not_found", NO_AGENT_AT_REF);
      const me = user(req).id;
      const row = await app.uploads.get(agent.id, req.params.id);
      if (!row || (row.messageId === null && row.uploaderId !== me))
        return err(reply, 404, "upload_not_found", "No such upload.");
      const outcome = await app.uploads.removeUnsent(agent.id, row, me);
      if (outcome === "not_uploader")
        return err(
          reply,
          403,
          "not_uploader",
          "Only the person who uploaded a file can remove it.",
        );
      if (outcome === "already_sent")
        return err(reply, 409, "already_sent", "This file was sent with a message.");
      return reply.code(204).send();
    },
  );
};
