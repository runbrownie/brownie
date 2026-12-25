import type { AgentConfigFile, ProfileIssue } from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { type Ref, useMemo } from "react";
import type { CodeEditorHandle } from "@/components/code-editor/code-editor";
import type { Diag, Lang } from "@/components/code-editor/code-editor-setup";
import { CodeSurface } from "@/components/code-editor/code-surface";
import { IssueList } from "@/components/code-editor/issue-list";
import { jsonPathToLine } from "./json-path-line";

const LANGUAGE: Record<AgentConfigFile, Lang> = {
  "agent.yaml": "yaml",
  "persona.md": "markdown",
  "settings.json": "json",
  "mcp.json": "json",
  // TOML has no grammar in the editor yet: plain text, checked by the server on save.
  "codex.toml": "plain",
  "antigravity.json": "json",
};
const NO_DIAGS: Diag[] = [];

/** The line an issue points at: its own line, else (in a JSON file) where its path is, else the first. */
export function issueLine(
  file: AgentConfigFile,
  text: string,
  i: Pick<ProfileIssue, "line" | "path">,
) {
  return (
    i.line ?? (LANGUAGE[file] === "json" && i.path ? jsonPathToLine(text, i.path) : undefined) ?? 1
  );
}

/**
 * One config file's raw tab (spec §13.0): its issues listed above it (so they read even before the editor's chunk
 * loads), then the file in the shared code surface with those issues as markers. The text and the editor states
 * belong to the page, so they outlive the tab.
 */
export function RawFileTab(p: {
  agentRef: string;
  file: AgentConfigFile;
  /** The file's name on disk when it isn't the slot's (a kit's kit.yaml is read into the agent.yaml slot). */
  label?: string;
  /** One muted line above the file (an agent's agent.yaml: where its identity is edited). */
  note?: string;
  labelledBy: string;
  text: string;
  onTextChange(v: string): void;
  /** This file's issues. */
  issues: readonly ProfileIssue[];
  onJump(line: number): void;
  states: Map<string, EditorState>;
  editorRef: Ref<CodeEditorHandle>;
  textareaRef: Ref<HTMLTextAreaElement>;
  readOnly: boolean;
  onSave(): void;
  scrollMarginBottom: number;
}) {
  const { file, text, issues } = p;
  const label = p.label ?? file;
  const diagnostics = useMemo(
    (): Diag[] =>
      issues.length === 0
        ? NO_DIAGS
        : issues
            .map((i) => ({
              line: issueLine(file, text, i),
              message: i.message,
              severity: i.severity,
            }))
            .sort((a, b) => a.line - b.line),
    [file, text, issues],
  );
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      {p.note ? <p className="text-[0.8125rem] text-muted-foreground">{p.note}</p> : null}
      <IssueList issues={[...issues]} showFile={false} onJump={(_f, line) => p.onJump(line)} />
      <CodeSurface
        id={`raw-${label}`}
        label={label}
        labelledBy={p.labelledBy}
        language={LANGUAGE[file]}
        value={text}
        onChange={p.onTextChange}
        onSave={p.onSave}
        fileKey={`agent:${p.agentRef}:${label}`}
        states={p.states}
        diagnostics={diagnostics}
        readOnly={p.readOnly}
        scrollMarginBottom={p.scrollMarginBottom}
        editorRef={p.editorRef}
        textareaRef={p.textareaRef}
      />
    </div>
  );
}
