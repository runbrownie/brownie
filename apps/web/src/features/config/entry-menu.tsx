import { MoreHorizontal } from "lucide-react";
import { useRef } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";

/** A list entry's ⋯ menu (Codex's forbidden commands, Antigravity's deny rules): Edit and Remove, titled by the entry. */
export function EntryMenu({
  line,
  onEdit,
  onRemove,
}: {
  line: string;
  onEdit(): void;
  onRemove(): void;
}) {
  // Edit opens an input that takes focus itself; Remove returns focus to the trigger's place (the menu's default).
  const toInput = useRef(false);
  return (
    <AdaptiveMenu title={line}>
      <AdaptiveMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="mt-0.5"
          aria-label={`More actions for ${line}`}
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align="end"
        onCloseAutoFocus={(e) => {
          if (!toInput.current) return;
          toInput.current = false;
          e.preventDefault();
        }}
      >
        <AdaptiveMenuItem
          onSelect={() => {
            toInput.current = true;
            onEdit();
          }}
        >
          Edit
        </AdaptiveMenuItem>
        <AdaptiveMenuItem onSelect={onRemove}>Remove</AdaptiveMenuItem>
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
