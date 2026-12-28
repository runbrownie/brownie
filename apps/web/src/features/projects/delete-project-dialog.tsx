import type { FileCount, Project } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { TypedConfirm } from "@/components/typed-confirm";
import { visibleControls } from "@/components/untrusted-text";
import { fileCountOptions, projectOptions } from "@/features/projects/api";
import {
  closeDeleteProject,
  startDelete,
  useDeletes,
  wasDeleted,
  wasRestored,
} from "@/features/projects/deletes";
import { isProjectGone } from "@/features/projects/project-not-found";
import { focusInRow, rowControl } from "@/features/projects/project-row";

/** An archived project's files, for the dialog and the request card. Undefined while it isn't known. */
export function useFileCount(id: string, enabled: boolean): FileCount | undefined {
  return useQuery({ ...fileCountOptions(id), enabled }).data;
}

/** "214 files". Undefined for none, or while it isn't known. */
export function countedFiles(count: FileCount | null | undefined): string | undefined {
  if (!count) return undefined;
  if (count.more) return "more than 1,000 files";
  if (count.files === 0) return undefined;
  return count.files === 1 ? "1 file" : `${count.files.toLocaleString("en-US")} files`;
}

/** "214 files and all their earlier versions". Without a number when `countedFiles` has none. */
export function filesAndVersions(count: FileCount | undefined): string {
  const files = countedFiles(count) ?? "files";
  return `${files} and all ${files === "1 file" ? "its" : "their"} earlier versions`;
}

/** The delete dialog, wherever it was opened from. In the app shell, as it outlives its row and its page. */
export function DeleteProjectHost() {
  const { dialog, started } = useDeletes();
  if (!dialog) return null;
  const { n, project, open } = dialog;
  return (
    <DeleteProjectDialog
      key={n}
      opened={project}
      open={open}
      sent={started.has(project.id)}
      onClose={() => closeDeleteProject(n)}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus(dialog.gone ? null : dialog.from, project.id);
      }}
    />
  );
}

function DeleteProjectDialog({
  opened,
  open,
  sent,
  onClose,
  onCloseAutoFocus,
}: {
  /** The project as it was when the dialog opened. */
  opened: Project;
  open: boolean;
  /** This tab has sent its delete, which hasn't ended. */
  sent: boolean;
  onClose(): void;
  onCloseAutoFocus(e: Event): void;
}) {
  const qc = useQueryClient();
  const [openedAt] = useState(Date.now);
  const live = useQuery({ ...projectOptions(opened.id), enabled: open });
  // What is kept from an earlier visit is older than what the dialog was opened with.
  const project = live.data && live.dataUpdatedAt >= openedAt ? live.data : opened;
  const count = useFileCount(opened.id, open && !sent);
  const name = visibleControls(project.name);
  // What somebody else has done to it. This tab's own delete shows as the pending action.
  const others = open && !sent;
  const over = !others
    ? undefined
    : isProjectGone(live.error)
      ? wasDeleted(name)
      : project.archived
        ? undefined
        : wasRestored(name);
  const running = others && project.deletion?.state === "running";
  return (
    <TypedConfirm
      open={open}
      onOpenChange={(next) => !next && onClose()}
      name={project.name}
      title={
        <>
          Delete “<bdi>{name}</bdi>” for good?
        </>
      }
      body={
        <>
          This deletes the folder <code>shared/{project.folder}</code>
          {count?.more ? " with" : ", its"} {filesAndVersions(count)}. It can't be undone.
        </>
      }
      confirmLabel="Delete project"
      pendingLabel="Deleting…"
      blocked={running ? `${name} is already being deleted.` : undefined}
      over={over}
      onConfirm={(typed) => startDelete(qc, project, typed)}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}

/** To what opened the dialog. That may have gone while the delete runs: then to the project's row, else to the page. */
function returnFocus(from: Element | null, id: string) {
  if (from instanceof HTMLElement && from.isConnected) return from.focus();
  const control = from && rowControl(id);
  if (control) focusInRow(control);
  else document.getElementById("content")?.focus();
}
