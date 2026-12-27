import {
  deletedFileSchema,
  folderListingSchema,
  MAX_TEXT_BYTES,
  openFileSchema,
  savedFileSchema,
} from "@brownie/shared";
import { z } from "zod";
import { segmentsOf } from "@/features/files/paths";
import type { EditableRoot, RootChanges } from "@/features/files/root";
import { uploadToTeam as upload } from "@/features/files/team-upload";
import { apiFetch } from "@/lib/api-fetch";

const BASE = "/api/team-files";
const at = (path: string) => [BASE, ...segmentsOf(path).map(encodeURIComponent)].join("/");

const changes: RootChanges = {
  upload,
  mkdir: async (path) => {
    await apiFetch(`${BASE}/folders`, {
      method: "POST",
      body: { path },
      schema: z.unknown(),
    });
  },
  remove: (path) => apiFetch(at(path), { method: "DELETE", schema: deletedFileSchema }),
  undo: async (path, when) => {
    await apiFetch(`${BASE}/undo`, {
      method: "POST",
      body: { path, at: when },
      schema: z.unknown(),
    });
  },
};

/** Team files: Everyone's folder on the drive, which every live agent reads and writes. A root of its own, editable,
 *  with the changes a person makes there (upload, new folder, delete with undo). */
export const teamRoot: EditableRoot = {
  key: ["team-files"],
  label: "Team files",
  list: (path) => apiFetch(`${at(path)}?as=list`, { schema: folderListingSchema }),
  open: (path) => apiFetch(`${at(path)}?as=file`, { schema: openFileSchema }),
  rawPath: (path, download = false) => `${at(path)}?as=raw${download ? "&download=1" : ""}`,
  href: (path) => ({ to: "/files/$", params: { _splat: path } }),
  pinned: false,
  textCap: MAX_TEXT_BYTES,
  save: (path, content, baseHash) =>
    apiFetch(`${at(path)}?ifMatch=${baseHash ?? "none"}`, {
      method: "PUT",
      text: content,
      schema: savedFileSchema,
    }),
  changes,
};
