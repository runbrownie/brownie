import {
  type AgentConfigResponse,
  type AgentDetail,
  agentConfigResponseSchema,
  type ConfigureAgentBody,
  type ConfigureAgentResponse,
  configureAgentResponseSchema,
  dockerUsageSchema,
  type PutProfileConfigBody,
  profileConfigResponseSchema,
  putProfileConfigResponseSchema,
} from "@brownie/shared";
import { mutationOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import { inboxQueryKey } from "@/features/inbox/api";
import { projectsKey, projectsOptions } from "@/features/projects/api";
import { agentDetailQueryOptions } from "@/features/session/api";
import { apiFetch } from "@/lib/api-fetch";

const agentPath = (ref: string) => `/api/agents/${encodeURIComponent(ref)}/config`;
const profilePath = (name: string) => `/api/profiles/${encodeURIComponent(name)}/config`;

// staleTime 0: a save sends the loaded version back, and a stale cache would answer with a 409.
export const agentConfigQueryOptions = (ref: string) =>
  queryOptions({
    queryKey: ["agent-config", ref],
    queryFn: () => apiFetch(agentPath(ref), { schema: agentConfigResponseSchema }),
    staleTime: 0,
  });

/** `GET /api/agents/:ref/docker-usage` (spec §6.6): the agent's Docker data folder, measured by the server. */
export const dockerUsageQueryOptions = (ref: string) =>
  queryOptions({
    queryKey: ["agent-docker-usage", ref],
    queryFn: () =>
      apiFetch(`/api/agents/${encodeURIComponent(ref)}/docker-usage`, {
        schema: dockerUsageSchema,
      }),
    staleTime: 0,
    // A failed measure shows its dash on the first failure, not after retries.
    retry: false,
  });

export const profileConfigQueryOptions = (name: string) =>
  queryOptions({
    queryKey: ["profile-config", name],
    queryFn: () => apiFetch(profilePath(name), { schema: profileConfigResponseSchema }),
    staleTime: 0,
  });

/**
 * `PUT /api/agents/:ref/configure` (spec §13.3a): Configure's one save of identity, files and projects. A saved identity
 * that the answer leaves out is read here, because the next edit is sent at its version.
 */
export async function configureAgent(
  ref: string,
  body: ConfigureAgentBody,
): Promise<ConfigureAgentResponse> {
  const r = await apiFetch(`/api/agents/${encodeURIComponent(ref)}/configure`, {
    method: "PUT",
    body,
    schema: configureAgentResponseSchema,
  });
  if (!r.saved.identity || r.identity) return r;
  const read = await apiFetch(agentPath(ref), { schema: agentConfigResponseSchema }).catch(
    () => undefined,
  );
  return read ? { ...r, identity: read.identity } : r;
}

export const putProfileConfig = (name: string, body: PutProfileConfigBody) =>
  apiFetch(profilePath(name), { method: "PUT", body, schema: putProfileConfigResponseSchema });

/** The page's Save (spec §8.3, §13.3a): the changed identity fields with their version, and only the changed files,
 *  each with the hash it was read at. The draft writes the response into the cache itself, in the same tick as it
 *  settles (`cacheConfigured`), so no render sees the saved values beside the unsaved draft. */
export const configureAgentMutation = (ref: string) =>
  mutationOptions({
    mutationKey: ["agent-config", ref, "save"],
    mutationFn: (body: ConfigureAgentBody) => configureAgent(ref, body),
  });

/**
 * After a save: what saved replaces the cached GET at once (the files as written; the identity and its new version as
 * the server read them back), so an edit right after a save is sent at the new version without waiting for a refetch.
 * `issues`, `effective` and `status` come only from the GET, so the query is invalidated and refetches them. The
 * agent's detail takes the saved agent, and the lists that show its name and colour refetch. The changed projects
 * replace those in the list, which is always read again.
 */
export function cacheConfigured(qc: QueryClient, ref: string, r: ConfigureAgentResponse) {
  const { queryKey } = agentConfigQueryOptions(ref);
  const a = r.agent;
  qc.setQueryData<AgentConfigResponse>(queryKey, (prev) =>
    prev ? { ...prev, files: r.files ?? prev.files, identity: r.identity ?? prev.identity } : prev,
  );
  void qc.invalidateQueries({ queryKey, exact: true });
  qc.setQueryData<AgentDetail>(agentDetailQueryOptions(ref).queryKey, (d) =>
    d ? { ...d, agent: a } : d,
  );
  void qc.invalidateQueries({ queryKey: agentDetailQueryOptions(ref).queryKey, exact: true });
  if (r.projects?.length) {
    const changed = new Map(r.projects.map((p) => [p.id, p]));
    qc.setQueryData(
      projectsOptions.queryKey,
      (list) => list && { ...list, projects: list.projects.map((p) => changed.get(p.id) ?? p) },
    );
  }
  rereadProjects(qc);
  if (r.saved.identity) {
    void qc.invalidateQueries({ queryKey: ["agents"] });
    // The Inbox chat rows carry the agent's name and colour.
    void qc.invalidateQueries({ queryKey: inboxQueryKey });
  }
}

/** Reads the projects again after a save. A read of the list that began before it is dropped, also with no page on it. */
export function rereadProjects(qc: QueryClient) {
  const { queryKey } = projectsOptions;
  void qc.invalidateQueries({ queryKey, exact: true, refetchType: "all" });
  void qc.invalidateQueries({
    queryKey: projectsKey,
    predicate: (q) => q.queryKey.length > queryKey.length,
  });
}
