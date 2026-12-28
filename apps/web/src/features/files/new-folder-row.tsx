import { Folder } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import { useChanges } from "@/features/files/changes";

/** The inline name row at the top of a listing: Enter creates the folder, Esc cancels. The drive's refusal of a name
 *  shows under the field and the row stays, also once the project is archived. */
export function NewFolderRow() {
  const changes = useChanges();
  const noteId = useId();
  if (!changes?.state.naming) return null;
  if (!changes.state.canChange && !changes.state.naming.error) return null;
  return <NameField changes={changes} noteId={noteId} />;
}

function NameField({
  changes,
  noteId,
}: {
  changes: NonNullable<ReturnType<typeof useChanges>>;
  noteId: string;
}) {
  const { naming, nameFocus } = changes.state;
  const input = useRef<HTMLInputElement>(null);
  const asked = naming?.asked;
  // The row opens for typing: focus is the point of pressing New folder. A row that moves (the block comes or goes)
  // keeps the focus it held, and takes none from elsewhere.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each press of New folder asks again
  useLayoutEffect(() => {
    const why = nameFocus.current;
    nameFocus.current = null;
    if (why === "asked" || (why === "held" && document.activeElement === document.body))
      input.current?.focus();
  }, [asked, nameFocus]);
  useLayoutEffect(() => {
    const el = input.current;
    return () => {
      if (document.activeElement !== el) return;
      nameFocus.current = "held";
      // Only a row that shows in this same update takes it over.
      queueMicrotask(() => {
        if (nameFocus.current === "held") nameFocus.current = null;
      });
    };
  }, [nameFocus]);
  if (!naming) return null;
  const { name, error } = naming;
  return (
    <div className="grid gap-1 border-b px-2 py-1.5">
      <div className="flex items-center gap-2">
        <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <input
          ref={input}
          aria-label="Folder name"
          aria-describedby={error ? noteId : undefined}
          aria-invalid={error ? true : undefined}
          value={name}
          onChange={(e) => changes.actions.typeName(e.target.value)}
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
          className="pl-6 text-[0.8125rem] leading-[1.125rem] text-destructive [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}
    </div>
  );
}
