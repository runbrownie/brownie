import { Copy } from "lucide-react";
import { useRef } from "react";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
import { Button } from "@/components/ui/button";
import { EmptyRoot } from "@/features/files/empty-root";
import { useNarrow } from "@/features/files/use-drill";
import { EVERYONE_ID, EVERYONE_NAME } from "@/features/projects/api";
import { ProjectFiles } from "@/features/projects/project-files";
import { LeadRow } from "@/features/projects/project-lead";

const FOLDER = "shared/everyone";
const SENTENCE = "Every agent and person can read and write these files.";
/** Below this much row the sentence goes, and the path stays. */
const SENTENCE_FROM_REM = 24;

/** The folder every agent and person shares, with its files. */
export function EveryonePage({ path }: { path: string }) {
  return (
    <ProjectFiles
      id={EVERYONE_ID}
      name={EVERYONE_NAME}
      folder={FOLDER}
      path={path}
      leadRow={<EveryoneLead />}
      emptyRoot={<EmptyRoot folder={FOLDER} everyone />}
    />
  );
}

function EveryoneLead() {
  const row = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(row, SENTENCE_FROM_REM);
  return (
    <LeadRow rowRef={row}>
      {!narrow && (
        <span title={SENTENCE} className="min-w-0 flex-1 truncate">
          {SENTENCE}
        </span>
      )}
      <FolderPath />
    </LeadRow>
  );
}

function FolderPath() {
  const { state, instant, copy } = useCopy();
  return (
    <span className="ml-auto flex min-h-8 min-w-0 items-center gap-1">
      {state === "failed" && <CopyFailed />}
      <span title={FOLDER} className="truncate font-mono">
        {FOLDER}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="shrink-0"
        aria-label={state === "copied" ? "Copied" : "Copy path"}
        onClick={(e) => void copy(FOLDER, e.detail === 0)}
      >
        <CopyIcon
          state={state}
          instant={instant}
          idle={<Copy aria-hidden="true" className="size-3.5" />}
        />
      </Button>
    </span>
  );
}
