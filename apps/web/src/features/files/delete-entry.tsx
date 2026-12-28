import { MoreHorizontal, Trash2 } from "lucide-react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { useChanges } from "@/features/files/changes";

/** A row's ⋯ menu: Delete, at once. The toast that follows carries the Undo. Nothing where the root can't delete, or
 *  takes no changes. */
export function EntryMenu({ path, name }: { path: string; name: string }) {
  const changes = useChanges();
  if (!changes?.state.canChange) return null;
  return (
    <div className="absolute top-0 right-1 flex h-full items-center">
      <AdaptiveMenu title={visibleControls(name)}>
        <AdaptiveMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Actions for ${visibleControls(name)}`}
          >
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent align="end">
          <AdaptiveMenuItem onSelect={() => void changes.actions.remove(path)}>
            Delete
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </div>
  );
}

/** The file strip's Delete, for the open file. */
export function DeleteButton({ path, name }: { path: string; name: string }) {
  const changes = useChanges();
  if (!changes?.state.canChange) return null;
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Delete ${visibleControls(name)}`}
      onClick={() => void changes.actions.remove(path)}
    >
      <Trash2 aria-hidden="true" data-icon="inline-start" />
      Delete
    </Button>
  );
}
