import type { LanguageSupport } from "@codemirror/language";
import { setDiagnostics } from "@codemirror/lint";
import { EditorSelection, EditorState, type Extension, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import {
  attrsFor,
  attrsSlot,
  type Diag,
  extensionsFor,
  type Lang,
  languageFor,
  languageSlot,
  lineSeparatorFor,
  lineSeparatorSlot,
  marginSlot,
  marginsFor,
  markerSlot,
  markersFor,
  readOnlyFor,
  readOnlySlot,
  toDiagnostics,
  wrapSlot,
} from "./code-editor-setup";
import { describeFile } from "./file-language";

export type CodeEditorHandle = {
  focusLine(line: number): void;
  /** Takes over a selection (and focus) from the textarea it replaced, so the swap is seamless. */
  restore(at: { anchor: number; head: number; focus: boolean }): void;
};

type Props = {
  value: string;
  onChange(v: string): void;
  onBlur?(): void;
  onSave?(): void;
  id: string;
  labelledBy: string;
  /** Ids of the field's other descriptions; the keyboard hint is appended. */
  describedBy?: string;
  /** A grammar, or a file name whose grammar is looked up (plain until it loads). */
  language: Lang | { fileName: string };
  /** Profile + file: the key of this file's state in `states`. */
  fileKey: string;
  /** Owned by the profile editor, so a remounted tab gets its undo history back. */
  states: Map<string, EditorState>;
  /** Compared by contents, so an inline `filter` doesn't re-send them per keystroke; memoizing at the
   *  call site still saves the comparison. */
  diagnostics: readonly Diag[];
  /** No edits (the Configuration page's Combined view). Reconfigured in place: the view is never rebuilt for it. */
  readOnly?: boolean;
  /** The height of a sticky footer over the editor's bottom edge, so the cursor is never scrolled under it. */
  scrollMarginBottom?: number;
  /** Long lines wrap instead of scrolling sideways. Reconfigured in place. */
  wrap?: boolean;
  /** The file's line ending, so saving writes it back as it was (`\r\n`, `\r`); unset, `\n`. Reconfigured in place. */
  lineSeparator?: string;
  /** Classes for the editor's outer box, for a page that sizes it (the Files pane fills its height). */
  className?: string;
};

type Configured = {
  language: Lang;
  fileName?: string;
  mobile: boolean;
  id: string;
  labelledBy: string;
  describedBy: string;
  readOnly: boolean;
  margin: number;
  wrap: boolean;
  lineSeparator: string | undefined;
};

/** The grammar choice behind a `language` prop: a file name's grammar is only known once it has loaded. */
function splitLanguage(language: Lang | { fileName: string }): { lang: Lang; fileName?: string } {
  return typeof language === "string"
    ? { lang: language }
    : { lang: "plain", fileName: language.fileName };
}

/** The extension a state is built with: a file's grammar if it has loaded for that name, else none. */
function languageOf(
  lang: Lang,
  fileName: string | undefined,
  loaded: { name: string; support: LanguageSupport } | undefined,
): Extension {
  if (fileName === undefined) return languageFor(lang);
  return loaded?.name === fileName ? loaded.support : languageFor("plain");
}

function sameDiags(a: readonly Diag[], b: readonly Diag[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const e = b[i];
    return (
      d.line === e?.line &&
      d.column === e.column &&
      d.message === e.message &&
      d.severity === e.severity
    );
  });
}

/** A CodeMirror 6 editor for one profile file at a time, controlled the CodeMirror way: edits flow
 *  out through onChange; a `value` that isn't what it last emitted (a reload, Discard)
 *  replaces the file's state with a fresh one, so the reload can't be undone and earlier edits can't
 *  be replayed onto it.
 *  One EditorView per mount; nothing a render changes rebuilds it. */
const CodeEditor = forwardRef<CodeEditorHandle, Props>(function CodeEditor(props, ref) {
  const { value, language, fileKey, diagnostics, describedBy } = props;
  const { lang, fileName } = splitLanguage(language);
  const mobile = useIsMobile();
  const hintId = `${useId()}-hint`;
  const allDescribedBy = [describedBy, hintId].filter(Boolean).join(" ");

  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView>(null);
  // Latest props, read by the view's handlers and by the effects that build a state. Written in a
  // layout effect declared before the others, so each of them reads this render's props.
  const latest = useRef({ props, mobile, allDescribedBy });
  useLayoutEffect(() => {
    latest.current = { props, mobile, allDescribedBy };
  });
  // The doc as last reported through onChange: a `value` equal to it is the parent catching up.
  const emitted = useRef<string>(undefined);
  // What the current state was configured with, so a reconfigure is only dispatched on a change.
  const configured = useRef<Configured>(undefined);
  // The grammar last loaded, by file name: a state built for that file gets it at once.
  const loaded = useRef<{ name: string; support: LanguageSupport }>(undefined);
  // The file the view is showing: the key every transaction's state is saved under.
  const shownKey = useRef(fileKey);
  // The diagnostics last sent, and for which file and layout, so an equal list isn't re-sent.
  const sent = useRef<{ key: string; mobile: boolean; diags: readonly Diag[] }>(undefined);

  // A restored state is reconfigured with this mount's extensions: the saved one holds the previous
  // mount's handlers and ids. History, lint and diagnostic marks are module-level fields, so they survive.
  function stateFor(key: string): EditorState {
    const { props: p, mobile: m, allDescribedBy: d } = latest.current;
    const { lang: l, fileName: f } = splitLanguage(p.language);
    const extensions = extensionsFor(languageOf(l, f, loaded.current), {
      onChange: (doc) => {
        emitted.current = doc;
        latest.current.props.onChange(doc);
      },
      onSave: () => latest.current.props.onSave?.(),
      onBlur: () => latest.current.props.onBlur?.(),
      ids: { id: p.id, labelledBy: p.labelledBy, describedBy: d },
      mobile: m,
      readOnly: p.readOnly ?? false,
      scrollMarginBottom: p.scrollMarginBottom ?? 0,
      wrap: p.wrap ?? false,
      lineSeparator: p.lineSeparator,
    });
    configured.current = {
      language: l,
      fileName: f,
      mobile: m,
      id: p.id,
      labelledBy: p.labelledBy,
      describedBy: d,
      readOnly: p.readOnly ?? false,
      margin: p.scrollMarginBottom ?? 0,
      wrap: p.wrap ?? false,
      lineSeparator: p.lineSeparator,
    };
    const saved = p.states.get(key);
    return saved
      ? saved.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: p.value, extensions });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: one view per mount; later props arrive through the effects below
  useLayoutEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const key = latest.current.props.fileKey;
    shownKey.current = key;
    sent.current = undefined; // a new view (StrictMode re-runs this) has no diagnostics yet
    const view = new EditorView({
      parent,
      state: stateFor(key),
      dispatchTransactions(trs, v) {
        // Not every command checks `readOnly` (Markdown's Enter and Backspace, undoSelection), and an undo skips a
        // state's change filters, so edits are refused here. An outside `value` comes as a new state, not through here.
        if (v.state.readOnly && trs.some((tr) => tr.docChanged)) return;
        v.update(trs);
        latest.current.props.states.set(shownKey.current, v.state);
      },
    });
    viewRef.current = view;
    latest.current.props.states.set(key, view.state);
    return () => {
      viewRef.current = null;
      view.destroy();
    };
  }, []);

  // Another file in the same mount: swap in its state (or a fresh one), never sharing history.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the file only
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || shownKey.current === fileKey) return;
    shownKey.current = fileKey;
    emitted.current = undefined;
    view.setState(stateFor(fileKey));
    latest.current.props.states.set(fileKey, view.state);
  }, [fileKey]);

  // Runs after the file swap, so a reload and a tab change in one render land on the right state.
  // An outside value starts the file over: a fresh state from `value`, with no history to undo into.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a swapped-in state is checked against `value` too
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || value === emitted.current) return;
    if (view.state.sliceDoc() === value) return;
    const key = shownKey.current;
    const { states: map } = latest.current.props;
    map.delete(key);
    emitted.current = undefined;
    view.setState(stateFor(key));
    map.set(key, view.state);
    sent.current = undefined; // the fresh state has no diagnostics; the effect below re-sends them
  }, [value, fileKey]);

  // A file's grammar loads once per name and is applied when it arrives, unless the name changed meanwhile:
  // the cleanup clears `live`, so a load for an earlier name is dropped. A file with no language stays plain.
  useLayoutEffect(() => {
    if (fileName === undefined || loaded.current?.name === fileName) return;
    const description = describeFile(fileName);
    if (!description) return;
    let live = true;
    description.load().then(
      (support) => {
        if (!live) return;
        loaded.current = { name: fileName, support };
        viewRef.current?.dispatch({ effects: languageSlot.reconfigure(support) });
      },
      () => {
        // A grammar that can't load (offline, a stale deploy's chunk) leaves the file plain.
      },
    );
    return () => {
      live = false;
    };
  }, [fileName]);

  const { id, labelledBy } = props;
  const readOnly = props.readOnly ?? false;
  const margin = props.scrollMarginBottom ?? 0;
  const wrap = props.wrap ?? false;
  const lineSeparator = props.lineSeparator;
  useLayoutEffect(() => {
    const view = viewRef.current;
    const c = configured.current;
    if (!view || !c) return;
    const effects: StateEffect<unknown>[] = [];
    if (c.language !== lang || c.fileName !== fileName)
      effects.push(languageSlot.reconfigure(languageOf(lang, fileName, loaded.current)));
    if (c.mobile !== mobile) effects.push(markerSlot.reconfigure(markersFor(mobile)));
    if (c.id !== id || c.labelledBy !== labelledBy || c.describedBy !== allDescribedBy)
      effects.push(
        attrsSlot.reconfigure(attrsFor({ id, labelledBy, describedBy: allDescribedBy })),
      );
    if (c.readOnly !== readOnly) effects.push(readOnlySlot.reconfigure(readOnlyFor(readOnly)));
    if (c.margin !== margin) effects.push(marginSlot.reconfigure(marginsFor(margin)));
    if (c.wrap !== wrap) effects.push(wrapSlot.reconfigure(wrap ? EditorView.lineWrapping : []));
    if (c.lineSeparator !== lineSeparator)
      effects.push(lineSeparatorSlot.reconfigure(lineSeparatorFor(lineSeparator)));
    if (!effects.length) return;
    configured.current = {
      language: lang,
      fileName,
      mobile,
      id,
      labelledBy,
      describedBy: allDescribedBy,
      readOnly,
      margin,
      wrap,
      lineSeparator,
    };
    view.dispatch({ effects });
  }, [
    lang,
    fileName,
    mobile,
    id,
    labelledBy,
    allDescribedBy,
    readOnly,
    margin,
    wrap,
    lineSeparator,
  ]);

  // After the effects above: a swapped-in, restarted or re-laid-out state (a breakpoint flip recreates
  // the gutter's marks empty) gets this file's diagnostics again; an equal list on the same state doesn't.
  // biome-ignore lint/correctness/useExhaustiveDependencies: value and fileKey only mark when the state may have been replaced
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const key = shownKey.current;
    const s = sent.current;
    if (s && s.key === key && s.mobile === mobile && sameDiags(s.diags, diagnostics)) return;
    sent.current = { key, mobile, diags: diagnostics };
    view.dispatch(setDiagnostics(view.state, toDiagnostics(view.state.doc, diagnostics)));
  }, [diagnostics, fileKey, mobile, value]);

  useImperativeHandle(
    ref,
    () => ({
      focusLine(line: number) {
        const view = viewRef.current;
        if (!view) return;
        const doc = view.state.doc;
        const at = doc.line(Math.min(Math.max(1, line), doc.lines)).from;
        view.dispatch({
          selection: EditorSelection.cursor(at),
          effects: EditorView.scrollIntoView(at, { y: "center" }),
        });
        view.focus();
      },
      restore({ anchor, head, focus }) {
        const view = viewRef.current;
        if (!view) return;
        const len = view.state.doc.length;
        const clamp = (n: number) => Math.min(Math.max(0, n), len);
        view.dispatch({ selection: EditorSelection.single(clamp(anchor), clamp(head)) });
        if (focus) view.focus();
      },
    }),
    [],
  );

  return (
    <div className={cn("group flex flex-col gap-1.5", props.className)}>
      <div
        ref={host}
        className="min-h-0 flex-1 overflow-hidden rounded-lg border border-code-border bg-code transition-[box-shadow,border-color] duration-150 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20 pointer-coarse:[&_.cm-content]:text-base! pointer-coarse:[&_.cm-content]:leading-[1.55]! pointer-coarse:[&_.cm-gutters]:text-base! pointer-coarse:[&_.cm-gutters]:leading-[1.55]!" // ui-contract:allow the frame shows focus-within; CodeMirror's content has no ring of its own
      />
      {/* Always in the DOM so aria-describedby resolves; visible while the editor has focus. It keeps its height
          either way: a hint that came and went would move the controls below it between a press and its release. */}
      <p
        id={hintId}
        className="h-4 shrink-0 text-xs leading-4 text-muted-foreground opacity-0 group-focus-within:opacity-100"
      >
        Esc then Tab to leave the editor
      </p>
    </div>
  );
});

export default CodeEditor;
