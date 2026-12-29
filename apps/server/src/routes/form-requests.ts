import {
  answerBodySchema,
  approveBodySchema,
  declineBodySchema,
  formPickerFeedSchema,
  formRequestResponseSchema,
} from "@brownie/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInActor, signedInUser } from "../auth/scope.ts";
import { notOpen } from "../forms/form-service.ts";
import { pickerFeed } from "../forms/picker-feed.ts";

const idParams = z.object({ id: z.string().min(1) });

/**
 * Chief of Staff spec §9.4: a form request, its secret picker feed, its answer and its decline, for its addressee only;
 * anyone else gets the 404 a missing id gets. Human session only: an agent token gets 401 like no auth.
 */
export const formRequestsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/form-requests/:id",
    { schema: { params: idParams, response: { 200: formRequestResponseSchema } } },
    async (req) => ({ request: await app.forms.forAddressee(signedInUser(req).id, req.params.id) }),
  );

  // A request that's no longer open has no picker: 409 not_open with its true state, as the answer route gives.
  app.get(
    "/api/form-requests/:id/secrets",
    { schema: { params: idParams, response: { 200: formPickerFeedSchema } } },
    async (req) => {
      const request = await app.forms.forAddressee(signedInUser(req).id, req.params.id);
      if (request.state !== "open") throw notOpen(request.state, request.resolvedAt ?? "");
      return pickerFeed(
        request.fields,
        request.agentRef,
        await app.secrets.list(req.viewer),
        async (ref) => {
          const parsed = await app.configStore.parsed(ref).catch(() => null);
          return parsed && "yaml" in parsed ? (parsed.yaml ?? null) : null;
        },
      );
    },
  );

  // Spec §9.6: all or nothing. A request that's no longer open (or past its 24 hours) is 409 not_open. The body's values
  // are redacted from the log (app.ts) and never echoed: the response is the request as the addressee reads it.
  app.post(
    "/api/form-requests/:id/answer",
    {
      schema: {
        params: idParams,
        body: answerBodySchema,
        response: { 200: formRequestResponseSchema },
      },
    },
    async (req) => ({
      request: await app.forms.answer(
        { id: signedInUser(req).id, actor: signedInActor(req) },
        req.params.id,
        req.body,
      ),
    }),
  );

  // Spec §5.3: approving an access request needs no body. A blocker is 409 cannot_approve and the request stays open.
  // Projects spec §7: approving a request to delete a project takes the project's typed name, and starts the delete.
  app.post(
    "/api/form-requests/:id/approve",
    {
      schema: {
        params: idParams,
        body: approveBodySchema,
        response: { 200: formRequestResponseSchema },
      },
    },
    async (req) => {
      const user = { id: signedInUser(req).id, actor: signedInActor(req) };
      const { id } = req.params;
      const { kind } = await app.forms.forAddressee(user.id, id);
      return {
        request:
          kind === "delete_project"
            ? await app.forms.approveDeletion(user, id, req.body?.name ?? "")
            : await app.forms.approve(user, id),
      };
    },
  );

  // Spec §9.4, §9.7: an optional note (over 500 characters is a 400). A request that's no longer open (or past its 24
  // hours) is 409 not_open with its true state, as the answer route gives.
  app.post(
    "/api/form-requests/:id/decline",
    {
      schema: {
        params: idParams,
        body: declineBodySchema,
        response: { 200: formRequestResponseSchema },
      },
    },
    async (req) => ({
      request: await app.forms.decline(
        { id: signedInUser(req).id, actor: signedInActor(req) },
        req.params.id,
        req.body,
      ),
    }),
  );
};
