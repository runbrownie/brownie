import {
  ApiError,
  configFilesFor,
  PROFILE_FILES,
  type ProfileDetail,
  type ProfileFile,
  type ProfileIssue,
  runnerLabel,
} from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate } from "@tanstack/react-router";
import { Trash2, TriangleAlert, UserPlus } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BackLink } from "@/components/back-link";
import type { CodeEditorHandle } from "@/components/code-editor/code-editor";
import type { Diag, Lang } from "@/components/code-editor/code-editor-setup";
import {
  CodeSurface,
  type CodeSurfaceProps,
  focusTextareaLine,
  isEditorSettled,
} from "@/components/code-editor/code-surface";
import { IssueIcon, IssueList, sortIssues } from "@/components/code-editor/issue-list";
import { ExportButton } from "@/components/export-import";
import { ConflictBlock } from "@/components/forms/conflict-block";
import { MarkdownEditor } from "@/components/markdown/markdown-editor";
import { HeaderName, PageBody, PageHeader } from "@/components/page-header";
import { SaveBar, type SaveBarOutcome } from "@/components/save-bar";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { profileConfigQueryOptions } from "@/features/config/api";
import { CONFIG_PAGE_COPY, PROFILE_TAB_COPY } from "@/features/config/messages";
import { teamSettingsQueryOptions } from "@/features/settings/api";
import { sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import {
  deletedState,
  exportProfile,
  forgetProfile,
  profileQueryOptions,
  useDeleteProfile,
  validateProfileFile,
  writeProfileFile,
} from "./api";
import { DeleteProfileDialog } from "./delete-profile-dialog";
import { ProfileConfigTab } from "./profile-config-tab";
import { useProfileConfigDraft } from "./use-profile-config-draft";

/** The Configuration tab, then one tab per file. */
type Tab = "config" | ProfileFile;
/**
 * The config files a profile holds (the form's): profile.yaml, mcp.json and its harness's own file. The one-draft-per-file
 * lock, the form's refresh and the file tabs follow this list, so a Codex profile's codex.toml is a config file and its
 * settings.json is not.
 */
const configFilesOf = (profile: ProfileDetail): readonly ProfileFile[] =>
  configFilesFor(profile.config?.harness);
/** The file tabs a profile shows: its config files and AGENTS.md, never another harness's file. */
const shownFilesOf = (profile: ProfileDetail): readonly ProfileFile[] => {
  const mine = configFilesOf(profile);
  return PROFILE_FILES.filter((f) => f === "AGENTS.md" || (mine as readonly string[]).includes(f));
};

type FileState = {
  content: string;
  /** What is on disk as far as we know: the dirty comparison and Discard target. */
  saved: string;
  baseHash: string | null;
  /** False for an optional file that doesn't exist yet and hasn't been started. */
  started: boolean;
  conflict?: { currentHash: string | null };
};
type Outcome =
  | { tone: "success" | "error"; text: string }
  | { tone: "reloaded"; undo: () => void }
  | { tone: "pending"; text: string; kind: "checking" | "saving" | "reloading" };

const OPTIONAL_SEED: Partial<Record<ProfileFile, string>> = {
  "settings.json": "{}\n",
  "mcp.json": '{\n  "mcpServers": {}\n}\n',
};
const isOptional = (f: ProfileFile) => f in OPTIONAL_SEED;

const initial = (t: ProfileDetail): Record<ProfileFile, FileState> =>
  Object.fromEntries(
    PROFILE_FILES.map((f) => {
      const s = t.files.find((x) => x.file === f);
      const content = s?.content ?? "";
      return [
        f,
        {
          content,
          saved: content,
          baseHash: s?.hash ?? null,
          started: !(isOptional(f) && s?.content == null),
        },
      ];
    }),
  ) as Record<ProfileFile, FileState>;

const isDirty = (s: FileState) => s.started && (s.content !== s.saved || s.baseHash === null);

/** A save or reload in flight blocks another; a blur validate never does (Save supersedes it). */
const isBusy = (o?: Outcome) => o?.tone === "pending" && o.kind !== "checking";

const goneMessage = "This profile no longer exists on disk.";

const LANGUAGE: Record<ProfileFile, Lang> = {
  "profile.yaml": "yaml",
  "AGENTS.md": "markdown",
  "settings.json": "json",
  // TOML has no grammar in the editor yet: plain text, with the Configuration tab's form as the checked way to edit it.
  "codex.toml": "plain",
  "mcp.json": "json",
  "antigravity.json": "json",
};

/** Where the user was in the textarea fallback when the editor replaced it. */
type Carry = { anchor: number; head: number; scrollTop: number; focus: boolean };

/** The tab's file name alone (without "(unsaved)"): the editor's accessible name. */
const labelId = (f: ProfileFile) => `tab-label-${f}`;
const focusEditor = (f: ProfileFile) => document.getElementById(`editor-${f}`)?.focus();

export function ProfileEditor({ profile }: { profile: ProfileDetail }) {
  const name = profile.name;
  const qc = useQueryClient();
  const column = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const [files, setFiles] = useState(() => initial(profile));
  const shownFiles = shownFilesOf(profile);
  const harness = profile.config?.harness;
  const configFiles = useMemo(() => configFilesFor(harness), [harness]);
  const isConfigFile = (f: ProfileFile) => (configFiles as readonly string[]).includes(f);
  const [issues, setIssues] = useState<ProfileIssue[]>(profile.issues);
  // Configuration first when the profile is valid; a broken one opens on profile.yaml, the way to fix it.
  const [tab, setTab] = useState<Tab>(() =>
    profile.issues.some((i) => i.severity === "error") ? "profile.yaml" : "config",
  );
  // The Configuration tab's data and draft live here (H4), so the locks below are derived in render.
  const configQ = useQuery(profileConfigQueryOptions(name));
  const cfg = configQ.data;
  const d = useProfileConfigDraft(name, cfg, profile.capabilities ?? null);
  const [mdView, setMdView] = useState<"write" | "preview">("write");
  const [outcomes, setOutcomes] = useState<Partial<Record<ProfileFile, Outcome>>>({});
  const [gone, setGone] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const del = useDeleteProfile();
  const [jumpN, setJumpN] = useState(0);
  // The save bar's height: the editor keeps its cursor above it.
  const [footerHeight, setFooterHeight] = useState(0);
  // The live team default, for the warm_window_minutes hint (Settings → Team changes it).
  const warmDefault = useQuery(teamSettingsQueryOptions).data?.warmWindowMinutes;
  const refs = useRef<Partial<Record<ProfileFile, HTMLTextAreaElement | null>>>({});
  const editors = useRef<Partial<Record<ProfileFile, CodeEditorHandle | null>>>({});
  // Each file's EditorState (doc, selection, undo history), so a remounted tab gets it back.
  // Keyed `${name}:${file}`; dropped with this component.
  const states = useState(() => new Map<string, EditorState>())[0];
  const carried = useRef<Partial<Record<ProfileFile, Carry>>>({});
  // The last content each file was validated or saved as, so blur only asks when it changed.
  const checked = useRef<Partial<Record<ProfileFile, string>>>({});
  // Responses replace the whole issue list; only the newest request may do so.
  const seq = useRef(0);
  const leaving = useRef(false);
  const headingId = useId();
  // What Reload replaced, per file, for its Undo. Dropped by the next edit, save or Discard.
  const undoDrafts = useRef<Partial<Record<ProfileFile, FileState>>>({});
  // Set by Undo: the editor takes focus once the restored conflict block (which focuses itself) has mounted.
  const [undone, setUndone] = useState<{ file: ProfileFile }>();
  useEffect(() => {
    if (undone) focusEditor(undone.file);
  }, [undone]);

  // R2, one draft per file: a dirty config file locks the form, and a dirty form locks the config files.
  const lockedBy = configFiles.find((f) => isDirty(files[f]));
  const formDirty = d.state.dirty.size > 0;
  const dirty = shownFiles.some((f) => isDirty(files[f])) || formDirty;
  useBlocker({
    shouldBlockFn: () => {
      if (leaving.current || !dirty) return false;
      return !window.confirm(CONFIG_PAGE_COPY.leaveConfirm);
    },
    enableBeforeUnload: () => dirty && !leaving.current,
  });

  const edit = (f: ProfileFile, content: string) => {
    patch(f, { content });
    undoDrafts.current[f] = undefined;
    setOutcomes((all) =>
      all[f]?.tone === "success" || all[f]?.tone === "reloaded" ? { ...all, [f]: undefined } : all,
    );
  };
  const patch = (f: ProfileFile, p: Partial<FileState>) =>
    setFiles((s) => ({ ...s, [f]: { ...s[f], ...p } }));
  const setOutcome = (f: ProfileFile, o?: Outcome) => setOutcomes((s) => ({ ...s, [f]: o }));
  // Each outcome's key for the footer's line, so the same text set again is announced again.
  const outcomeKeys = useRef(new WeakMap<Outcome, number>());
  const outcomeSeq = useRef(0);
  const keyOf = (o: Outcome | undefined) => {
    if (!o) return 0;
    let k = outcomeKeys.current.get(o);
    if (k === undefined) {
      k = ++outcomeSeq.current;
      outcomeKeys.current.set(o, k);
    }
    return k;
  };
  // The files as last committed, for handlers that run after a request.
  const latestFiles = useRef(files);
  useLayoutEffect(() => {
    latestFiles.current = files;
  });

  // A jump to another tab can only land once that tab's editor (or its textarea fallback) has
  // mounted, which is after this component's own commit. So the request waits in a ref and is
  // served as soon as either is attached (or immediately, if it already is).
  const wanted = useRef<{ file: ProfileFile; line: number }>(undefined);
  function serveJump() {
    const j = wanted.current;
    if (!j) return;
    const editor = editors.current[j.file];
    if (editor) {
      wanted.current = undefined;
      editor.focusLine(j.line);
      return;
    }
    const el = refs.current[j.file];
    if (!el) return;
    wanted.current = undefined;
    focusTextareaLine(el, j.line);
  }
  // One callback ref per file for the editor's lifetime: a fresh one each render would make React
  // detach and re-attach the textarea (and serve the jump) on every keystroke. serveJump reads
  // only refs, so the first render's copy stays correct.
  const attachers = useState(
    () => new Map<ProfileFile, (el: HTMLTextAreaElement | null) => void>(),
  )[0];
  const attach = (f: ProfileFile) => {
    let cb = attachers.get(f);
    if (!cb) {
      cb = (el) => {
        const prev = refs.current[f];
        // The swap detaches it while it's still in the DOM: note where the user was, for the editor
        // replacing it. Any other detach (a tab switch, Discard) leaves nothing to carry.
        if (!el) carried.current[f] = undefined;
        if (!el && prev && isEditorSettled())
          carried.current[f] = {
            anchor:
              prev.selectionDirection === "backward" ? prev.selectionEnd : prev.selectionStart,
            head: prev.selectionDirection === "backward" ? prev.selectionStart : prev.selectionEnd,
            scrollTop: prev.scrollTop,
            focus: document.activeElement === prev,
          };
        refs.current[f] = el;
        serveJump();
      };
      attachers.set(f, cb);
    }
    return cb;
  };
  // The same for the editor: it serves a waiting jump, else takes over from the fallback.
  const editorAttachers = useState(
    () => new Map<ProfileFile, (h: CodeEditorHandle | null) => void>(),
  )[0];
  const attachEditor = (f: ProfileFile) => {
    let cb = editorAttachers.get(f);
    if (!cb) {
      cb = (h) => {
        editors.current[f] = h;
        if (!h) return;
        const c = carried.current[f];
        carried.current[f] = undefined;
        if (wanted.current?.file === f) return serveJump();
        if (!c) return;
        h.restore(c);
        keepInPlace(document.getElementById(`editor-${f}`), c.scrollTop);
      };
      editorAttachers.set(f, cb);
    }
    return cb;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: serve a request made on the active tab
  useEffect(serveJump, [jumpN]);

  // Stable (setters and a ref only), so the memoized issues block skips keystroke renders.
  const refetchConfig = useCallback(() => void configQ.refetch(), [configQ.refetch]);
  const jumpTo = useCallback((file: ProfileIssue["file"], line: number) => {
    if (!(PROFILE_FILES as readonly string[]).includes(file)) return;
    const f = file as ProfileFile;
    setTab(f);
    if (f === "AGENTS.md") setMdView("write");
    wanted.current = { file: f, line };
    setJumpN((n) => n + 1);
  }, []);

  // A Configuration save or reload rewrote the config files: their (clean) tabs read them again, history and all.
  // Only files whose hash moved are replaced; an unchanged one keeps its text, undo history and outcome.
  const onFilesChanged = useCallback(async () => {
    const fresh = await qc.fetchQuery({ ...profileQueryOptions(name), staleTime: 0 });
    const next = initial(fresh);
    const now = latestFiles.current;
    const moved = configFiles.filter(
      (f) => !isDirty(now[f]) && next[f].baseHash !== now[f].baseHash,
    );
    for (const f of moved) {
      states.delete(`${name}:${f}`);
      checked.current[f] = next[f].content;
    }
    if (moved.length) {
      setFiles((all) => {
        const out = { ...all };
        for (const f of moved) if (!isDirty(all[f])) out[f] = next[f];
        return out;
      });
      setOutcomes((all) => {
        const out = { ...all };
        for (const f of moved) out[f] = undefined;
        return out;
      });
    }
    seq.current++;
    setIssues(fresh.issues);
  }, [qc, name, states, configFiles]);

  function failed(f: ProfileFile, e: unknown, fallback: string) {
    if (e instanceof ApiError && e.status === 404) return setGone(true);
    setOutcome(f, { tone: "error", text: e instanceof ApiError ? e.message : fallback });
  }

  /** A superseded validate must not leave its "Checking…" line behind (a save or reload may
   *  have replaced it with its own outcome, which stays). */
  function clearChecking(f: ProfileFile) {
    setOutcomes((all) => {
      const o = all[f];
      return o?.tone === "pending" && o.kind === "checking" ? { ...all, [f]: undefined } : all;
    });
  }

  async function validate(f: ProfileFile) {
    const s = files[f];
    if (!s.started || checked.current[f] === s.content) return;
    checked.current[f] = s.content;
    const mine = ++seq.current;
    setOutcome(f, { tone: "pending", text: "Checking…", kind: "checking" });
    try {
      const next = await validateProfileFile(name, f, s.content);
      if (mine !== seq.current) return clearChecking(f);
      setIssues(next);
      setOutcome(f, undefined);
    } catch (e) {
      if (mine !== seq.current) {
        checked.current[f] = undefined;
        return clearChecking(f);
      }
      checked.current[f] = undefined;
      failed(f, e, "Couldn't check this file. Saving still works.");
    }
  }

  function discard(f: ProfileFile) {
    const s = files[f];
    if (!isDirty(s)) return;
    undoDrafts.current[f] = undefined;
    setOutcome(f, undefined);
    if (isOptional(f) && s.baseHash === null) {
      // Never written: back to "Not created".
      patch(f, { started: false, content: "", saved: "", conflict: undefined });
      requestAnimationFrame(() => document.getElementById(`create-${f}`)?.focus());
      return;
    }
    patch(f, { content: s.saved, conflict: undefined });
    focusEditor(f);
  }

  async function save(f: ProfileFile, baseHash = files[f].baseHash) {
    const s = files[f];
    if (!isDirty(s) || isBusy(outcomes[f])) return;
    undoDrafts.current[f] = undefined;
    const mine = ++seq.current;
    patch(f, { conflict: undefined });
    setOutcome(f, { tone: "pending", text: "Saving…", kind: "saving" });
    try {
      const r = await writeProfileFile(name, f, s.content, baseHash);
      checked.current[f] = s.content;
      // The content may have been edited while the request was in flight.
      setFiles((all) => ({ ...all, [f]: { ...all[f], saved: s.content, baseHash: r.hash } }));
      if (mine === seq.current) setIssues(r.issues);
      setOutcome(f, {
        tone: "success",
        text: r.issues.some((i) => i.severity === "error")
          ? "Saved. Fix the errors before creating agents from this profile."
          : "Saved.",
      });
      // Overwrite removes the conflict block that held focus.
      if (baseHash !== s.baseHash) focusEditor(f);
      // The header (display name, runner, description) and the list read the saved config;
      // the editor itself was seeded once and keeps its own state.
      void qc.invalidateQueries({ queryKey: ["profiles"] });
      // The form reads these files: it reloads silently (it is clean, since this tab was editable).
      if (isConfigFile(f))
        void qc.invalidateQueries({
          queryKey: profileConfigQueryOptions(name).queryKey,
          exact: true,
        });
    } catch (e) {
      if (e instanceof ApiError && e.code === "changed_on_disk") {
        const h = e.body.currentHash;
        patch(f, { conflict: { currentHash: typeof h === "string" ? h : null } });
        setOutcome(f, undefined);
      } else failed(f, e, "Couldn't save this file. Try again.");
    }
  }

  function undoReload(f: ProfileFile) {
    const draft = undoDrafts.current[f];
    undoDrafts.current[f] = undefined;
    if (!draft) return;
    patch(f, draft);
    setOutcome(f, undefined);
    setUndone({ file: f });
  }

  async function reload(f: ProfileFile) {
    const draft = isDirty(latestFiles.current[f]) ? latestFiles.current[f] : undefined;
    setOutcome(f, { tone: "pending", text: "Reloading…", kind: "reloading" });
    try {
      const fresh = await qc.fetchQuery({ ...profileQueryOptions(name), staleTime: 0 });
      const s = initial(fresh)[f];
      // The disk's version starts the file over: no undo back into the discarded edits.
      states.delete(`${name}:${f}`);
      patch(f, { ...s, conflict: undefined });
      checked.current[f] = s.content;
      seq.current++;
      setIssues(fresh.issues);
      undoDrafts.current[f] = draft;
      setOutcome(f, draft ? { tone: "reloaded", undo: () => undoReload(f) } : undefined);
      focusEditor(f);
    } catch (e) {
      failed(f, e, "Couldn't reload this file. Try again.");
    }
  }

  // Issues change on a validate or save, not on a keystroke: split them up once per change.
  // Each file's editor markers come from here too, so its diagnostics array is stable between issues.
  const { errorCount, filesWithErrors, issuesByFile, diagsByFile } = useMemo(() => {
    const errors = issues.filter((i) => i.severity === "error");
    const issuesByFile = new Map(
      PROFILE_FILES.map((f) => [f, sortIssues(issues.filter((i) => i.file === f))]),
    );
    return {
      errorCount: errors.length,
      filesWithErrors: new Set(errors.map((i) => i.file)),
      issuesByFile,
      diagsByFile: new Map(
        PROFILE_FILES.map((f): [ProfileFile, Diag[]] => [
          f,
          (issuesByFile.get(f) ?? []).flatMap((i) =>
            i.line === undefined
              ? []
              : [{ line: i.line, column: i.column, message: i.message, severity: i.severity }],
          ),
        ]),
      ),
    };
  }, [issues]);

  if (gone) {
    return (
      <>
        <PageHeader
          title={profile.config?.displayName ?? name}
          documentTitle={`${profile.config?.displayName ?? name} · Library`}
          titleFromData
          meta={<HeaderName value={name} />}
        />
        <PageBody>
          <div className="grid max-w-xl gap-3">
            <p role="alert" className="text-sm">
              {goneMessage}
            </p>
            <div>
              <Button asChild>
                <Link to="/profiles">Back to profiles</Link>
              </Button>
            </div>
          </div>
        </PageBody>
      </>
    );
  }

  return (
    <>
      <ProfileHeader
        profile={profile}
        errorCount={errorCount}
        headingId={headingId}
        onDelete={setDeleteOpen}
      />
      <PageBody>
        <div
          ref={column}
          // The save bar hands focus back here when it leaves holding it.
          tabIndex={-1}
          className="grid grid-cols-[minmax(0,1fr)] gap-5 outline-none" // ui-contract:allow programmatic focus target, not interactive
        >
          <BackLink to="/profiles" label="Profiles" />
          {issues.length > 0 && (
            <IssuesBlock
              issues={issues}
              errorCount={errorCount}
              headingId={headingId}
              onJump={jumpTo}
            />
          )}
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as Tab)}
            // A container: the strip turns into the Select by its own width, so 200% text gets it too.
            className="@container min-w-0 gap-3"
          >
            {/* Below 40rem of its own width (a container query) the strip is the same tabs as a Select. Both render; CSS hides one. */}
            <TabSelect
              files={shownFiles}
              tab={tab}
              onTab={setTab}
              formDirty={formDirty}
              isDirty={(f) => isDirty(files[f])}
              hasErrors={(f) => filesWithErrors.has(f)}
            />
            <TabsList className="h-9! w-full justify-start gap-1 overflow-x-auto rounded-none border-b p-0 @max-[40rem]:hidden">
              <TabsTrigger
                value="config"
                className="h-full flex-none rounded-none px-2 text-[0.8125rem] font-normal text-muted-foreground data-[state=active]:text-foreground group-data-horizontal/tabs:after:bottom-0"
              >
                {PROFILE_TAB_COPY.tab}
                {formDirty && (
                  <>
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />
                    <span className="sr-only">(unsaved)</span>
                  </>
                )}
              </TabsTrigger>
              {/* The form's label is Geist; the file tabs are filenames, mono. A 1px rule sets them apart. */}
              <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 self-center bg-border" />
              {shownFiles.map((f) => (
                <TabsTrigger
                  key={f}
                  value={f}
                  className="h-full flex-none rounded-none px-2 font-mono text-[0.8125rem] font-normal text-muted-foreground data-[state=active]:text-foreground group-data-horizontal/tabs:after:bottom-0"
                >
                  {filesWithErrors.has(f) && (
                    <>
                      <IssueIcon severity="error" />
                      <span className="sr-only">(has errors)</span>
                    </>
                  )}
                  <span id={labelId(f)}>{f}</span>
                  {isDirty(files[f]) && (
                    <>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />
                      <span className="sr-only">(unsaved)</span>
                    </>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
            {/* Always mounted, hidden while a file tab shows (as on the agent page): an open MCP editor, a 400's issues
                and the outcome line survive a visit to mcp.json. */}
            <TabsContent value="config" forceMount hidden={tab !== "config"} className="min-w-0">
              <ProfileConfigTab
                name={name}
                data={cfg}
                loadError={configQ.isError}
                onRetry={refetchConfig}
                draft={d}
                lockedBy={lockedBy}
                onJump={jumpTo}
                onFilesChanged={onFilesChanged}
                active={tab === "config"}
              />
            </TabsContent>
            {shownFiles.map((f) => {
              const s = files[f];
              const mine = issuesByFile.get(f) ?? [];
              // The form holds a draft of this file: read-only until it is saved or discarded (R2).
              const locked = formDirty && isConfigFile(f);
              // Undo would make a dirty file next to a dirty form (R2): not offered while the form is dirty.
              const outcome = locked && outcomes[f]?.tone === "reloaded" ? undefined : outcomes[f];
              const busy = isBusy(outcome);
              const canSave = isDirty(s) && !busy;
              const save$ = () => void save(f);
              const warmHint = f === "profile.yaml" && s.started && warmDefault !== undefined;
              const surface = {
                file: f,
                readOnly: locked,
                onBlur: () => void validate(f),
                onSave: save$,
                labelledBy: labelId(f),
                fileKey: `${name}:${f}`,
                states,
                diagnostics: diagsByFile.get(f) ?? NO_DIAGS,
                textareaRef: attach(f),
                editorRef: attachEditor(f),
                scrollMarginBottom: footerHeight,
              };
              return (
                <TabsContent
                  key={f}
                  value={f}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3"
                >
                  {locked && (
                    <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
                      {PROFILE_TAB_COPY.formHasEdits}
                    </p>
                  )}
                  {!s.started ? (
                    <div className="grid justify-items-start gap-2 rounded-lg border border-dashed border-border p-4">
                      <p className="text-sm text-muted-foreground">Not created</p>
                      <Button
                        id={`create-${f}`}
                        variant="ghost"
                        aria-disabled={locked || undefined}
                        onClick={() => {
                          if (locked) return;
                          patch(f, { started: true, content: OPTIONAL_SEED[f] ?? "" });
                          wanted.current = { file: f, line: 1 };
                        }}
                      >
                        Create file
                      </Button>
                    </div>
                  ) : f === "AGENTS.md" ? (
                    <MarkdownEditor
                      value={s.content}
                      onChange={(v) => edit(f, v)}
                      id={`editor-${f}`}
                      view={mdView}
                      onViewChange={setMdView}
                      // Not a useCallback: MarkdownEditor isn't memoized, so a stable one saves nothing.
                      writeSurface={(w) => (
                        <div className={EMBEDDED}>
                          <FileSurface
                            {...surface}
                            value={w.value}
                            onChange={w.onChange}
                            describedBy={w.describedBy}
                          />
                        </div>
                      )}
                    />
                  ) : (
                    <FileSurface
                      {...surface}
                      value={s.content}
                      onChange={(v) => edit(f, v)}
                      describedBy={warmHint ? `editor-${f}-warm-hint` : undefined}
                    />
                  )}
                  {warmHint && (
                    <p
                      id={`editor-${f}-warm-hint`}
                      className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
                    >
                      <code className="font-mono">warm_window_minutes</code>:{" "}
                      <span>Omit to use the team default ({warmDefault} min).</span>
                    </p>
                  )}
                  {s.started && <IssueList issues={mine} showFile={false} />}
                  {s.conflict && (
                    <ConflictBlock
                      message="This file changed on disk since you opened it."
                      detail="Reload discards your edits and shows the file as it is on disk. Overwrite replaces the file on disk with your version."
                      detailId={`conflict-${f}`}
                    >
                      <Button
                        variant="ghost"
                        aria-describedby={`conflict-${f}`}
                        onClick={() => void reload(f)}
                      >
                        Reload
                      </Button>
                      <Button
                        variant="ghost"
                        aria-describedby={`conflict-${f}`}
                        onClick={() => void save(f, s.conflict?.currentHash ?? null)}
                      >
                        Overwrite
                      </Button>
                    </ConflictBlock>
                  )}
                  {s.started && (
                    // One save bar per file tab (DESIGN.md → Page forms), the same bar as Configuration's.
                    <SaveBar
                      active={tab === f}
                      dirty={isDirty(s)}
                      saving={outcome?.tone === "pending" && outcome.kind === "saving"}
                      consequence={
                        outcome?.tone === "pending" && outcome.kind !== "saving"
                          ? outcome.text
                          : undefined
                      }
                      outcome={barOutcome(outcome)}
                      outcomeKey={keyOf(outcome)}
                      canSave={canSave}
                      onSave={save$}
                      onDiscard={() => discard(f)}
                      returnFocus={column}
                      onHeight={setFooterHeight}
                    />
                  )}
                </TabsContent>
              );
            })}
          </Tabs>
        </div>
      </PageBody>
      <DeleteProfileDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        name={name}
        blockers={profile.spawnableBy}
        onDelete={async () => {
          try {
            await del.mutateAsync(name);
          } catch (e) {
            // Already gone: the goal is met.
            if (!(e instanceof ApiError && e.status === 404)) throw e;
          }
          leaving.current = true;
          await navigate({ to: "/profiles", state: deletedState(name) });
          forgetProfile(qc, name);
        }}
      />
    </>
  );
}

const NO_DIAGS: Diag[] = [];

// Inside MarkdownEditor's frame the surface drops its own frame (border, radius, focus ring).
const EMBEDDED =
  "[&>div>div:first-child]:rounded-none [&>div>div:first-child]:border-0 [&>div>div:first-child]:ring-0! [&>div>p]:px-3 [&>div>p]:pb-2";

/** If the textarea had been scrolled, scroll the editor's container by as much, so the text stays
 *  where it was on screen (the editor grows to its content; the textarea scrolled inside itself). */
function keepInPlace(el: HTMLElement | null, by: number) {
  if (!el || by <= 0) return;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) {
      p.scrollTop += by;
      return;
    }
  }
  window.scrollBy(0, by);
}

type SurfaceProps = Omit<CodeSurfaceProps, "id" | "label" | "language"> & { file: ProfileFile };

/** One profile file in the shared code surface, named and typed by its file. */
function FileSurface({ file, ...p }: SurfaceProps) {
  return <CodeSurface {...p} id={`editor-${file}`} label={file} language={LANGUAGE[file]} />;
}

/** The page header and the config line under it. Memoized: neither reads the files being edited,
 *  so typing doesn't re-render them. */
const ProfileHeader = memo(function ProfileHeader({
  profile,
  errorCount,
  headingId,
  onDelete,
}: {
  profile: ProfileDetail;
  errorCount: number;
  headingId: string;
  onDelete: (open: boolean) => void;
}) {
  const name = profile.name;
  // Preloads New agent (chunk and data, the profile detail included) on intent.
  const createIntent = useMemo(
    () => sheetIntent("new-agent", { kind: "new-agent", profile: name }),
    [name],
  );
  return (
    <>
      <PageHeader
        title={profile.config?.displayName ?? name}
        documentTitle={`${profile.config?.displayName ?? name} · Library`}
        titleFromData
        wrap="large-text"
        wrapActions
        meta={<HeaderName value={name} />}
        actions={
          <>
            {errorCount > 0 ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    aria-disabled="true"
                    aria-describedby={headingId}
                    onClick={(e) => e.preventDefault()}
                  >
                    <UserPlus aria-hidden="true" data-icon="inline-start" />
                    <span className="max-md:sr-only">Create agent</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Fix the errors first</TooltipContent>
              </Tooltip>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    onClick={() => openSheet({ kind: "new-agent", profile: name })}
                    {...createIntent}
                  >
                    <UserPlus aria-hidden="true" data-icon="inline-start" />
                    <span className="max-md:sr-only">Create agent</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Create agent</TooltipContent>
              </Tooltip>
            )}
            <ExportButton kind="profile" name={name} download={exportProfile} />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" onClick={() => onDelete(true)}>
                  <Trash2
                    aria-hidden="true"
                    data-icon="inline-start"
                    className="text-destructive"
                  />
                  <span className="max-md:sr-only">Delete…</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Delete profile</TooltipContent>
            </Tooltip>
          </>
        }
      />
      {(profile.config?.runner || profile.avatar.tooLarge) && (
        <div className="flex min-h-8 flex-wrap items-center gap-x-2 border-b px-4 py-1 text-[0.8125rem] text-muted-foreground md:px-6">
          {profile.config?.runner && <span>{runnerLabel(profile.config.runner)}</span>}
          {profile.config?.runner && profile.avatar.tooLarge && <span aria-hidden="true">·</span>}
          {profile.avatar.tooLarge && (
            <span className="flex items-center gap-1.5">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
              avatar.svg ignored: over 256 KB
            </span>
          )}
        </div>
      )}
    </>
  );
});

/** The profile-wide issue list. Memoized like the header: it changes on a validate or save. */
const IssuesBlock = memo(function IssuesBlock({
  issues,
  errorCount,
  headingId,
  onJump,
}: {
  issues: ProfileIssue[];
  errorCount: number;
  headingId: string;
  onJump: (file: ProfileIssue["file"], line: number) => void;
}) {
  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-2 rounded-lg border border-border bg-card p-3"
    >
      <h2 id={headingId} className="text-[0.8125rem] font-medium">
        {errorCount > 0 ? "This profile can't be used until the errors are fixed." : "Warnings"}
      </h2>
      <IssueList issues={issues} onJump={onJump} />
    </section>
  );
});

/** A file tab's outcome on its save bar. "Checking…" and "Reloading…" are the bar's consequence and "Saving…" its
 *  own pending Save, so a pending outcome is none here. */
function barOutcome(o: Outcome | undefined): SaveBarOutcome | undefined {
  if (!o || o.tone === "pending") return undefined;
  if (o.tone !== "reloaded")
    return o.tone === "success" ? { kind: "saved", text: o.text } : { kind: "error", text: o.text };
  return {
    kind: "note",
    text: "Reloaded from disk",
    action: (
      <Button type="button" variant="ghost" size="xs" onClick={o.undo}>
        Undo
      </Button>
    ),
  };
}

/** Below 40rem the tab strip is this Select: every tab, with its unsaved and error marks in the item's text. */
function TabSelect({
  files: shownFiles,
  tab,
  onTab,
  formDirty,
  isDirty,
  hasErrors,
}: {
  files: readonly ProfileFile[];
  tab: Tab;
  onTab(t: Tab): void;
  formDirty: boolean;
  isDirty(f: ProfileFile): boolean;
  hasErrors(f: ProfileFile): boolean;
}) {
  const marks = (dirty: boolean, errors: boolean) =>
    [errors && PROFILE_TAB_COPY.hasErrors, dirty && PROFILE_TAB_COPY.unsaved]
      .filter(Boolean)
      .join(", ");
  const label = (name: string, m: string) => (m ? `${name} (${m})` : name);
  return (
    <div className="@min-[40rem]:hidden">
      <Select value={tab} onValueChange={(v) => onTab(v as Tab)}>
        <SelectTrigger aria-label={PROFILE_TAB_COPY.tabPicker} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="config">
            {label(PROFILE_TAB_COPY.tab, marks(formDirty, false))}
          </SelectItem>
          {shownFiles.map((f) => (
            <SelectItem key={f} value={f} className="font-mono">
              {label(f, marks(isDirty(f), hasErrors(f)))}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
