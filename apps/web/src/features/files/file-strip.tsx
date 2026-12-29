import { ArrowLeft, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { DeleteButton } from "@/features/files/delete-entry";
import { DownloadButton } from "@/features/files/download-button";
import { formatModified, formatSize } from "@/features/files/format";
import { HistoryButton } from "@/features/files/history-button";
import { useFileRoot } from "@/features/files/root";

/** The open file's name, facts and (for files with a preview) its Download. */
export function FileStrip({
  name,
  size,
  modifiedAt,
  download,
  dims,
  runsCode,
  nameId,
  actions,
  path,
  unsaved = false,
  noHistory = false,
  onBack,
}: {
  name: string;
  /** The file's path in its root: where a root that can delete offers Delete. */
  path?: string;
  size: number;
  modifiedAt: string;
  /** The root's `rawPath(path, true)`: Download mints its link at the click. */
  download?: string;
  dims?: string;
  /** The file is executable: it runs code when used. */
  runsCode?: boolean;
  /** The id of the name, for an editor it labels. */
  nameId?: string;
  /** Controls beside the facts (the markdown view toggle). */
  actions?: ReactNode;
  /** Its editor holds unsaved changes. */
  unsaved?: boolean;
  /** This file's earlier versions aren't offered. */
  noHistory?: boolean;
  /** In versions mode: back to the file. */
  onBack?: () => void;
}) {
  const { history } = useFileRoot();
  const facts = [formatSize(size), formatModified(modifiedAt, new Date())].join(" · ");
  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 py-1">
      <h2
        id={nameId}
        tabIndex={-1}
        className="min-w-0 break-words font-heading text-base leading-5 font-semibold tracking-[-0.01em] outline-none"
      >
        {visibleControls(name)}
      </h2>
      {runsCode && (
        <span className="inline-flex items-center gap-1 text-[0.8125rem] leading-[1.125rem]">
          <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          Runs code
        </span>
      )}
      {dims !== undefined && (
        <span className="text-[0.8125rem] text-muted-foreground tabular-nums">{dims}</span>
      )}
      <span className="text-[0.8125rem] text-muted-foreground tabular-nums">{facts}</span>
      {/* Below 40rem the view toggle and the Download icon share one row, and History's sentence takes its own under
          them; from 40rem they join the strip's line. */}
      <div className="flex basis-full flex-wrap items-center justify-between gap-2 empty:hidden @min-[40rem]:contents">
        {actions}
        {path !== undefined && <DeleteButton path={path} name={name} />}
        {path !== undefined && history && !noHistory && (
          <HistoryButton path={path} unsaved={unsaved} onBack={onBack} />
        )}
        {download !== undefined && (
          <DownloadButton
            path={download}
            className={`${onBack ? "" : "ml-auto "}@max-[40rem]:w-8 @max-[40rem]:px-0 pointer-coarse:@max-[40rem]:w-10`}
          >
            <span className="@max-[40rem]:sr-only">Download {visibleControls(name)}</span>
          </DownloadButton>
        )}
        {onBack && (
          <Button variant="ghost" size="sm" className="ml-auto" onClick={onBack}>
            <ArrowLeft aria-hidden="true" />
            Back to file
          </Button>
        )}
      </div>
    </div>
  );
}
