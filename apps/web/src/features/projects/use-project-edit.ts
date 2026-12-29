import { type RefObject, useCallback, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ProjectField } from "@/features/projects/project-fields";
import { type ProjectPanel, projectDetailsPanel } from "@/features/projects/use-project-panel";
import { clearDraft, type DraftKey, hasDraft } from "@/features/sheets/drafts";

export const editDraftKey = (id: string): DraftKey => `edit-project:${id}`;

export type ProjectEdit = {
  editing: boolean;
  /** Opens the panel with the form in it, and the focus in `field`. */
  start(field: ProjectField, from: HTMLElement | null): void;
  /** Closes the form and drops what was typed. */
  end(): void;
  /** A save is on its way. */
  saving: boolean;
  /** Marks a save as on its way, until the returned function is called. Null while one already is. */
  beginSave(): (() => void) | null;
  /** The form on screen, told of a save that failed, whichever form sent it. Null while there is none. */
  form: RefObject<SaveFailed | null>;
};
/** `done` ends the save; `held` is the field that had the focus when it was sent. */
export type SaveFailed = (err: unknown, done: () => void, held: HTMLElement | null) => void;

/**
 * Whether the details panel shows its form, and saves it. It outlives the panel: closing that only hides the form. An
 * archived project's shows only while something is typed in it.
 */
export function useProjectEdit(id: string, panel: ProjectPanel, archived: boolean): ProjectEdit {
  // What was typed on an earlier visit is shown again.
  const [editing, setEditing] = useState(() => hasDraft(editDraftKey(id)));
  if (archived && editing && !hasDraft(editDraftKey(id))) setEditing(false);
  // By project, as the page can change which one it shows while a save is on its way.
  const inFlight = useRef(new Set<string>());
  const [, setSaves] = useState(0);
  const saving = inFlight.current.has(id);
  const form = useRef<SaveFailed>(null);
  const beginSave = useCallback(() => {
    if (inFlight.current.has(id)) return null;
    inFlight.current.add(id);
    setSaves((n) => n + 1);
    return () => {
      if (inFlight.current.delete(id)) setSaves((n) => n + 1);
    };
  }, [id]);
  return useMemo(
    () => ({
      editing,
      saving,
      beginSave,
      form,
      start(field, from) {
        flushSync(() => setEditing(true));
        panel.openAt("about", from);
        // In a drawer that is only now opening, a focused field would raise the keyboard mid-slide.
        if (!panel.open && panel.mode === "drawer") return;
        projectDetailsPanel()?.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
      },
      end() {
        clearDraft(editDraftKey(id));
        setEditing(false);
      },
    }),
    [id, panel, editing, saving, beginSave],
  );
}
