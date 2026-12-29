import type { OpenFile } from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { type ReactNode, useId, useRef } from "react";
import type { Diag } from "@/components/code-editor/code-editor-setup";
import { CodeSurface } from "@/components/code-editor/code-surface";
import type { TextView } from "@/features/files/editable-text-file";
import { FileStrip } from "@/features/files/file-strip";
import { ArchivedNote, EveryoneNote, GeneratedNote } from "@/features/files/generated-note";
import { isMarkdownPath, MarkdownFile } from "@/features/files/markdown-file";
import { Pane } from "@/features/files/pane";
import { PathStrip } from "@/features/files/path-strip";
import { nameOf } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";

const NO_DIAGNOSTICS: [] = [];
const NOOP = () => {};

/** A text that can't be saved (a skill's, an archived project's, a generated file, a file in Everyone): the strips and
 *  the text in a read-only editor. The text is untrusted: it is shown only through CodeSurface, as text, never as
 *  markup. */
export function ReadOnlyTextFile({
  path,
  file,
  view,
  drill,
  forceSource,
}: {
  path: string;
  file: OpenFile;
  view: TextView;
  drill: boolean;
  /** Shows a markdown file as Source only, with these diagnostics (an unusable SKILL.md). */
  forceSource?: { diagnostics: readonly Diag[] };
}) {
  const root = useFileRoot();
  const name = nameOf(path);
  const nameId = useId();
  const states = useRef(new Map<string, EditorState>()).current;
  // A note on why the file is read-only reads as a note about the file: under its title row, above the text.
  const strip = (actions: ReactNode) => (
    <>
      <FileStrip
        name={name}
        path={path}
        nameId={nameId}
        size={file.size}
        modifiedAt={file.modifiedAt}
        download={root.rawPath(path, true)}
        runsCode={file.executable === true}
        actions={actions}
        noHistory={file.readOnly !== undefined}
      />
      {file.readOnly === "generated" && <GeneratedNote />}
      {file.readOnly === "link" && <EveryoneNote what="file" path={file.everyonePath ?? ""} />}
      {!file.readOnly && <ArchivedNote />}
    </>
  );
  const source = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
      <CodeSurface
        className="min-h-0 flex-1 [&_.cm-editor]:h-full [&_.cm-editor]:min-h-0"
        id={`${nameId}-text`}
        label={name}
        labelledBy={nameId}
        language={{ fileName: name }}
        value={view.content}
        onChange={NOOP}
        fileKey={path}
        states={states}
        diagnostics={forceSource?.diagnostics ?? NO_DIAGNOSTICS}
        readOnly
        wrap
      />
    </div>
  );
  const md = isMarkdownPath(path);
  return (
    <Pane>
      <PathStrip path={path} linkTarget={file.linkTarget} drill={drill} />
      {md ? (
        <MarkdownFile
          path={path}
          text={view.content}
          strip={strip}
          source={source}
          forceSource={forceSource}
          readOnly={file.readOnly === "link" || root.readOnly !== undefined}
        />
      ) : (
        <>
          {strip(null)}
          {source}
        </>
      )}
    </Pane>
  );
}
