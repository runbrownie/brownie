import { Folder } from "lucide-react";
import { useId, useState } from "react";
import { useChanges } from "@/features/files/changes";

/** The inline name row at the top of a listing: Enter creates the folder, Esc cancels. The drive's refusal of a name
 *  shows under the field and the row stays. */
export function NewFolderRow() {
  const changes = useChanges();
  const [name, setName] = useState("");
  const noteId = useId();
  if (!changes?.state.naming) return null;
  const { error } = changes.state.naming;
  return (
    <div className="grid gap-1 border-b px-2 py-1.5">
      <div className="flex items-center gap-2">
        <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <input
          // The row opens for typing: focus is the point of pressing New folder.
          // biome-ignore lint/a11y/noAutofocus: the row appears on the user's own press
          autoFocus
          aria-label="Folder name"
          aria-describedby={error ? noteId : undefined}
          aria-invalid={error ? true : undefined}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void changes.actions.createFolder(name);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              changes.actions.cancelNaming();
            }
          }}
          className="min-w-0 flex-1 rounded-md border bg-transparent px-2 py-1 text-[0.8125rem] leading-[1.125rem] focus-visible:outline-2 focus-visible:outline-ring"
        />
      </div>
      {error && (
        <p
          id={noteId}
          role="alert"
          className="pl-6 text-[0.8125rem] leading-[1.125rem] text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
