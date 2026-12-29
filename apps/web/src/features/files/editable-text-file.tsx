import type { OpenFile } from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import type { UseQueryResult } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { CodeSurface } from "@/components/code-editor/code-surface";
import { SaveBar } from "@/components/save-bar";
import { CONFIG_PAGE_COPY } from "@/features/config/messages";
import { DiskNote } from "@/features/files/disk-note";
import { FileStrip } from "@/features/files/file-strip";
import { filesUnavailable, UnavailableNotice } from "@/features/files/files-unavailable";
import { ArchivedNote, EveryoneNote, NO_CHANGES_ID } from "@/features/files/generated-note";
import type { HistorySearch } from "@/features/files/history-view";
import { isMarkdownPath, MarkdownFile } from "@/features/files/markdown-file";
import { Pane } from "@/features/files/pane";
import { PathStrip } from "@/features/files/path-strip";
import { nameOf } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";
import type { useFileDraft } from "@/features/files/use-file-draft";

const NO_DIAGNOSTICS: [] = [];

/** The line ending the file was opened with, so saving writes it back: `\r\n` if any line has it, else a lone `\r`. */
function lineEndingOf(text: string): string | undefined {
  if (text.includes("\r\n")) return "\r\n";
  return text.includes("\r") ? "\r" : undefined;
}

export type TextView = Extract<OpenFile["view"], { kind: "text" }>;

/** An editable text file: its path strip, file strip, the disk note, the editor (the text is shown as text, never as markup) and
 *  the save bar, for the draft `d` the page owns (it must know whether edits are held). While the disk's answer is anything but text (gone, another kind, an error) the editor stays if it holds
 *  unsaved edits or an Undo, and `fallback` shows otherwise. */
export function EditableTextFile({
  path,
  text,
  query,
  d,
  drill,
  shut,
  fallback,
}: {
  path: string;
  /** The latest text this path showed. */
  text: { file: OpenFile; view: TextView };
  /** The open-file query: the disk, which the draft is compared with but never replaced by. */
  query: UseQueryResult<OpenFile>;
  /** The path's draft, seeded from `text` once. */
  d: ReturnType<typeof useFileDraft>;
  drill: boolean;
  /** The root's files are gone or going: only the text held here is left, and the disk isn't asked. */
  shut: boolean;
  /** What the query's current answer shows when it isn't text and nothing needs the editor. */
  fallback: ReactNode;
}) {
  const root = useFileRoot();
  const { file } = text;
  const name = nameOf(path);
  const nameId = useId();
  const editorId = useId();
  const states = useRef(new Map<string, EditorState>()).current;
  // From the draft's own saved text, which changes only on save or reload: a refetch that changes the
  // disk's line endings mid-edit must not change how the untouched lines are read back.
  const lineSeparator = lineEndingOf(d.draft.saved);
  useBlocker({
    // A change of the address's search alone keeps this editor, except to the deleted files, which take its place.
    shouldBlockFn: ({ current, next }) =>
      d.dirty &&
      (current.pathname !== next.pathname ||
        (root.history !== undefined && (next.search as HistorySearch).view === "deleted")) &&
      !window.confirm(CONFIG_PAGE_COPY.leaveConfirm),
    enableBeforeUnload: () => d.dirty,
  });
  // Undo's button unmounts with its own click: once the text is back, focus goes to the editor.
  const undone = d.undone;
  useEffect(() => {
    if (undone > 0) document.getElementById(editorId)?.focus();
  }, [undone, editorId]);
  const onDisk = query.data?.view.kind === "text" && !query.isError;
  if (!onDisk && !d.dirty && !d.hasUndo) return fallback;
  // In Rendered there is no editor: focus goes to the file's name (the strip's heading, focusable) instead of the page.
  const focusTarget = () => document.getElementById(editorId) ?? document.getElementById(nameId);
  const focusEditor = () => focusTarget()?.focus();
  // The editor is CodeSurface's element by id: the save bar hands focus back to it.
  const editorRef = {
    get current() {
      return focusTarget();
    },
  };
  // Its project was archived, or is gone or going: what was typed can be read, copied and discarded, until a restore.
  const held = root.readOnly === "archived";
  const save = () => {
    if (held) return;
    focusEditor();
    return d.save();
  };
  // Reload, Overwrite and Recreate file unmount with their own click: focus goes to the editor first.
  const reload = () => {
    focusEditor();
    return d.reload();
  };
  const overwrite = () => {
    focusEditor();
    return d.overwrite();
  };
  const unavailable = shut ? undefined : filesUnavailable(query.error);
  // The strip and the disk note stay above the body in either view.
  const strip = (actions: ReactNode) => (
    <>
      <FileStrip
        name={name}
        path={path}
        nameId={nameId}
        size={file.size}
        modifiedAt={file.modifiedAt}
        {...(shut ? {} : { download: root.rawPath(path, true) })}
        runsCode={file.executable === true}
        actions={actions}
        unsaved={d.dirty}
        noHistory={shut || query.data?.readOnly !== undefined}
      />
      {/* From the disk's answer, not the held text: the path can turn into a link while edits are held. */}
      {query.data?.readOnly === "link" && (
        <EveryoneNote what="file" path={query.data.everyonePath ?? ""} />
      )}
      {!shut && (
        <>
          <ArchivedNote />
          <DiskNote
            query={query}
            baseHash={d.draft.baseHash}
            dirty={d.dirty}
            busy={d.busy}
            conflict={d.conflict}
            onReload={() => void reload()}
            onOverwrite={() => void overwrite()}
          />
        </>
      )}
    </>
  );
  // The editor fills what the strip, note and footer leave; its own scroller keeps the cursor in view. In
  // Rendered it unmounts: the draft and `states` live here, so Source comes back with the edits and cursor.
  const source = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
      <CodeSurface
        className="min-h-0 flex-1 [&_.cm-editor]:h-full [&_.cm-editor]:min-h-0"
        id={editorId}
        label={name}
        labelledBy={nameId}
        language={{ fileName: name }}
        value={d.draft.content}
        onChange={d.edit}
        onSave={() => void save()}
        fileKey={path}
        states={states}
        diagnostics={NO_DIAGNOSTICS}
        readOnly={held}
        wrap
        lineSeparator={lineSeparator}
      />
    </div>
  );
  return (
    <Pane>
      <PathStrip path={path} linkTarget={file.linkTarget} drill={drill} />
      <div role="status" className="shrink-0">
        {unavailable && <UnavailableNotice error={unavailable} />}
      </div>
      {isMarkdownPath(path) ? (
        <MarkdownFile
          path={path}
          text={d.draft.content}
          strip={strip}
          source={source}
          shut={shut}
        />
      ) : (
        <>
          {strip(null)}
          {source}
        </>
      )}
      {/* Pinned to the pane's bottom, shown only with changes or an outcome (DESIGN.md → Page forms). */}
      <SaveBar
        // Each file has its own bar: which line has left is never carried over to another file.
        key={path}
        layout="pane"
        dirty={d.dirty}
        saving={d.saving}
        consequence={d.bar.consequence}
        outcome={d.bar.outcome}
        outcomeKey={d.bar.outcomeKey}
        canSave={d.dirty && !d.busy && !held}
        heldBy={held ? NO_CHANGES_ID : undefined}
        onSave={() => void save()}
        onDiscard={() => {
          d.discard();
          focusEditor();
        }}
        returnFocus={editorRef}
        onLingered={d.lineLeft}
      />
    </Pane>
  );
}
