import {
  agyAttemptResponseSchema,
  agySignInCodeBodySchema,
  agySignInStatusSchema,
  MSG,
  startAgySignInBodySchema,
} from "@brownie/shared";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { signedInUser } from "../auth/scope.ts";
import { assertSignInAgainAllowed } from "../credentials/google-owner.ts";
import { ApiError } from "../errors.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";

// Spec §8, §16 S2: Antigravity's Google sign-in. Mounted under /api/agy-sign-in, never /api/credentials, so no static
// path can shadow a credential's name (D19, as the Claude and Codex sign-ins are). Humans only: the auth scope takes a
// session, so an agent token is refused before anything runs. Attempts are per user and keyed by the session's user,
// so nobody reaches another's attempt. No body is logged (the code, or a callback URL holding it, is in it), and the
// view never holds the code, the token or anything read from agy's token file.

export const agySignInRoutes: FastifyPluginAsyncZod<{ harnesses: HarnessRegistry }> = async (
  app,
  { harnesses },
) => {
  const userOf = (req: FastifyRequest) => signedInUser(req).id;

  app.get(
    "/api/agy-sign-in",
    { schema: { response: { 200: agySignInStatusSchema } } },
    async (req) => ({
      available: harnesses.installed("antigravity"),
      attempt: app.agySignIn.view(userOf(req)),
    }),
  );

  app.post(
    "/api/agy-sign-in",
    { schema: { body: startAgySignInBodySchema, response: { 200: agyAttemptResponseSchema } } },
    async (req) => {
      const userId = userOf(req);
      if (!harnesses.installed("antigravity"))
        throw new ApiError(503, "sign_in_unavailable", MSG.agySignInUnavailable);
      const { replace } = req.body;
      if (replace !== undefined) {
        const row = await app.credentials.byName(replace);
        if (!row) throw new ApiError(404, "credential_not_found", MSG.credentialDeleted);
        if (row.kind !== "google") throw new ApiError(409, "sign_in_state", MSG.signInState);
        // Spec §16 M3: only the person who added it signs it in again.
        assertSignInAgainAllowed(row, userId);
      }
      return {
        attempt: await app.agySignIn.start(userId, replace !== undefined ? { replace } : {}),
      };
    },
  );

  app.post(
    "/api/agy-sign-in/code",
    { schema: { body: agySignInCodeBodySchema, response: { 200: agyAttemptResponseSchema } } },
    async (req) => ({ attempt: await app.agySignIn.submit(userOf(req), req.body.code) }),
  );

  app.delete("/api/agy-sign-in", async (req, reply) => {
    app.agySignIn.cancel(userOf(req));
    return reply.code(204).send();
  });
};
