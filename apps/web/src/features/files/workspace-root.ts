import {
  folderListingSchema,
  MAX_TEXT_BYTES,
  openFileSchema,
  savedFileSchema,
} from "@brownie/shared";
import { apiPath } from "@/features/files/paths";
import type { EditableRoot } from "@/features/files/root";
import { apiFetch } from "@/lib/api-fetch";

const roots = new Map<string, EditableRoot>();

/** An agent's workspace as a root. One object per ref, so the context value is stable across renders. */
export function workspaceRoot(agentRef: string): EditableRoot {
  const cached = roots.get(agentRef);
  if (cached) return cached;
  const base = `/api/agents/${encodeURIComponent(agentRef)}/files`;
  const root: EditableRoot = {
    key: ["files", agentRef],
    label: "Files",
    list: (path) => apiFetch(`${base}/list?path=${apiPath(path)}`, { schema: folderListingSchema }),
    open: (path) => apiFetch(`${base}/file?path=${apiPath(path)}`, { schema: openFileSchema }),
    rawPath: (path, download = false) =>
      `${base}/raw?path=${apiPath(path)}${download ? "&download=1" : ""}`,
    href: (path) => ({ to: "/agents/$ref/files/$", params: { ref: agentRef, _splat: path } }),
    configure: { to: "/agents/$ref/config", params: { ref: agentRef } },
    pinned: false,
    textCap: MAX_TEXT_BYTES,
    save: (path, content, baseHash) =>
      apiFetch(`${base}/file?path=${apiPath(path)}&baseHash=${baseHash ?? "none"}`, {
        method: "PUT",
        text: content,
        schema: savedFileSchema,
      }),
  };
  roots.set(agentRef, root);
  return root;
}
