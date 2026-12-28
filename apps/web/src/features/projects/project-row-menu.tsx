import { Archive, ArchiveRestore, MoreHorizontal, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";

/** A project row's ⋯: Archive on a live one, Restore and Delete project… on an archived one. */
export function ProjectRowMenu({
  name,
  archived,
  held,
  onArchive,
  onRestore,
  onDelete,
}: {
  /** As shown. */
  name: string;
  archived: boolean;
  /** While the server is asked: it can't be opened, and keeps the focus. */
  held: boolean;
  onArchive(): void;
  onRestore(): void;
  /** An archived one's. */
  onDelete?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // It doesn't come back by itself once the server has answered.
  if (held && open) setOpen(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // It runs once the menu has gone: a quick answer moves the focus to the row, which an open menu takes back.
  const handoff = useRef<(() => void) | null>(null);
  const pick = (run: () => void) => {
    handoff.current = run;
  };
  return (
    <AdaptiveMenu title={name} open={open} onOpenChange={(next) => setOpen(next && !held)}>
      <AdaptiveMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${name}`}
          aria-disabled={held || undefined}
          // A mouse sees it on the row's hover and focus; touch always.
          className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align="end"
        onCloseAutoFocus={(e) => {
          const next = handoff.current;
          if (!next) return;
          e.preventDefault();
          handoff.current = null;
          trigger.current?.focus();
          next();
        }}
      >
        {archived ? (
          <>
            <AdaptiveMenuItem onSelect={() => pick(onRestore)}>
              <ArchiveRestore aria-hidden="true" />
              Restore
            </AdaptiveMenuItem>
            {onDelete && (
              <AdaptiveMenuItem variant="destructive" opensOverlay onSelect={() => pick(onDelete)}>
                <Trash2 aria-hidden="true" />
                Delete project…
              </AdaptiveMenuItem>
            )}
          </>
        ) : (
          <AdaptiveMenuItem onSelect={() => pick(onArchive)}>
            <Archive aria-hidden="true" />
            Archive
          </AdaptiveMenuItem>
        )}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
