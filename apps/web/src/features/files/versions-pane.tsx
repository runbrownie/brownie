import { ApiError, type FileVersion, type OpenFile } from "@brownie/shared";
import type { EditorState } from "@codemirror/state";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { CodeSurface } from "@/components/code-editor/code-surface";
import { ErrorLine } from "@/components/error-line";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { openFileQuery } from "@/features/files/api";
import { useChangedByName } from "@/features/files/changed-by";
import { DownloadButton } from "@/features/files/download-button";
import { FailureLine } from "@/features/files/failure-line";
import { FileStrip } from "@/features/files/file-strip";
import {
  filesUnavailable,
  lookAgain,
  projectClosed,
  RefusedChange,
} from "@/features/files/files-unavailable";
import { formatModified, formatSize } from "@/features/files/format";
import { afterRestore, readAgain, versionQuery, versionsQuery } from "@/features/files/history-api";
import { useHistoryView } from "@/features/files/history-view";
import { ImageFile } from "@/features/files/image-file";
import { isMarkdownPath, MarkdownFile } from "@/features/files/markdown-file";
import { Pane } from "@/features/files/pane";
import { PathStrip } from "@/features/files/path-strip";
import { nameOf } from "@/features/files/paths";
import { type FileHistory, useFileRoot } from "@/features/files/root";
import { useNarrow, useShort } from "@/features/files/use-drill";
import { VersionList } from "@/features/files/version-list";
import { MODAL_SELECTOR } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

/** Below this much pane, the list and the look take turns. */
const BESIDE_FROM_REM = 40;
/** Below this height, in the narrow layout, the pane scrolls as a whole. */
const SCROLLS_BELOW_REM = 24;
const NOT_KEPT = "That version isn't kept any more.";
const NONE_EARLIER = "No earlier versions. Each save from now on is kept.";
const FAILED = "Couldn't restore that version. Try again.";
const NO_DIAGNOSTICS: [] = [];
const NOOP = () => {};

const notKept = (e: unknown) => e instanceof ApiError && e.code === "version_not_found";
const changedMeanwhile = (e: unknown) => e instanceof ApiError && e.code === "version_conflict";

/** A refusal of the files or their project, which says why in its own words. */
const refusalOf = (e: unknown) => filesUnavailable(e) ?? projectClosed(e);

/** Why a restore failed, as a toast says it. */
function failureText(e: unknown): string {
  if (notKept(e)) return NOT_KEPT;
  const refused = refusalOf(e);
  if (refused) return visibleControls(`Couldn't restore that version. ${refused.message}`);
  if (changedMeanwhile(e)) return visibleControls((e as ApiError).message);
  return FAILED;
}

/** Why the Undo of a restore of `path` failed. What it would bring back has no name a person knows. */
const undoFailureText = (path: string, e: unknown) =>
  visibleControls(
    `Couldn't undo the restore of ${nameOf(path)}. ${refusalOf(e)?.message ?? "Open History to try again."}`,
  );

/** A restore of the version `id` that failed, and what says so. */
export type FailedRestore = { id: number; line: ReactNode };

/** Versions mode: the open file's strip, its versions, and a read-only look at the selected one. */
export function VersionsPane({
  path,
  file,
  drill,
  history,
  failed,
  onFailed,
  onRestored,
}: {
  path: string;
  /** The file as it is. */
  file: OpenFile;
  drill: boolean;
  history: FileHistory;
  /** Held by the page: it outlives this pane while the files can't be shown. */
  failed: FailedRestore | undefined;
  onFailed(failed: FailedRestore | undefined): void;
  /** A restore made here is about to show the file again. */
  onRestored(): void;
}) {
  const root = useFileRoot();
  const qc = useQueryClient();
  const { version, go } = useHistoryView();
  const body = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(body, BESIDE_FROM_REM);
  const pane = useRef<HTMLDivElement>(null);
  const scrolls = useShort(pane, SCROLLS_BELOW_REM) && narrow;
  const list = useQuery(versionsQuery(root, history, path));
  const versions = list.data;
  const [picked, setPicked] = useState(failed?.id);
  const [lapsed, setLapsed] = useState(false);

  const has = (id: number | undefined) => versions?.some((v) => v.id === id) === true;
  // The newest earlier one, once: a version that a later save adds doesn't move the selection.
  const selected = has(version)
    ? version
    : has(picked)
      ? picked
      : (versions?.[1]?.id ?? versions?.[0]?.id);
  if (versions && versions.length > 1 && !has(picked)) setPicked(selected);
  const shown = versions?.find((v) => v.id === selected);

  const lapse = () => {
    setLapsed(true);
    setPicked(undefined);
    void qc.invalidateQueries({ queryKey: versionsQuery(root, history, path).queryKey });
    go(path, { view: "versions" }, true);
  };
  const missing = version !== undefined && versions !== undefined && !has(version);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per version that the list, read now, doesn't have
  useEffect(() => {
    if (missing && !list.isFetching) lapse();
  }, [missing, list.isFetching]);

  const listError = list.error;
  useEffect(() => {
    if (listError) void lookAgain(qc, root, listError, openFileQuery(root, path).queryKey);
  }, [qc, root, path, listError]);

  const back = () => go(path, {});
  const leave = useRef(back);
  leave.current = back;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(MODAL_SELECTOR))
        return;
      leave.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const earlier = versions !== undefined && versions.length > 1;
  const looking = narrow && version !== undefined && has(version);
  const listShown = earlier && !looking;

  // The selected row on open and on the way back to the list; in the narrow look, the way back.
  const row = useRef<HTMLDivElement>(null);
  const toList = useRef<HTMLButtonElement>(null);
  const focused = useRef<"list" | "look">(undefined);
  // Opened with nothing earlier: a row that a later save adds doesn't take the focus.
  const openedEmpty = list.isFetchedAfterMount && versions !== undefined && !earlier;
  useEffect(() => {
    if (openedEmpty) focused.current = "list";
    const want = looking ? "look" : listShown ? "list" : undefined;
    if (!want || focused.current === want) return;
    focused.current = want;
    (want === "look" ? toList : row).current?.focus();
  });

  const pick = (id: number) => {
    if (id !== selected) onFailed(undefined);
    setPicked(id);
    setLapsed(false);
  };
  const lapsedLine = lapsed && (
    <p role="alert" className="shrink-0 py-2 text-[0.8125rem] text-muted-foreground">
      {NOT_KEPT}
    </p>
  );
  const look = shown && (
    <VersionLook
      // Each version has its own restore and its own failure line.
      key={shown.id}
      path={path}
      history={history}
      version={shown}
      current={shown.id === versions?.[0]?.id}
      narrow={narrow}
      scrolls={scrolls}
      failure={failed?.id === shown.id ? failed.line : undefined}
      onFailure={(line) => onFailed(line === undefined ? undefined : { id: shown.id, line })}
      toList={narrow ? toList : undefined}
      onToList={() => go(path, { view: "versions" })}
      onLapsed={lapse}
      onRestored={onRestored}
    />
  );

  return (
    <Pane ref={pane} scrolls={scrolls}>
      <PathStrip path={path} linkTarget={file.linkTarget} drill={drill} />
      <FileStrip
        name={nameOf(path)}
        path={path}
        size={file.size}
        modifiedAt={file.modifiedAt}
        download={root.rawPath(path, true)}
        runsCode={file.executable === true}
        onBack={back}
      />
      <div
        ref={body}
        className={`flex gap-4 border-t ${scrolls ? "flex-[1_0_auto]" : "min-h-0 flex-1"}`}
      >
        {versions === undefined ? (
          list.isError ? (
            <div className="py-3">
              <ErrorLine text="Couldn't load versions" onRetry={() => void list.refetch()} />
            </div>
          ) : (
            <StillRows narrow={narrow} />
          )
        ) : !earlier ? (
          <div className="py-3">
            {lapsedLine}
            <p className="text-[0.8125rem] text-muted-foreground">{NONE_EARLIER}</p>
          </div>
        ) : (
          <>
            {!looking && (
              <div className={`flex min-h-0 flex-col pb-2 ${narrow ? "flex-1" : "w-64 shrink-0"}`}>
                {lapsedLine}
                <VersionList
                  versions={versions}
                  selected={selected as number}
                  selectedRef={row}
                  onSelect={(id) => {
                    pick(id);
                    // Beside the list the look follows; in the narrow layout it waits to be opened.
                    if (!narrow) go(path, { view: "versions", version: id }, true);
                  }}
                  onOpen={(id) => {
                    pick(id);
                    go(path, { view: "versions", version: id }, !narrow);
                  }}
                />
              </div>
            )}
            {(!narrow || looking) && look}
          </>
        )}
      </div>
    </Pane>
  );
}

function StillRows({ narrow }: { narrow: boolean }) {
  return (
    <div
      role="status"
      aria-label="Loading versions"
      className={`grid content-start gap-2 py-3 ${narrow ? "flex-1" : "w-64 shrink-0"}`}
    >
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-12 rounded-md bg-muted" />
      ))}
    </div>
  );
}

function VersionLook({
  path,
  history,
  version,
  current,
  narrow,
  scrolls,
  failure,
  onFailure,
  toList,
  onToList,
  onLapsed,
  onRestored,
}: {
  path: string;
  history: FileHistory;
  version: FileVersion;
  /** The file as it is: nothing to restore. */
  current: boolean;
  narrow: boolean;
  /** The pane scrolls as a whole. */
  scrolls: boolean;
  failure: ReactNode;
  onFailure(line: ReactNode): void;
  toList: Ref<HTMLButtonElement> | undefined;
  onToList(): void;
  onLapsed(): void;
  onRestored(): void;
}) {
  const root = useFileRoot();
  const qc = useQueryClient();
  const { go } = useHistoryView();
  const by = useChangedByName(version.by, true);
  const when = formatModified(version.at, new Date());
  const facts = [
    when,
    `saved by ${by}`,
    ...(version.size === null ? [] : [formatSize(version.size)]),
  ].join(" · ");
  const content = useQuery(versionQuery(root, history, path, version.id));
  const lapsed = notKept(content.error);
  const lapse = useRef(onLapsed);
  lapse.current = onLapsed;
  useEffect(() => {
    if (lapsed) lapse.current();
  }, [lapsed]);

  const [restoring, setRestoring] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const heldId = useId();

  /** Reads again what can say why a restore failed, or what was there instead. */
  const lookAfter = (e: unknown) => {
    if (changedMeanwhile(e)) void readAgain(qc, root.key).read;
    else void lookAgain(qc, root, e, openFileQuery(root, path).queryKey);
  };

  async function restore() {
    if (restoring || history.held !== undefined) return;
    setRestoring(true);
    onFailure(undefined);
    try {
      const { before } = await history.restoreVersion(path, version.id);
      // The file is read again first, so that it comes back with the restored content.
      await afterRestore(qc, root, path);
      notify({
        text: `Restored the ${when} version`,
        undo: async () => {
          try {
            await history.restoreVersion(path, before);
          } catch (e) {
            lookAfter(e);
            // Said here, not by the toaster: nothing else says it, so it stays.
            return notify({
              text: undoFailureText(path, e),
              durationMs: Number.POSITIVE_INFINITY,
            });
          }
          await afterRestore(qc, root, path);
        },
      });
      if (!mounted.current) return;
      onRestored();
      // In place of the look, so that Back doesn't open it again.
      go(path, {}, true);
    } catch (e) {
      if (!notKept(e)) lookAfter(e);
      // The look that would say it is gone.
      if (!mounted.current)
        return notify({ text: failureText(e), durationMs: Number.POSITIVE_INFINITY });
      setRestoring(false);
      if (notKept(e)) return onLapsed();
      const refused = refusalOf(e);
      onFailure(
        refused ? (
          <RefusedChange what="Couldn't restore that version." error={refused} />
        ) : (
          failureText(e)
        ),
      );
    }
  }

  const action = !current && (
    <div
      className={
        narrow
          ? `grid shrink-0 gap-1 pt-2 ${scrolls ? "sticky bottom-0 bg-background" : ""}`
          : "ml-auto grid justify-items-end gap-1"
      }
    >
      {narrow && failure && <FailureLine>{failure}</FailureLine>}
      <Button
        // While it runs it looks the same under a pointer.
        className={cn("aria-busy:hover:bg-primary", narrow && "h-10")}
        aria-disabled={history.held !== undefined || restoring || undefined}
        aria-busy={restoring || undefined}
        aria-describedby={history.held !== undefined ? heldId : undefined}
        onClick={() => void restore()}
      >
        {restoring && <Spinner />}
        {restoring ? "Restoring…" : "Restore this version"}
      </Button>
      {history.held !== undefined && (
        <p id={heldId} className="text-[0.8125rem] text-muted-foreground">
          {history.held}
        </p>
      )}
    </div>
  );

  return (
    <section aria-label={`Version of ${when}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {toList && (
        <Button
          ref={toList}
          variant="ghost"
          size="sm"
          className="mt-1 self-start"
          onClick={onToList}
        >
          <ArrowLeft aria-hidden="true" />
          Versions
        </Button>
      )}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 py-2">
        {/* On a line of its own, so that the button under it stays where it is. */}
        {!narrow && !current && failure && (
          <FailureLine className="basis-full justify-end">{failure}</FailureLine>
        )}
        {/* Long names wrap here, so that the button stays beside them. */}
        <p className="min-w-0 flex-[1_1_12rem] text-[0.8125rem] [overflow-wrap:anywhere]">
          {facts}
        </p>
        {!narrow && action}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {content.data ? (
          <VersionContent path={path} history={history} id={version.id} file={content.data} />
        ) : content.isError && !lapsed ? (
          <ErrorLine text="Couldn't load this version." onRetry={() => void content.refetch()} />
        ) : null}
      </div>
      {narrow && action}
    </section>
  );
}

/** The viewers a read-only root has. The content is untrusted: text goes through CodeSurface or markdown. */
function VersionContent({
  path,
  history,
  id,
  file,
}: {
  path: string;
  history: FileHistory;
  id: number;
  file: OpenFile;
}) {
  const name = nameOf(path);
  const textId = useId();
  const states = useRef(new Map<string, EditorState>()).current;
  const { view } = file;
  const raw = history.rawVersionPath(path, id);
  if (view.kind === "image" || view.kind === "svg")
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <ImageFile path={path} raw={raw} name={name} plate={view.kind === "svg"} />
      </div>
    );
  if (view.kind !== "text")
    return (
      <div className="grid justify-items-start gap-3 py-3">
        <p className="text-sm text-muted-foreground">
          This version can't be shown here. Download it.
        </p>
        <DownloadButton path={history.rawVersionPath(path, id, true)}>
          Download this version
        </DownloadButton>
      </div>
    );
  const source = (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
      <span id={`${textId}-name`} className="sr-only">
        {visibleControls(name)}
      </span>
      <CodeSurface
        className="min-h-0 flex-1 [&_.cm-editor]:h-full [&_.cm-editor]:min-h-0"
        id={textId}
        label={visibleControls(name)}
        labelledBy={`${textId}-name`}
        language={{ fileName: name }}
        value={view.content}
        onChange={NOOP}
        fileKey={`${path}@${id}`}
        states={states}
        diagnostics={NO_DIAGNOSTICS}
        readOnly
        wrap
      />
    </div>
  );
  if (!isMarkdownPath(path)) return source;
  return (
    <MarkdownFile
      path={path}
      text={view.content}
      readOnly
      source={source}
      strip={(toggle) => <div className="shrink-0 pb-2">{toggle}</div>}
    />
  );
}
