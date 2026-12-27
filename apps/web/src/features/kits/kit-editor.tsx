import { ApiError, type KitDetail, type KitFile, type ProfileIssue } from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate } from "@tanstack/react-router";
import { Trash2 } from "lucide-react";
import { memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { BackLink } from "@/components/back-link";
import type { CodeEditorHandle } from "@/components/code-editor/code-editor";
import { focusTextareaLine } from "@/components/code-editor/code-surface";
import { IssueIcon } from "@/components/code-editor/issue-list";
import { ExportButton } from "@/components/export-import";
import { HeaderName, PageBody, PageHeader } from "@/components/page-header";
import { SaveBar } from "@/components/save-bar";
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
import { CONFIG_PAGE_COPY, CONFIG_PAGE_MSG } from "@/features/config/messages";
import {
  clearTransient,
  NO_PAGE_OUTCOME,
  toBarOutcome,
  usePageOutcome,
} from "@/features/config/page-outcome";
import { issueLine, RawFileTab } from "@/features/config/raw-file-tab";
import type { RawTarget } from "@/features/config/scope";
import {
  deletedKitState,
  exportKit,
  forgetKit,
  type KitCarriers,
  kitQueryOptions,
  useDeleteKit,
} from "./api";
import { KitCapabilities } from "./kit-capabilities";
import { KitDeleteDialog } from "./kit-delete-dialog";
import { type KitDraft, SLOT_OF, useKitDraft } from "./use-kit-draft";
import { type RowTarget, rowSelector, useRowArrival } from "./use-row-arrival";

const DEFAULT_KIT = "default";
const FILES: readonly KitFile[] = ["kit.yaml", "mcp.json"];
type Tab = "config" | KitFile;
const isKitFile = (v: unknown): v is KitFile => (FILES as readonly unknown[]).includes(v);
/** The file a field's doc path (`yaml.env`, `mcp.mcpServers…`) is written in. */
const FILE_OF_PART: Record<string, KitFile> = { yaml: "kit.yaml", mcp: "mcp.json" };

export const KIT_EDITOR_COPY = {
  gone: "This kit no longer exists on disk.",
  back: "Back to kits",
  delete: "Delete…",
  deleteTooltip: "Delete kit",
} as const;

const agentsPart = (n: number) =>
  n === 0
    ? "Reaches no agents."
    : n === 1
      ? "Reaches 1 agent; it restarts when idle."
      : `Reaches ${n} agents; they restart when idle.`;
const profilesPart = (n: number) =>
  n === 0
    ? ""
    : n === 1
      ? " 1 profile uses it (no restart)."
      : ` ${n} profiles use it (no restart).`;

/**
 * The kit editor's outcome line before Save (spec §13.0): who a save reaches. Archived agents don't run, so only live
 * carriers count; `default` reaches every agent.
 */
export function kitReach(name: string, carriers: KitCarriers): string {
  const live = carriers.agents.filter((a) => !a.archived).length;
  if (name === DEFAULT_KIT) return `Reaches all ${live} ${live === 1 ? "agent" : "agents"}.`;
  return agentsPart(live) + profilesPart(carriers.profiles.length);
}

/** Where a "Show in file" lands: the issue's file, else the field path's; its line, else where its path is. */
function rawTarget(at: RawTarget, files: KitDraft["state"]["files"]) {
  const [part, ...rest] = at.path?.split(".") ?? [];
  const fromPath = part ? FILE_OF_PART[part] : undefined;
  const file = isKitFile(at.file) ? at.file : (fromPath ?? "kit.yaml");
  const path = isKitFile(at.file) ? at.path : rest.join(".");
  const slot = SLOT_OF[file];
  return { file, line: issueLine(slot, files[slot], { line: at.line, path: path || undefined }) };
}

/**
 * A kit's page (spec §13.6): the header with Delete (none for `default`), then the Configuration tab and the
 * `kit.yaml` / `mcp.json` raw tabs over one draft of the files, and the page footer whose outcome line gives the blast
 * radius. `target` is a deep link's row (`?env=` / `?mcp=` / `?skill=`), tinted on arrival.
 */
export function KitEditor({ kit: initial, target }: { kit: KitDetail; target: RowTarget }) {
  const name = initial.name;
  const kit = useQuery(kitQueryOptions(name)).data ?? initial;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const draft = useKitDraft(kit);
  const { state, meta, actions } = draft;
  const selector = rowSelector(target);
  // Configuration first; a kit with errors opens on kit.yaml, the way to fix it, unless a link names a row.
  const [tab, setTab] = useState<Tab>(() =>
    !selector && kit.issues.some((i) => i.severity === "error") ? "kit.yaml" : "config",
  );
  const [formEpoch, setFormEpoch] = useState(0);
  const { outcome, outcomeKey, setOutcome } = usePageOutcome();
  const [footerHeight, setFooterHeight] = useState(0);
  const column = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const del = useDeleteKit();
  const leaving = useRef(false);
  const states = useState(() => new Map<string, EditorState>())[0];
  const editor = useRef<CodeEditorHandle | null>(null);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const pendingLine = useRef<number | undefined>(undefined);
  const tabsId = useId();
  const saveId = useId();
  const labelId = (f: KitFile) => `${tabsId}-${f}`;

  useRowArrival(tab === "config" ? selector : undefined);

  const dirty = state.dirty.size > 0;
  const dirtyFiles = useMemo(
    () => new Set(FILES.filter((f) => state.dirty.has(SLOT_OF[f]))),
    [state.dirty],
  );
  const errorFiles = useMemo(
    () => new Set(state.issues.filter((i) => i.severity === "error").map((i) => i.file)),
    [state.issues],
  );
  const fileIssues = useMemo(() => {
    const by: Record<KitFile, ProfileIssue[]> = { "kit.yaml": [], "mcp.json": [] };
    for (const i of state.issues) if (isKitFile(i.file)) by[i.file].push(i);
    return by;
  }, [state.issues]);

  useBlocker({
    shouldBlockFn: () => {
      if (leaving.current || !dirty) return false;
      return !window.confirm(CONFIG_PAGE_COPY.leaveConfirm);
    },
    enableBeforeUnload: () => dirty && !leaving.current,
  });

  // Every edit (a field, a raw tab) ends a "Saved." or "Discarded.".
  const formActions = useMemo(
    (): KitDraft["actions"] => ({
      ...actions,
      setFile: (f, next) => {
        setOutcome(clearTransient);
        actions.setFile(f, next);
      },
      setYaml: (update) => {
        setOutcome(clearTransient);
        actions.setYaml(update);
      },
    }),
    [actions, setOutcome],
  );

  const focusLine = useCallback((line: number) => {
    if (editor.current) return editor.current.focusLine(line);
    if (textarea.current) return focusTextareaLine(textarea.current, line);
    pendingLine.current = line;
  }, []);
  const attachEditor = useCallback((h: CodeEditorHandle | null) => {
    editor.current = h;
    const line = pendingLine.current;
    if (h && line !== undefined) {
      pendingLine.current = undefined;
      h.focusLine(line);
    }
  }, []);
  const attachTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textarea.current = el;
    const line = pendingLine.current;
    if (el && line !== undefined) {
      pendingLine.current = undefined;
      focusTextareaLine(el, line);
    }
  }, []);

  const { files } = state;
  // Read at click time, so onShowRaw (and the hidden form it feeds) stays the same across keystrokes.
  const filesRef = useRef(files);
  filesRef.current = files;
  const onShowRaw = useCallback((at: RawTarget) => {
    const t = rawTarget(at, filesRef.current);
    pendingLine.current = t.line;
    setTab(t.file);
  }, []);

  async function onSave() {
    if (meta.saving || !dirty) return;
    setOutcome(NO_PAGE_OUTCOME);
    try {
      const r = await actions.save();
      // Null: refused (the issues land on their fields and tabs) or stale (the stale line shows, from `meta`).
      setOutcome(
        r
          ? { kind: "saved", text: CONFIG_PAGE_MSG.saved }
          : { kind: "error", text: CONFIG_PAGE_MSG.hasErrors },
      );
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return setGone(true);
      setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntSave });
    }
  }

  function onDiscard() {
    setFormEpoch((n) => n + 1);
    if (!dirty) return;
    actions.discard();
    setOutcome({ kind: "discarded", text: CONFIG_PAGE_MSG.discarded });
  }

  /** The stale line's Reload: the files as they are now, my edits dropped (nothing is merged, spec §8.3). */
  async function onReload() {
    try {
      await actions.reload();
      setFormEpoch((n) => n + 1);
      setOutcome(NO_PAGE_OUTCOME);
      document.getElementById(saveId)?.focus();
    } catch {
      setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntReload });
    }
  }

  const barOutcome = toBarOutcome(outcome, {
    stale: meta.stale,
    onReload: () => void onReload(),
  });

  if (gone) {
    return (
      <>
        <PageHeader
          title={kit.displayName}
          documentTitle={`${kit.displayName} · Library`}
          titleFromData
          meta={<HeaderName value={name} />}
        />
        <PageBody>
          <div className="grid max-w-xl gap-3">
            <p role="alert" className="text-sm">
              {KIT_EDITOR_COPY.gone}
            </p>
            <div>
              <Button asChild>
                <Link to="/kits">{KIT_EDITOR_COPY.back}</Link>
              </Button>
            </div>
          </div>
        </PageBody>
      </>
    );
  }

  return (
    <>
      <KitHeader kit={kit} onDelete={setDeleteOpen} />
      <PageBody>
        <div
          ref={column}
          // The save bar hands focus back here when it leaves holding it.
          tabIndex={-1}
          className="grid max-w-[44rem] min-w-0 grid-cols-[minmax(0,1fr)] gap-6 outline-none" // ui-contract:allow programmatic focus target, not interactive
        >
          <BackLink to="/kits" label="Kits" />
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as Tab)}
            activationMode="manual"
            // A container: the strip turns into the Select by its own width, so 200% text gets it too.
            className="@container min-w-0 gap-4"
          >
            <TabSelect tab={tab} onTab={setTab} dirty={dirtyFiles} errorFiles={errorFiles} />
            <TabsList className="h-9! w-full justify-start gap-1 overflow-x-auto rounded-none border-b p-0 @max-[40rem]:hidden">
              <TabsTrigger value="config" className={TAB}>
                {CONFIG_PAGE_COPY.tabForm}
              </TabsTrigger>
              {/* The form's label is Geist; the file tabs are filenames, mono. A 1px rule sets them apart. */}
              <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 self-center bg-border" />
              {FILES.map((f) => (
                <TabsTrigger key={f} value={f} className={`${TAB} font-mono`}>
                  {errorFiles.has(f) ? (
                    <>
                      <IssueIcon severity="error" />
                      <span className="sr-only">(has errors)</span>
                    </>
                  ) : null}
                  <span id={labelId(f)}>{f}</span>
                  {dirtyFiles.has(f) ? (
                    <>
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />
                      <span className="sr-only">(unsaved)</span>
                    </>
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
            {/* Always mounted, hidden while a file tab shows, so an open MCP editor survives a visit to a file. */}
            <TabsContent value="config" forceMount hidden={tab !== "config"} className="min-w-0">
              <KitCapabilities
                key={formEpoch}
                name={name}
                state={state}
                actions={formActions}
                meta={meta}
                onShowRaw={onShowRaw}
              />
            </TabsContent>
            {FILES.map((f) => (
              <TabsContent key={f} value={f} className="min-w-0">
                <RawFileTab
                  agentRef={`kit:${name}`}
                  file={SLOT_OF[f]}
                  label={f}
                  labelledBy={labelId(f)}
                  text={files[SLOT_OF[f]]}
                  onTextChange={(text) => formActions.setFile(SLOT_OF[f], () => text)}
                  issues={fileIssues[f]}
                  onJump={focusLine}
                  states={states}
                  editorRef={attachEditor}
                  textareaRef={attachTextarea}
                  readOnly={false}
                  onSave={() => void onSave()}
                  scrollMarginBottom={footerHeight}
                />
              </TabsContent>
            ))}
          </Tabs>
          <SaveBar
            dirty={dirty}
            saving={meta.saving}
            // Who a save reaches, before Save (spec §13.0): a plain note, not a confirm.
            consequence={dirty ? kitReach(name, kit.carriers) : undefined}
            outcome={barOutcome}
            outcomeKey={outcomeKey}
            canSave={dirty}
            onSave={() => void onSave()}
            onDiscard={onDiscard}
            returnFocus={column}
            width="max-w-[44rem]"
            onHeight={setFooterHeight}
            saveId={saveId}
          />
        </div>
      </PageBody>
      {name === DEFAULT_KIT ? null : (
        <KitDeleteDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          name={name}
          carriers={kit.carriers}
          onDelete={async () => {
            try {
              await del.mutateAsync(name);
            } catch (e) {
              // Already gone: the goal is met.
              if (!(e instanceof ApiError && e.status === 404)) throw e;
            }
            leaving.current = true;
            await navigate({ to: "/kits", state: deletedKitState(name) });
            forgetKit(qc, name);
          }}
        />
      )}
    </>
  );
}

const TAB =
  "h-full flex-none rounded-none px-2 text-[0.8125rem] font-normal text-muted-foreground data-[state=active]:text-foreground group-data-horizontal/tabs:after:bottom-0";

/** The page header and the folder line under it. Memoized: neither reads the files being edited. `default` has no
 *  Delete (it is always included). */
const KitHeader = memo(function KitHeader({
  kit,
  onDelete,
}: {
  kit: KitDetail;
  onDelete: (open: boolean) => void;
}) {
  return (
    <PageHeader
      title={kit.displayName}
      documentTitle={`${kit.displayName} · Library`}
      titleFromData
      meta={<HeaderName value={kit.name} />}
      actions={
        // `default` is on every server, so it has neither Export nor Delete.
        kit.name === DEFAULT_KIT ? undefined : (
          <>
            <ExportButton kind="kit" name={kit.name} download={exportKit} />
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" onClick={() => onDelete(true)}>
                  <Trash2
                    aria-hidden="true"
                    data-icon="inline-start"
                    className="text-destructive"
                  />
                  <span className="max-md:sr-only">{KIT_EDITOR_COPY.delete}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>{KIT_EDITOR_COPY.deleteTooltip}</TooltipContent>
            </Tooltip>
          </>
        )
      }
    />
  );
});

/** Below 40rem the tab strip is this Select: every tab, with its unsaved and error marks in the item's text. */
function TabSelect({
  tab,
  onTab,
  dirty,
  errorFiles,
}: {
  tab: Tab;
  onTab(t: Tab): void;
  dirty: ReadonlySet<KitFile>;
  errorFiles: ReadonlySet<string>;
}) {
  const label = (f: KitFile) => {
    const marks = [
      errorFiles.has(f) && CONFIG_PAGE_COPY.hasErrors,
      dirty.has(f) && CONFIG_PAGE_COPY.unsaved,
    ]
      .filter(Boolean)
      .join(", ");
    return marks ? `${f} (${marks})` : f;
  };
  return (
    <div className="@min-[40rem]:hidden">
      <Select value={tab} onValueChange={(v) => onTab(v as Tab)}>
        <SelectTrigger aria-label={CONFIG_PAGE_COPY.tabPicker} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="config">{CONFIG_PAGE_COPY.tabForm}</SelectItem>
          {FILES.map((f) => (
            <SelectItem key={f} value={f} className="font-mono">
              {label(f)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
