import { agentResponseSchema, type CreateAgentBody, createdAgentSchema } from "@brownie/shared";
import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";

// The list query lives with the session API (it feeds the shell and the session screens):
export { agentsListQueryOptions } from "@/features/session/api";

const path = (ref: string) => `/api/agents/${encodeURIComponent(ref)}`;
const post = (ref: string, action: string, body: object = {}) =>
  apiFetch(`${path(ref)}/${action}`, {
    method: "POST",
    body,
    schema: agentResponseSchema,
  }).then((r) => r.agent);

export const createAgent = (body: CreateAgentBody) =>
  apiFetch("/api/agents", { method: "POST", body, schema: createdAgentSchema });

export const archiveAgent = (ref: string, body?: { confirm: true }) => post(ref, "archive", body);
export const unarchiveAgent = (ref: string) => post(ref, "unarchive");

/** A human deletes an archived session (204, no body). */
export const deleteSession = (ref: string) =>
  apiFetch(path(ref), { method: "DELETE", schema: z.undefined() });
