import { ApiError, type OpenFile } from "@brownie/shared";
import type { UseQueryResult } from "@tanstack/react-query";
import { type ReactNode, useId } from "react";
import { ErrorLine } from "@/components/error-line";
import { ConflictBlock } from "@/components/forms/conflict-block";
import { Button } from "@/components/ui/button";
import { filesUnavailable } from "@/features/files/files-unavailable";
import { NOT_TEXT_ANY_MORE, WORKSPACE_GONE } from "@/features/files/messages";
import { useFileRoot } from "@/features/files/root";

const codeOf = (e: unknown) => (e instanceof ApiError ? e.code : undefined);

/** The one note about the disk above the editor, derived in render from the open-file query (the disk), the
 *  draft's base hash and the save state. A conflict replaces every other note; nothing shows while a save is in
 *  flight. The query never touches the draft: Reload is the only way the disk's text reaches it. */
export function DiskNote({
  query,
  baseHash,
  dirty,
  busy,
  conflict,
  onReload,
  onOverwrite,
}: {
  query: UseQueryResult<OpenFile>;
  baseHash: string | null;
  dirty: boolean;
  /** A save or a reload is in flight. */
  busy: boolean;
  conflict: { currentHash: string | null; id: number } | undefined;
  onReload(): void;
  onOverwrite(): void;
}) {
  const detailId = useId();
  /** An archived project's files can be read again, and not written. */
  const canWrite = useFileRoot().readOnly === undefined;
  if (conflict) {
    // Overwrite replaces the disk's newer text with the draft: with nothing edited there is nothing to write.
    const overwrite = canWrite && (
      <Button
        type="button"
        variant="ghost"
        aria-describedby={detailId}
        aria-disabled={busy || !dirty || undefined}
        onClick={() => !busy && dirty && onOverwrite()}
      >
        Overwrite
      </Button>
    );
    return (
      <div className="mb-3 shrink-0">
        {conflict.currentHash === null ? (
          <ConflictBlock
            key={conflict.id}
            message="This file was deleted on disk."
            {...(canWrite ? { detail: "Recreate file writes your version as a new file." } : {})}
            detailId={detailId}
          >
            {canWrite && (
              <Button
                type="button"
                variant="ghost"
                aria-describedby={detailId}
                aria-disabled={busy || undefined}
                onClick={() => !busy && onOverwrite()}
              >
                Recreate file
              </Button>
            )}
          </ConflictBlock>
        ) : (
          <ConflictBlock
            key={conflict.id}
            message="This file changed on disk since you opened it."
            detail={`Reload discards your edits and shows the file as it is on disk.${canWrite ? " Overwrite replaces the file on disk with your version." : ""}`}
            detailId={detailId}
          >
            <Button
              type="button"
              variant="ghost"
              aria-describedby={detailId}
              aria-disabled={busy || undefined}
              onClick={() => !busy && onReload()}
            >
              Reload
            </Button>
            {overwrite}
          </ConflictBlock>
        )}
      </div>
    );
  }
  const { data, error } = query;
  // While no file can be shown, the notice above the strip says it.
  if (error && codeOf(error) !== "path_not_found" && !filesUnavailable(error)) {
    return (
      <ErrorLine
        text={
          codeOf(error) === "workspace_deleted"
            ? WORKSPACE_GONE
            : `Couldn't check the file on disk: ${error.message}`
        }
        onRetry={() => void query.refetch()}
      />
    );
  }
  let note: ReactNode = null;
  if (busy || filesUnavailable(error)) note = null;
  else if (error) note = "Deleted on disk. Your edits are kept.";
  else if (data && data.view.kind !== "text") note = NOT_TEXT_ANY_MORE;
  else if (data?.view.kind === "text" && data.view.hash !== baseHash)
    note = (
      <>
        {dirty ? "Changed on disk. Your edits are kept." : "Changed on disk ·"}{" "}
        <Button type="button" variant="ghost" size="xs" onClick={onReload}>
          Reload
        </Button>
      </>
    );
  return (
    <div role="status" className="text-[0.8125rem] text-muted-foreground">
      {note}
    </div>
  );
}
