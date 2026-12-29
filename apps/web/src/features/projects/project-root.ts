import {
  deletedFileSchema,
  folderListingSchema,
  MAX_TEXT_BYTES,
  openFileSchema,
  savedFileSchema,
} from "@brownie/shared";
import { z } from "zod";
import { visibleControls } from "@/components/untrusted-text";
import { projectHistory } from "@/features/files/history-api";
import { segmentsOf } from "@/features/files/paths";
import type { EditableRoot } from "@/features/files/root";
import { uploadFile } from "@/features/files/upload";
import { projectFilesKey, projectOptions } from "@/features/projects/api";
import { apiFetch } from "@/lib/api-fetch";

const roots = new Map<string, EditableRoot>();

/** A project's folder, or Everyone's, as a root, with the changes a person makes there (upload, new folder, delete with
 *  undo). One object per id, label and state, so the context value is stable across renders. */
export function projectRoot({
  id,
  label,
  archived = false,
}: {
  id: string;
  label: string;
  archived?: boolean;
}): EditableRoot {
  const cacheKey = JSON.stringify([id, label, archived]);
  const cached = roots.get(cacheKey);
  if (cached) return cached;
  const api = `/api/projects/${encodeURIComponent(id)}`;
  const files = `${api}/files`;
  const at = (path: string) => [files, ...segmentsOf(path).map(encodeURIComponent)].join("/");
  const root: EditableRoot = {
    key: projectFilesKey(id),
    label: visibleControls(label),
    list: (path) => apiFetch(`${at(path)}?as=list`, { schema: folderListingSchema }),
    open: (path) => apiFetch(`${at(path)}?as=file`, { schema: openFileSchema }),
    rawPath: (path, download = false) => `${at(path)}?as=raw${download ? "&download=1" : ""}`,
    href: (path) => ({ to: "/projects/$id/$", params: { id, _splat: path } }),
    alsoRefresh: [projectOptions(id).queryKey],
    rereadProject: async (qc) => {
      const { queryKey } = projectOptions(id);
      await qc.invalidateQueries({ queryKey });
      const now = qc.getQueryState(queryKey);
      return now?.status === "success" && now.data?.deletion === null;
    },
    pinned: false,
    ...(archived ? { readOnly: "archived" as const } : {}),
    textCap: MAX_TEXT_BYTES,
    history: projectHistory(api, archived),
    save: (path, content, baseHash) =>
      apiFetch(`${at(path)}?ifMatch=${baseHash ?? "none"}`, {
        method: "PUT",
        text: content,
        schema: savedFileSchema,
      }),
    changes: {
      upload: (path, file, o) => uploadFile(files, path, file, o),
      mkdir: async (path) => {
        await apiFetch(`${api}/folders`, { method: "POST", body: { path }, schema: z.unknown() });
      },
      remove: (path) => apiFetch(at(path), { method: "DELETE", schema: deletedFileSchema }),
      undo: async (path, when) => {
        await apiFetch(`${api}/undo`, {
          method: "POST",
          body: { path, at: when },
          schema: z.unknown(),
        });
      },
    },
  };
  roots.set(cacheKey, root);
  return root;
}
