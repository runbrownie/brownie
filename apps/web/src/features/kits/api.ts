import {
  ApiError,
  type CreateKitBody,
  kitDetailResponseSchema,
  kitsListResponseSchema,
  type PutKitFilesBody,
} from "@brownie/shared";
import { type QueryClient, queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { apiDownload, apiFetch } from "@/lib/api-fetch";

const path = (name: string) => `/api/kits/${encodeURIComponent(name)}`;

/** No WebSocket event invalidates the list: it refetches on focus and mount (like Profiles). */
export const kitsQueryOptions = queryOptions({
  queryKey: ["kits"],
  staleTime: 0,
  queryFn: () => apiFetch("/api/kits", { schema: kitsListResponseSchema }),
});

/** A kit's detail (files with hashes, issues, carriers). The editor works on a file's bytes; a stale cache would hand
 *  it an old baseHash, so it always refetches (staleTime 0, as profiles). */
export const kitQueryOptions = (name: string) =>
  queryOptions({
    queryKey: ["kits", name],
    queryFn: () => apiFetch(path(name), { schema: kitDetailResponseSchema }).then((r) => r.kit),
    staleTime: 0,
  });

/** 201 with the new kit's detail. A taken folder is a 409 `folder_exists` naming the `name` field. */
export const createKit = (body: CreateKitBody) =>
  apiFetch("/api/kits", { method: "POST", body, schema: kitDetailResponseSchema }).then(
    (r) => r.kit,
  );

/** The kit as an export zip (`<name>.brownie-kit.zip`): the only way to move it to another server. */
export const exportKit = (name: string) => apiDownload(`${path(name)}/export`);

/** 201 with the new kit. A taken name is a 409 `name_taken`, another kind of export a 422 `bad_export`, and what this
 *  server lacks a 400 `invalid_config` whose one message names every missing item. Nothing is written then. */
export const importKit = (file: Blob) =>
  apiFetch("/api/kits/import", { method: "POST", zip: file, schema: kitDetailResponseSchema }).then(
    (r) => r.kit,
  );

/** Import: the new kit is cached and the list refetches, so its row appears. */
export function useImportKit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: importKit,
    onSuccess: (kit) => {
      qc.setQueryData(kitQueryOptions(kit.name).queryKey, kit);
      void qc.invalidateQueries({ queryKey: kitsQueryOptions.queryKey, exact: true });
    },
  });
}

/** The changed files, all or none, each with the hash it was read at. A stale one is a 409 `config_stale`; an invalid
 *  kit a 400 `invalid_config` with `issues`. Resolves to the saved detail. */
export const putKitFiles = (name: string, files: PutKitFilesBody["files"]) =>
  apiFetch(`${path(name)}/files`, {
    method: "PUT",
    body: { files },
    schema: kitDetailResponseSchema,
  }).then((r) => r.kit);

/** 204. A carried kit is a 409 `kit_in_use` (`agents: [{handle, archived}]`, `profiles`, `chiefsOfStaff` labels);
 *  `default` a 400. */
export const deleteKit = (name: string) =>
  apiFetch(path(name), { method: "DELETE", schema: z.undefined() });

const carriersSchema = z.object({
  agents: z.array(z.object({ handle: z.string(), archived: z.boolean() })),
  profiles: z.array(z.string()),
  /** Carriers the viewer can't see (another human's Chief of Staff), by their owners' labels (vis §8). */
  chiefsOfStaff: z.array(z.string()).optional(),
});
export type KitCarriers = z.infer<typeof carriersSchema>;

/** The carriers of a 409 `kit_in_use`; null for any other failure. */
export function inUseCarriers(e: unknown): KitCarriers | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.code !== "kit_in_use") return null;
  const r = carriersSchema.safeParse(e.body);
  return r.success ? r.data : null;
}

/** The list refetches; the deleted kit's own cache stays until the page has left it (`forgetKit`). */
export function useDeleteKit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: deleteKit,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: kitsQueryOptions.queryKey, exact: true });
    },
  });
}

/** A deleted kit's detail cache. Call after navigating away: removed under a mounted page, it would refetch into a 404. */
export function forgetKit(qc: QueryClient, name: string) {
  qc.removeQueries({ queryKey: kitQueryOptions(name).queryKey, exact: true });
}

/** The kit page hands the list a one-shot "Deleted x." line through the history entry's state (as profiles do). */
export const deletedKitState = (name: string) => ({ deletedKit: name }) as never;
export const deletedKitFrom = (state: unknown): string | undefined => {
  const v = (state as { deletedKit?: unknown } | undefined)?.deletedKit;
  return typeof v === "string" ? v : undefined;
};
export const clearedKitState = () => ({}) as never;
