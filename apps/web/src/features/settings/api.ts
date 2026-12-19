import {
  type CredentialKind,
  createInviteResponseSchema,
  credentialResponseSchema,
  credentialsListSchema,
  type HarnessId,
  harnessListSchema,
  harnessModelsSchema,
  inviteItemSchema,
  type PatchTeamSettings,
  secretSummarySchema,
  secretsListSchema,
  teamSettingsSchema,
  usersAdminListSchema,
} from "@brownie/shared";
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";

const none = z.undefined();
const enc = encodeURIComponent;

export const credentialsQueryOptions = queryOptions({
  queryKey: ["credentials"],
  // No WebSocket event invalidates it: refetch on focus and mount.
  staleTime: 0,
  queryFn: () =>
    apiFetch("/api/credentials", { schema: credentialsListSchema }).then((r) => r.credentials),
});
export const harnessesQueryOptions = queryOptions({
  queryKey: ["harnesses"],
  // The server probes once at boot: nothing changes while the page is open.
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: () => apiFetch("/api/harnesses", { schema: harnessListSchema }).then((r) => r.harnesses),
});
/** A harness's models (spec §13.6), keyed by harness and credential (Codex lists per credential): a slow or failed one reads as no list. */
export const harnessModelsQueryOptions = (id: HarnessId, credential?: string) =>
  queryOptions({
    queryKey: credential ? ["harnesses", id, "models", credential] : ["harnesses", id, "models"],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () =>
      apiFetch(
        `/api/harnesses/${enc(id)}/models${credential ? `?credential=${enc(credential)}` : ""}`,
        { schema: harnessModelsSchema },
      ).then((r) => r.models),
  });
export const createCredential = (body: {
  name: string;
  harness: HarnessId;
  kind: CredentialKind;
  value: string;
}) =>
  apiFetch("/api/credentials", { method: "POST", body, schema: credentialResponseSchema }).then(
    (r) => r.credential,
  );
export const replaceCredential = (name: string, value: string) =>
  apiFetch(`/api/credentials/${enc(name)}/value`, {
    method: "PUT",
    body: { value },
    schema: credentialResponseSchema,
  }).then((r) => r.credential);
export const verifyCredential = (name: string) =>
  apiFetch(`/api/credentials/${enc(name)}/verify`, {
    method: "POST",
    body: {},
    schema: credentialResponseSchema,
  }).then((r) => r.credential);
export const deleteCredential = (name: string) =>
  apiFetch(`/api/credentials/${enc(name)}`, { method: "DELETE", schema: none });

export const secretsQueryOptions = queryOptions({
  queryKey: ["secrets"],
  // No WebSocket event invalidates it: refetch on focus and mount.
  staleTime: 0,
  queryFn: () => apiFetch("/api/secrets", { schema: secretsListSchema }).then((r) => r.secrets),
});
const secretResponse = z.object({ secret: secretSummarySchema });
export const createSecret = (body: { key: string; displayName: string; value: string }) =>
  apiFetch("/api/secrets", { method: "POST", body, schema: secretResponse }).then((r) => r.secret);
export const patchSecret = (key: string, displayName: string) =>
  apiFetch(`/api/secrets/${enc(key)}`, {
    method: "PATCH",
    body: { displayName },
    schema: secretResponse,
  }).then((r) => r.secret);
export const replaceSecretValue = (key: string, value: string) =>
  apiFetch(`/api/secrets/${enc(key)}/value`, {
    method: "PUT",
    body: { value },
    schema: secretResponse,
  }).then((r) => r.secret);
export const deleteSecret = (key: string) =>
  apiFetch(`/api/secrets/${enc(key)}`, { method: "DELETE", schema: none });

/** The mutations refetch the list; a value is never written to the query cache (the responses carry none). A mutation
 *  that carries a value (`variables`) is dropped from the MutationCache the moment it settles (`gcTime: 0`), or the
 *  plaintext would sit there for the default five minutes. */
function useRefreshSecrets() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: secretsQueryOptions.queryKey, exact: true });
}
export function useCreateSecret() {
  const refresh = useRefreshSecrets();
  return useMutation({ mutationFn: createSecret, gcTime: 0, onSuccess: () => void refresh() });
}
export function usePatchSecret() {
  const refresh = useRefreshSecrets();
  return useMutation({
    mutationFn: (v: { key: string; displayName: string }) => patchSecret(v.key, v.displayName),
    onSuccess: () => void refresh(),
  });
}
export function useReplaceSecretValue() {
  const refresh = useRefreshSecrets();
  return useMutation({
    mutationFn: (v: { key: string; value: string }) => replaceSecretValue(v.key, v.value),
    gcTime: 0,
    onSuccess: () => void refresh(),
  });
}
export function useDeleteSecret() {
  const refresh = useRefreshSecrets();
  return useMutation({ mutationFn: deleteSecret, onSuccess: () => void refresh() });
}

export const teamSettingsQueryOptions = queryOptions({
  queryKey: ["team-settings"],
  queryFn: () => apiFetch("/api/settings/team", { schema: teamSettingsSchema }),
});
export const patchTeamSettings = (body: PatchTeamSettings) =>
  apiFetch("/api/settings/team", { method: "PATCH", body, schema: teamSettingsSchema });

/** A Blob as base64 (the icon upload's body carries both PNGs as text). */
function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
export const putTeamIcon = async (icon: Blob, maskable: Blob) =>
  apiFetch("/api/team/icon", {
    method: "PUT",
    body: { icon: await toBase64(icon), maskable: await toBase64(maskable) },
    schema: z.object({ iconHash: z.string() }),
  });
export const deleteTeamIcon = () => apiFetch("/api/team/icon", { method: "DELETE", schema: none });

export const usersQueryOptions = queryOptions({
  queryKey: ["users"],
  queryFn: () => apiFetch("/api/users", { schema: usersAdminListSchema }).then((r) => r.users),
});
export const disableUser = (id: string) =>
  apiFetch(`/api/users/${enc(id)}/disable`, {
    method: "POST",
    body: {},
    schema: z.object({ revokedInvites: z.number().int() }),
  });
export const enableUser = (id: string) =>
  apiFetch(`/api/users/${enc(id)}/enable`, { method: "POST", body: {}, schema: none });

export const invitesQueryOptions = queryOptions({
  queryKey: ["invites"],
  queryFn: () =>
    apiFetch("/api/invites", { schema: z.object({ invites: z.array(inviteItemSchema) }) }).then(
      (r) => r.invites,
    ),
});
export const createInvite = () =>
  apiFetch("/api/invites", { method: "POST", body: {}, schema: createInviteResponseSchema });
export const revokeInvite = (id: string) =>
  apiFetch(`/api/invites/${enc(id)}/revoke`, { method: "POST", body: {}, schema: none });
export const restoreInvite = (id: string) =>
  apiFetch(`/api/invites/${enc(id)}/restore`, { method: "POST", body: {}, schema: none });
