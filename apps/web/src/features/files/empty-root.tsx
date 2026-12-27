import { Button } from "@/components/ui/button";
import { useChanges } from "@/features/files/changes";
import { useCoarsePointer } from "@/features/files/use-coarse-pointer";

const heading = "font-heading text-base leading-5 font-semibold tracking-[-0.01em]";

/** The empty Team files root, centred in the listing pane: what the folder is for and the one way in. */
export function EmptyRoot() {
  const changes = useChanges();
  const coarse = useCoarsePointer();
  return (
    <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 py-8 text-center">
      <h2 className={heading}>No team files yet</h2>
      <p className="max-w-sm text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        {coarse ? "Upload files to share" : "Drop files here to share"} them with every agent.
        Agents find this folder at <code>shared/everyone</code> in their drive.
      </p>
      {changes && (
        <Button variant="outline" size="sm" onClick={changes.actions.pick}>
          Upload files
        </Button>
      )}
    </div>
  );
}
