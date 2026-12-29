import {
  deletedFilesSchema,
  fileVersionsSchema,
  openFileSchema,
  restoredSchema,
  restoredVersionSchema,
} from "@brownie/shared";
import {
  infiniteQueryOptions,
  type Query,
  type QueryClient,
  type QueryKey,
  queryOptions,
} from "@tanstack/react-query";
import { openFileQuery } from "@/features/files/api";
import { segmentsOf } from "@/features/files/paths";
import type { FileHistory, FileRoot } from "@/features/files/root";
import { apiFetch } from "@/lib/api-fetch";

export const RESTORE_FIRST = "Restore the project to change its files.";

/** Earlier versions and deleted files of a project's folder, or Everyone's. `api`: the folder's `/api/projects/<id>`. */
export function projectHistory(api: string, archived: boolean): FileHistory {
  const versionsOf = (path: string) =>
    [`${api}/versions`, ...segmentsOf(path).map(encodeURIComponent)].join("/");
  return {
    versions: async (path) =>
      (await apiFetch(versionsOf(path), { schema: fileVersionsSchema })).versions,
    openVersion: (path, id) =>
      apiFetch(`${versionsOf(path)}?version=${id}&as=file`, { schema: openFileSchema }),
    rawVersionPath: (path, id, download = false) =>
      `${versionsOf(path)}?version=${id}&as=raw${download ? "&download=1" : ""}`,
    restoreVersion: (path, version) =>
      apiFetch(`${api}/versions/restore`, {
        method: "POST",
        body: { path, version },
        schema: restoredVersionSchema,
      }),
    deleted: (next) =>
      apiFetch(`${api}/deleted${next === undefined ? "" : `?before=${next}`}`, {
        schema: deletedFilesSchema,
      }),
    restoreDeleted: ({ kind, path, id }) =>
      apiFetch(`${api}/deleted/restore`, {
        method: "POST",
        body: { kind, path, id },
        schema: restoredSchema,
      }),
    ...(archived ? { held: RESTORE_FIRST } : {}),
  };
}

export const versionsQuery = (root: FileRoot, history: FileHistory, path: string) =>
  queryOptions({
    queryKey: [...root.key, "versions", path],
    queryFn: () => history.versions(path),
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });

export const versionQuery = (root: FileRoot, history: FileHistory, path: string, id: number) =>
  queryOptions({
    queryKey: [...root.key, "version", path, id],
    queryFn: () => history.openVersion(path, id),
    refetchOnWindowFocus: false,
  });

/** The deleted files, one batch of the log at a time, newest first. */
export const deletedQuery = (root: FileRoot, history: FileHistory) =>
  infiniteQueryOptions({
    queryKey: [...root.key, "deleted"],
    queryFn: ({ pageParam }) => history.deleted(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });

/** Counts the restores of a file made here: an editor without unsaved changes then takes the file's new text. */
export const restoresQuery = (root: FileRoot, path: string) =>
  queryOptions({
    queryKey: [...root.key, "restores", path],
    queryFn: () => 0,
    initialData: 0,
    enabled: false,
  });

const looksFurtherBack = (q: Query) =>
  q.state.fetchStatus === "fetching" && q.state.fetchMeta?.fetchMore !== undefined;

/** Reads again what is under `queryKey` and `wanted` takes. A look further back that is running isn't cut short: what
 *  it lists is read again once it has ended, also if it failed. `read` resolves when the rest is read, `looked` once that
 *  list is too. */
export function readAgain(
  qc: QueryClient,
  queryKey: QueryKey,
  wanted: (q: Query) => boolean = () => true,
) {
  const looks = qc
    .getQueryCache()
    .findAll({ queryKey, predicate: wanted })
    .filter(looksFurtherBack);
  const read = qc.invalidateQueries({
    queryKey,
    predicate: (q) => wanted(q) && !looks.includes(q),
  });
  const after = looks.map((q) => {
    const one = { queryKey: q.queryKey, exact: true };
    const again = () => qc.invalidateQueries(one);
    return qc.refetchQueries(one, { cancelRefetch: false, throwOnError: true }).then(again, again);
  });
  return { read, looked: Promise.all([read, ...after]) };
}

/** After a restore: the root is read again, and nothing read before it shows the file. */
export async function afterRestore(qc: QueryClient, root: FileRoot, path: string) {
  qc.removeQueries({ queryKey: openFileQuery(root, path).queryKey, type: "inactive" });
  await readAgain(qc, root.key).read;
  qc.setQueryData(restoresQuery(root, path).queryKey, (n) => (n ?? 0) + 1);
}
