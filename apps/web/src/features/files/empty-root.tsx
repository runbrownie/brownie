import { Button } from "@/components/ui/button";
import { useChanges } from "@/features/files/changes";
import { PROJECT_ARCHIVED } from "@/features/files/generated-note";
import { DELETED_FROM_EMPTY, useOpenDeleted } from "@/features/files/history-view";
import { useFileRoot } from "@/features/files/root";
import { useCoarsePointer } from "@/features/files/use-coarse-pointer";

const heading = "font-heading text-base leading-5 font-semibold tracking-[-0.01em]";

const TOUCH = "max-md:h-10 pointer-coarse:h-10";

/** An empty project or Everyone, centred in the listing pane: how files get there and the one way in. In an archived
 *  project, that it is archived. */
export function EmptyRoot({ folder, everyone = false }: { folder: string; everyone?: boolean }) {
  const changes = useChanges();
  const root = useFileRoot();
  const openDeleted = useOpenDeleted();
  const archived = root.readOnly === "archived";
  const coarse = useCoarsePointer();
  const add = coarse ? "Upload files" : "Drop files here";
  return (
    <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 py-8 text-center">
      <h2 tabIndex={-1} className={`${heading} outline-none`}>
        {archived ? "No files" : "No files yet"}
      </h2>
      <p className="max-w-sm text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        {archived ? (
          PROJECT_ARCHIVED
        ) : (
          <>
            {everyone
              ? `${add} to share them with every agent.`
              : `${add}, or ask an agent in this project to add them.`}{" "}
            Agents find this folder at <code className="[overflow-wrap:anywhere]">{folder}</code>.
          </>
        )}
      </p>
      {changes && !archived && (
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" size="sm" className={TOUCH} onClick={changes.actions.pick}>
            Upload files
          </Button>
          {root.history && (
            <Button
              variant="ghost"
              size="sm"
              className={TOUCH}
              data-deleted-files
              onClick={() => openDeleted("", DELETED_FROM_EMPTY)}
            >
              Deleted files…
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
