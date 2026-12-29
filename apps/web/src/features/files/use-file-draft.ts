import { ApiError } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { SaveBarOutcome } from "@/components/save-bar";
import { Button } from "@/components/ui/button";
import { openFileQuery } from "@/features/files/api";
import {
  filesUnavailable,
  lookAgain,
  projectClosed,
  RefusedChange,
} from "@/features/files/files-unavailable";
import { restoresQuery } from "@/features/files/history-api";
import {
  PROJECT_WAS_ARCHIVED,
  PROJECT_WAS_DELETED,
  WORKSPACE_GONE,
} from "@/features/files/messages";
import type { EditableRoot } from "@/features/files/root";

type Draft = { content: string; saved: string; baseHash: string | null };
/** `id` is new for every conflict, so one that repeats is announced and focused again. */
type Conflict = { currentHash: string | null; id: number };
/** What the save bar says. `undo` is the text Discard or Reload replaced. */
type Status =
  | { kind: "idle" }
  | { kind: "saving"; since: number }
  | { kind: "reloading" }
  | { kind: "saved" }
  | { kind: "discarded" }
  | { kind: "reloaded" }
  /** `away`: the files couldn't be shown or changed then, so it says nothing once they can. */
  | { kind: "error"; text: ReactNode; away?: boolean };

type State = {
  /** The path this state is for: another path starts it afresh. */
  path: string;
  /** Counts the starts of this state: a request that began under another one is stale when it ends. */
  generation: number;
  /** The restores of this file that the draft has seen. */
  restores: number;
  /** False until a text has been seen to seed the draft with. */
  seeded: boolean;
  draft: Draft;
  conflict: Conflict | undefined;
  undo: string | undefined;
  /** Counts the Undos done, for a page that moves focus when the text comes back. */
  undone: number;
  status: Status;
  /** Bumped by every status change, so the same line set again is announced again. */
  key: number;
  /** The save bar's line for this status has left the page. */
  lineLeft: boolean;
};

const SLOW_MS = 10_000;

/** What the save bar says of a save or a reload that failed. */
const failureLine = (what: string, e: unknown): ReactNode => {
  if (e instanceof ApiError && e.code === "project_archived")
    return `${what} ${PROJECT_WAS_ARCHIVED}`;
  if (e instanceof ApiError && e.code === "project_not_found")
    return `${what} ${PROJECT_WAS_DELETED}`;
  const refused = filesUnavailable(e) ?? projectClosed(e);
  if (refused) return createElement(RefusedChange, { what, error: refused });
  return e instanceof Error ? e.message : what;
};

/** The opened text, its edits and its save. The draft is seeded once per path, from the first `file` it gets
 *  (undefined while there is none): refetches of the open file are "the disk" and never replace it. */
export function useFileDraft(
  root: EditableRoot,
  path: string,
  file: { content: string; hash: string } | undefined,
  /** None of the root's files can be shown, or none can be changed. */
  away: boolean,
) {
  const qc = useQueryClient();
  const restores = useQuery(restoresQuery(root, path)).data;
  const seed = (generation: number): State => ({
    path,
    generation,
    restores,
    seeded: file !== undefined,
    draft: {
      content: file?.content ?? "",
      saved: file?.content ?? "",
      baseHash: file?.hash ?? null,
    },
    conflict: undefined,
    undo: undefined,
    undone: 0,
    status: { kind: "idle" },
    key: 0,
    lineLeft: false,
  });
  const [kept, setS] = useState<State>(() => seed(0));
  // A text without edits isn't kept while the files are away and the page has let go of it.
  const dropped =
    away && file === undefined && kept.seeded && kept.draft.content === kept.draft.saved;
  const restored = kept.restores !== restores;
  // Another path, the first text of this one, or a restore under a text without edits and with nothing for Undo to
  // bring back: the state starts from it.
  const restart =
    kept.path !== path ||
    dropped ||
    (!kept.seeded && file !== undefined) ||
    (restored && kept.draft.content === kept.draft.saved && kept.undo === undefined);
  // Edits, and text that Undo holds, outlast a restore: the disk's note says the file changed.
  const s = restart ? seed(kept.generation + 1) : restored ? { ...kept, restores } : kept;
  if (restart || restored) setS(s);
  // The latest state, for handlers that run after a request. Written in render (not in an effect) on purpose:
  // a handler can fire before any effect of the commit that restarted the state, and must see the new one.
  const latest = useRef(s);
  latest.current = s;
  const saving = s.status.kind === "saving";
  /** A save or a reload is in flight: nothing else that replaces or writes the text can start. */
  const busy = saving || s.status.kind === "reloading";
  const [now, setNow] = useState(() => Date.now());
  const since = s.status.kind === "saving" ? s.status.since : undefined;
  useEffect(() => {
    if (since === undefined) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [since]);

  const set = (p: Partial<State>) => {
    const next = { ...latest.current, ...p, key: latest.current.key + 1, lineLeft: false };
    latest.current = next;
    setS(next);
  };

  // Once the files are back, or the project is restored, a save that was refused for that reason is just unsaved again.
  const wasAway = useRef(away);
  useEffect(() => {
    const back = wasAway.current && !away;
    wasAway.current = away;
    const { status, key } = latest.current;
    if (!back || status.kind !== "error" || !status.away) return;
    latest.current = { ...latest.current, status: { kind: "idle" }, key: key + 1 };
    setS(latest.current);
  }, [away]);

  const lineLeft = useCallback((key: number) => {
    const cur = latest.current;
    if (cur.key !== key || cur.lineLeft) return;
    latest.current = { ...cur, lineLeft: true };
    setS(latest.current);
  }, []);

  const edit = (content: string) => {
    const cur = latest.current;
    latest.current = { ...cur, draft: { ...cur.draft, content }, undo: undefined };
    // A typed character retires "Saved", "Discarded" and "Reloaded"; an error or a save in flight stays.
    const k = cur.status.kind;
    const stale = k === "saved" || k === "discarded" || k === "reloaded";
    if (stale) latest.current.status = { kind: "idle" };
    setS(latest.current);
  };

  async function write(baseHash: string | null) {
    const sent = latest.current.draft.content;
    const { generation } = latest.current;
    set({ status: { kind: "saving", since: Date.now() }, undo: undefined });
    setNow(Date.now());
    try {
      const res = await root.save(path, sent, baseHash);
      // A focus check that began before this save may still answer with the old text: it must not become the disk.
      await qc.cancelQueries({ queryKey: openFileQuery(root, path).queryKey });
      const cur = latest.current;
      // Typing during the save moved the text on: it is dirty again, so "Saved" would be wrong.
      // Another start (a path change, a re-seed) has the state now: the save only reached the disk.
      if (cur.generation === generation) {
        set({
          draft: { ...cur.draft, saved: sent, baseHash: res.hash },
          conflict: undefined,
          status: cur.draft.content === sent ? { kind: "saved" } : { kind: "idle" },
        });
      }
      // The cache is the disk: it now holds what this save wrote, so a later focus check finds nothing new.
      // Also when the query held an error (the file was gone): it leaves that state with the file back.
      qc.setQueryData(openFileQuery(root, path).queryKey, (old) => ({
        ...old,
        path,
        size: res.size,
        modifiedAt: res.modifiedAt,
        view: { kind: "text" as const, content: sent, hash: res.hash },
      }));
      void qc.invalidateQueries({ queryKey: [...root.key, "list"] });
    } catch (e) {
      if (latest.current.generation !== generation) return;
      if (e instanceof ApiError && e.status === 409 && !filesUnavailable(e) && !projectClosed(e)) {
        const h = e.body.currentHash;
        set({
          conflict: {
            currentHash: typeof h === "string" ? h : null,
            id: latest.current.key + 1,
          },
          status: { kind: "idle" },
        });
      } else if (e instanceof ApiError && e.code === "workspace_deleted") {
        set({ status: { kind: "error", text: WORKSPACE_GONE } });
        // The disk check now finds it too: the page shows its line.
        void qc.invalidateQueries({ queryKey: openFileQuery(root, path).queryKey });
      } else {
        const off = (projectClosed(e) ?? filesUnavailable(e)) !== undefined;
        set({ status: { kind: "error", text: failureLine("Couldn't save.", e), away: off } });
        void lookAgain(qc, root, e, openFileQuery(root, path).queryKey);
      }
    }
  }

  const isBusy = () => {
    const k = latest.current.status.kind;
    return k === "saving" || k === "reloading";
  };

  async function save() {
    if (isBusy()) return;
    const { draft } = latest.current;
    if (draft.content === draft.saved) return;
    await write(draft.baseHash);
  }

  async function overwrite() {
    const { conflict: c, draft } = latest.current;
    if (!c || isBusy()) return;
    // The text on disk is newer than the draft's base: with nothing edited, the draft would write the old text over it.
    // (A deleted file has nothing newer: Recreate writes whatever the editor holds.)
    if (c.currentHash !== null && draft.content === draft.saved) return;
    await write(c.currentHash);
  }

  function discard() {
    const { draft } = latest.current;
    if (isBusy() || draft.content === draft.saved) return;
    // The conflict was about the edits that are gone: nothing is left to overwrite the disk's text with.
    set({
      draft: { ...draft, content: draft.saved },
      conflict: undefined,
      undo: draft.content,
      status: { kind: "discarded" },
    });
  }

  function undo() {
    const { undo: replaced, draft } = latest.current;
    if (replaced === undefined || isBusy()) return;
    set({
      draft: { ...draft, content: replaced },
      undo: undefined,
      undone: latest.current.undone + 1,
      status: { kind: "idle" },
    });
  }

  async function reload() {
    if (isBusy()) return;
    const { generation } = latest.current;
    set({ status: { kind: "reloading" } });
    try {
      const fresh = await qc.fetchQuery({ ...openFileQuery(root, path), staleTime: 0 });
      if (latest.current.generation !== generation) return;
      if (fresh.view.kind !== "text") {
        set({ status: { kind: "error", text: "This file can't be shown as text any more." } });
        return;
      }
      const { content, hash } = fresh.view;
      const { draft } = latest.current;
      set({
        draft: { content, saved: content, baseHash: hash },
        conflict: undefined,
        undo: draft.content === content ? undefined : draft.content,
        status: { kind: "reloaded" },
      });
    } catch (e) {
      if (latest.current.generation !== generation) return;
      const off = filesUnavailable(e) !== undefined;
      set({ status: { kind: "error", text: failureLine("Couldn't reload.", e), away: off } });
    }
  }

  const elapsed = since === undefined ? 0 : Math.floor((now - since) / 1000);
  const bar = outcomeOf(s, elapsed, undo);
  return {
    draft: s.draft,
    dirty: s.draft.content !== s.draft.saved,
    /** Discard or Reload replaced text that Undo can still bring back. */
    hasUndo: s.undo !== undefined,
    /** The save bar's line still offers that Undo. */
    offersUndo:
      s.undo !== undefined &&
      !s.lineLeft &&
      (s.status.kind === "discarded" || s.status.kind === "reloaded"),
    /** For the save bar: the line with this key has left the page. */
    lineLeft,
    /** Changes with every Undo that restored text. */
    undone: s.undone,
    saving,
    busy,
    edit,
    save,
    discard,
    undo,
    reload,
    overwrite,
    conflict: s.conflict,
    /** The save bar's outcome, its key, and the consequence beside "Unsaved changes". */
    bar,
  };
}

/** What the save bar says for this state: its outcome, and the consequence beside "Unsaved changes". */
function outcomeOf(
  s: State,
  elapsed: number,
  onUndo: () => void,
): { outcome?: SaveBarOutcome; consequence?: string; outcomeKey: number } {
  const outcomeKey = s.key;
  const undo: ReactNode =
    s.undo === undefined
      ? undefined
      : createElement(
          Button,
          { type: "button", variant: "ghost", size: "xs", onClick: onUndo },
          "Undo",
        );
  switch (s.status.kind) {
    case "saving":
      // A pending label shows its elapsed time after 10 s (DESIGN.md → Long operations).
      return elapsed * 1000 >= SLOW_MS
        ? { outcomeKey, consequence: `Saving… ${elapsed} s` }
        : { outcomeKey };
    case "saved":
      return { outcomeKey, outcome: { kind: "saved", text: "Saved." } };
    case "discarded":
      return { outcomeKey, outcome: { kind: "note", text: "Discarded", action: undo } };
    case "reloaded":
      return { outcomeKey, outcome: { kind: "note", text: "Reloaded from disk", action: undo } };
    case "error":
      return { outcomeKey, outcome: { kind: "error", text: s.status.text } };
    case "reloading":
    case "idle":
      return { outcomeKey };
  }
}
