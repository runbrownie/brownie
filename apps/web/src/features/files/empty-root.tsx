import { Button } from "@/components/ui/button";
import { useChanges } from "@/features/files/changes";
import { useCoarsePointer } from "@/features/files/use-coarse-pointer";

const heading = "font-heading text-base leading-5 font-semibold tracking-[-0.01em]";

/** An empty project or Everyone, centred in the listing pane: how files get there and the one way in. */
export function EmptyRoot({ folder, everyone = false }: { folder: string; everyone?: boolean }) {
  const changes = useChanges();
  const coarse = useCoarsePointer();
  const add = coarse ? "Upload files" : "Drop files here";
  return (
    <div className="grid min-h-0 flex-1 place-content-center justify-items-center gap-2 py-8 text-center">
      <h2 tabIndex={-1} className={`${heading} outline-none`}>
        No files yet
      </h2>
      <p className="max-w-sm text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        {everyone
          ? `${add} to share them with every agent.`
          : `${add}, or ask an agent in this project to add them.`}{" "}
        Agents find this folder at <code className="[overflow-wrap:anywhere]">{folder}</code>.
      </p>
      {changes && (
        <Button variant="outline" size="sm" onClick={changes.actions.pick}>
          Upload files
        </Button>
      )}
    </div>
  );
}
