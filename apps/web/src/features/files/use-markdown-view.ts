import { useCallback, useSyncExternalStore } from "react";
import { useFileRoot } from "@/features/files/root";

export type MarkdownView = "rendered" | "source";

/** Editable roots (a workspace) open Source; read-only roots (a skill) open Rendered. */
type Kind = "editable" | "readonly";

const KEYS: Record<Kind, string> = {
  editable: "bwn-markdown-view-editable",
  readonly: "bwn-markdown-view-readonly",
};
const DEFAULTS: Record<Kind, MarkdownView> = { editable: "source", readonly: "rendered" };
const listeners = new Set<() => void>();

// Set when storage can't be written: the choice then lasts until reload.
const fallback: Partial<Record<Kind, MarkdownView>> = {};

function read(kind: Kind): MarkdownView {
  const held = fallback[kind];
  if (held) return held;
  try {
    const v = localStorage.getItem(KEYS[kind]);
    return v === "source" || v === "rendered" ? v : DEFAULTS[kind];
  } catch {
    return DEFAULTS[kind];
  }
}

// Storage events reach other tabs only; this tab's listeners are told by `write`.
function subscribe(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (e: StorageEvent) => {
    // Another tab's write is the newer choice.
    if (e.key === null) {
      fallback.editable = undefined;
      fallback.readonly = undefined;
      onChange();
      return;
    }
    const kind = (Object.keys(KEYS) as Kind[]).find((k) => KEYS[k] === e.key);
    if (kind) {
      fallback[kind] = undefined;
      onChange();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

function write(kind: Kind, v: MarkdownView) {
  try {
    localStorage.setItem(KEYS[kind], v);
    fallback[kind] = undefined;
  } catch {
    fallback[kind] = v;
  }
  for (const l of listeners) l();
}

/** How markdown files show, remembered per browser for each kind: Source for editable files, Rendered for
 *  read-only ones (`readOnly`, or a root that can't save), until the user picks (localStorage
 *  "bwn-markdown-view-editable" / "-readonly"); synced across tabs. */
export function useMarkdownView(readOnly = false): [MarkdownView, (v: MarkdownView) => void] {
  const { save } = useFileRoot();
  const kind: Kind = save && !readOnly ? "editable" : "readonly";
  const view = useSyncExternalStore(
    subscribe,
    () => read(kind),
    () => DEFAULTS[kind],
  );
  return [view, useCallback((v: MarkdownView) => write(kind, v), [kind])];
}
