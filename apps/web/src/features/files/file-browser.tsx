import { ApiError, type OpenFile as Opened } from "@brownie/shared";
import {
  type UseQueryResult,
  useIsFetching,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type Ref,
  type RefObject,
  use,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Diag } from "@/components/code-editor/code-editor-setup";
import { inToaster } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { folderQuery, openFileQuery } from "@/features/files/api";
import { BrokenLink } from "@/features/files/broken-link";
import { ChangesProvider, useChanges } from "@/features/files/changes";
import { DeletedFiles, DeletedRowsKept, FailedRestores } from "@/features/files/deleted-files";
import { DropZone } from "@/features/files/drop-zone";
import { EditableTextFile, type TextView } from "@/features/files/editable-text-file";
import { FailureLine } from "@/features/files/failure-line";
import { FileTree } from "@/features/files/file-tree";
import {
  CHECK_AGAIN_MS,
  FilesBack,
  FilesUnavailable,
  filesUnavailable,
  serverAnswered,
} from "@/features/files/files-unavailable";
import { FolderListing } from "@/features/files/folder-listing";
import { EveryoneNote } from "@/features/files/generated-note";
import {
  DELETED_FROM_EMPTY,
  DELETED_FROM_MENU,
  DeletedFromContext,
  useHistoryView,
} from "@/features/files/history-view";
import { NewFolderRow } from "@/features/files/new-folder-row";
import { OpenFile } from "@/features/files/open-file";
import {
  CREDENTIAL_NEVER_SHOWN,
  CredentialProtected,
  NothingHere,
  OnlyTheAgent,
  OpenError,
  PaneSkeleton,
  TreeSkeleton,
} from "@/features/files/page-states";
import { Pane, PaneScroll } from "@/features/files/pane";
import { PathStrip } from "@/features/files/path-strip";
import { nameOf, parentOf } from "@/features/files/paths";
import { PendingRows } from "@/features/files/pending-rows";
import { ReadOnlyTextFile } from "@/features/files/read-only-text-file";
import { RefreshButton } from "@/features/files/refresh-button";
import { type EditableRoot, useFileRoot } from "@/features/files/root";
import { useDrill } from "@/features/files/use-drill";
import { useDrillFocus } from "@/features/files/use-drill-focus";
import { useFileDraft } from "@/features/files/use-file-draft";
import { type FailedRestore, VersionsPane } from "@/features/files/versions-pane";

/** The latest text a path showed: while a draft is held, the disk's later answers don't unmount its editor. */
type Shown = { path: string; file: Opened; view: TextView };

/** A path the viewer shows as Source only (an unusable SKILL.md), with the diagnostics to show on it. */
type ForceSource = { path: string; diagnostics: readonly Diag[] };

type Gone = {
  when(error: unknown): boolean;
  /** The page knows it already: no file is asked for. */
  now?: boolean;
  render: ReactNode;
  /** The gone block carries its own way back: the lead (facts, a back link) isn't shown above it. */
  hideLead?: boolean;
};

/** What the editable pane holds: edits, or only the text that Discard or Reload replaced: `offered` while the save
 *  bar's line has its Undo, `undo` once that line has left. */
type Held = "nothing" | "undo" | "offered" | "edits";

/** Text that would be lost with its editor. */
const holdsText = (held: Held) => held === "edits" || held === "offered";

/** The editable pane tells the browser what it holds: a gone root doesn't replace that, and files that can't be shown
 *  don't replace edits or an Undo on offer. */
const HeldDraftContext = createContext<(path: string, held: Held) => void>(() => {});

/** What the root's folder shows while it holds nothing: set by the page, read by the folder pane. */
const EmptyRootContext = createContext<ReactNode>(null);

/** A root's browser: the tree and the pane for the open path, its header and lead supplied by the page.
 *  Text is editable when the root can save, read-only otherwise. */
export function FileBrowser({
  path,
  header,
  lead,
  overview,
  treeFooter,
  emptyRoot,
  gone,
  closed,
  forceSource,
  area,
  aside,
}: {
  path: string;
  /** The page's header row(s) above the body (PageHeader with its actions slot). */
  header: (refresh: ReactNode | null) => ReactNode;
  /** Above the tree and pane (BackToAgent; the skill facts). */
  lead?: ReactNode;
  /** Shown at path "" in place of the root folder's listing (the skill Overview). */
  overview?: ReactNode;
  /** A muted note ending the tree. */
  treeFooter?: ReactNode;
  /** Shown in place of the root folder's listing while it holds nothing (an invitation to upload). */
  emptyRoot?: ReactNode;
  /** Replaces the body when the root itself is gone (WorkspaceDeleted, SkillGone). */
  gone?: Gone;
  /** Given while the root's files are being deleted: no file is asked for, and this is shown in place of the tree and
   *  the files (null: nothing). Unsaved text stays in its editor. */
  closed?: ReactNode;
  /** Read-only roots: a path shown as Source only, with diagnostics. */
  forceSource?: ForceSource;
  /** The box that holds the files and `aside`, and the page's side padding. */
  area?: Ref<HTMLDivElement>;
  /** Beside the files (a project's details), while the root exists. */
  aside?: ReactNode;
}) {
  const root = useFileRoot();
  const shut = closed !== undefined || gone?.now === true;
  const file = useQuery({
    ...openFileQuery(root, path),
    enabled: !shut,
    // Only while the page is visible: the query also runs whenever it becomes visible again.
    refetchInterval: (q) => (filesUnavailable(q.state.error) ? CHECK_AGAIN_MS : false),
  });
  const unreachable = useUnavailable(path, file);
  const unavailable = shut ? undefined : unreachable;
  const body = useRef<HTMLDivElement>(null);
  const drill = useDrill(body);
  useDrillFocus(body, path, drill);
  // With the path it is about: on the render where the path changes, this is still the last editor's.
  const [report, setReport] = useState<{ path: string; held: Held }>({ path, held: "nothing" });
  const setHeld = useCallback((path: string, held: Held) => setReport({ path, held }), []);
  const held = report.held;
  const editing = held === "edits" && report.path === path;
  // The tree skeleton is for the first load only: after that the tree stays mounted, keeping its expanded folders.
  const [treeSeen, setTreeSeen] = useState(false);
  if (!treeSeen && !file.isPending) setTreeSeen(true);
  const keepsText = holdsText(held);
  const isGone = gone?.now
    ? !keepsText
    : file.isError && gone?.when(file.error) === true && held === "nothing";
  const blocked = unavailable !== undefined && !keepsText;
  const folder = file.data?.view.kind === "folder" ? path : parentOf(path);
  const { view, go } = useHistoryView();
  const asked = root.history !== undefined && view === "versions";
  const hasVersions =
    file.data !== undefined &&
    !file.isError &&
    file.data.view.kind !== "folder" &&
    file.data.readOnly === undefined;
  const versions = asked && !shut && hasVersions && !editing;
  // Unsaved text stays in its editor: the address forgets the versions, so a save doesn't open them.
  useEffect(() => {
    if (asked && editing) go(path, {}, true);
  }, [asked, editing, go, path]);
  const restored = useVersionsFocus(body, path, versions);
  // Kept through a block, and until the versions of this file are left.
  const here = JSON.stringify([root.key, path]);
  const [failure, setFailure] = useState<{ here: string; failed: FailedRestore }>();
  const keepsFailure = asked && !isGone && failure?.here === here;
  if (failure && !keepsFailure) setFailure(undefined);
  const failed = keepsFailure ? failure.failed : undefined;
  // Unsaved text was asked about on the way here: see the editor's leave guard.
  const deleted = root.history !== undefined && view === "deleted" && !shut;
  const naming = useNameFocus(body, path, view === "deleted");
  const deletedFrom = useDeletedFocus(path, deleted, naming);
  const left = (
    <>
      <ChangesLeft folder={folder} />
      <FailedRestores />
      {failed && <FailureLine>{failed.line}</FailureLine>}
    </>
  );
  return (
    <ChangesProvider folder={folder} openPath={path} canAdd={!unavailable}>
      <DeletedFromContext value={deletedFrom}>
        <EmptyRootContext value={emptyRoot}>
          {/* As the Inbox: the page is one screen tall, so the tree and the pane each scroll inside it and the header stays put. */}
          <div className="flex h-svh min-h-0 flex-col">
            {header(isGone || root.pinned ? null : <RefreshButton />)}
            <div ref={area} className="flex min-h-0 flex-1 px-4 md:px-6">
              <div
                ref={body}
                className="@container flex min-h-0 min-w-0 flex-1 flex-col gap-3 pt-6 pb-[calc(1rem+var(--safe-bottom))]"
              >
                {isGone && gone?.hideLead ? null : lead}
                {isGone ? (
                  gone?.render
                ) : closed !== undefined && !keepsText ? (
                  <>
                    {left}
                    {closed}
                  </>
                ) : blocked ? (
                  <FilesUnavailable
                    error={unavailable}
                    replaces={body}
                    onRetry={() => file.refetch()}
                  >
                    {left}
                  </FilesUnavailable>
                ) : (
                  <div className="flex min-h-0 flex-1 gap-4">
                    {!drill &&
                      !shut &&
                      (!treeSeen ? (
                        <TreeSkeleton />
                      ) : (
                        <TreeColumn
                          openPath={path}
                          leadsWithRoot={overview !== undefined}
                          footer={treeFooter}
                        />
                      ))}
                    <HeldDraftContext value={setHeld}>
                      {deleted && root.history ? (
                        <DeletedFiles path={path} history={root.history} />
                      ) : versions && root.history && file.data ? (
                        <VersionsPane
                          key={path}
                          path={path}
                          file={file.data}
                          drill={drill}
                          history={root.history}
                          failed={failed}
                          onFailed={(f) => setFailure(f && { here, failed: f })}
                          onRestored={restored}
                        />
                      ) : root.save ? (
                        <EditablePane
                          root={root as EditableRoot}
                          path={path}
                          file={file}
                          drill={drill}
                          overview={overview}
                          footer={treeFooter}
                          gone={gone}
                          shut={shut}
                        />
                      ) : (
                        <ViewerPane
                          path={path}
                          file={file}
                          drill={drill}
                          overview={overview}
                          footer={treeFooter}
                          gone={gone}
                          forceSource={forceSource}
                        />
                      )}
                    </HeldDraftContext>
                  </div>
                )}
                {root.history && view === "deleted" && !isGone && (
                  <DeletedRowsKept key={root.key.join("/")} />
                )}
                <FilesBack
                  blocked={blocked}
                  back={!blocked && !isGone && !shut && !file.isPending}
                  answered={serverAnswered(file)}
                  path={path}
                  body={body}
                />
              </div>
              {!isGone && aside}
            </div>
          </div>
        </EmptyRootContext>
      </DeletedFromContext>
    </ChangesProvider>
  );
}

/** Where the focus goes once versions mode is left on the same file: to History, or after a restore to the file's name.
 *  Only if it was left on the page's body. Returns what a restore calls. */
function useVersionsFocus(body: RefObject<HTMLElement | null>, path: string, shown: boolean) {
  const before = useRef({ path, shown });
  const restored = useRef(false);
  const wanted = useRef<string>(undefined);
  useEffect(() => {
    const was = before.current;
    before.current = { path, shown };
    if (was.path !== path || shown) wanted.current = undefined;
    else if (was.shown) wanted.current = restored.current ? "h2[tabindex='-1']" : "[data-history]";
    if (!shown) restored.current = false;
    if (!wanted.current) return;
    const lost = !document.activeElement || document.activeElement === document.body;
    const target = body.current?.querySelector<HTMLElement>(wanted.current);
    if (!lost) wanted.current = undefined;
    else if (target) {
      wanted.current = undefined;
      target.focus();
    }
  });
  return useCallback(() => {
    restored.current = true;
  }, []);
}

/** The name of what a restore's Open has opened takes the focus once it shows, unless the focus is somewhere by then:
 *  what was pressed is gone with its toast or its row. Returns whether this path was opened that way. */
function useNameFocus(body: RefObject<HTMLElement | null>, path: string, deleted: boolean) {
  const { state, href } = useLocation();
  const asked = state.filesFocusName === path;
  const visit = `${state.key ?? ""} ${href}`;
  const done = useRef<string>(undefined);
  useEffect(() => {
    if (!asked || deleted || done.current === visit) return;
    const at = document.activeElement;
    if (at && at !== document.body && !inToaster(at)) {
      done.current = visit;
      return;
    }
    const name = body.current?.querySelector<HTMLElement>("h2[tabindex='-1']");
    if (!name) return;
    done.current = visit;
    name.focus();
  });
  return asked;
}

/** Once the deleted files are left on the same path, the focus goes back to what opened them, if it was left on the
 *  page's body. Returns where the opener is noted. */
function useDeletedFocus(path: string, shown: boolean, naming: boolean) {
  const root = useFileRoot();
  const qc = useQueryClient();
  const from = useRef(DELETED_FROM_MENU);
  const before = useRef({ path, shown });
  const wanted = useRef<string>(undefined);
  useEffect(() => {
    const was = before.current;
    before.current = { path, shown };
    if (was.path !== path || shown || naming) wanted.current = undefined;
    else if (was.shown) wanted.current = from.current;
    if (!shown && was.shown) from.current = DELETED_FROM_MENU;
    if (!wanted.current) return;
    if (document.activeElement && document.activeElement !== document.body) {
      wanted.current = undefined;
      return;
    }
    let target = document.querySelector<HTMLElement>(wanted.current);
    // The empty root's button is gone once the root holds something.
    const top = qc.getQueryData(folderQuery(root, "").queryKey);
    if (!target && wanted.current === DELETED_FROM_EMPTY && top && top.total > 0)
      target = document.querySelector<HTMLElement>(DELETED_FROM_MENU);
    if (!target) return;
    wanted.current = undefined;
    target.focus();
  });
  return from;
}

/** Why none of the root's files can be shown, by the page's own query: kept while that query runs again, until it
 *  answers something else. A folder that couldn't be listed for this reason makes the page look again, and the other
 *  way round; so does a folder listed while the page still says it. Once the files are back, such folders are read
 *  again. */
function useUnavailable(path: string, file: UseQueryResult<Opened>) {
  const root = useFileRoot();
  const qc = useQueryClient();
  const [kept, setKept] = useState<ApiError>();
  const error = filesUnavailable(file.error) ?? (file.isPending ? kept : undefined);
  if (error !== kept) setKept(error);
  useEffect(
    () =>
      qc.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.query.state.fetchStatus !== "idle") return;
        const { query } = event;
        const failed = filesUnavailable(query.state.error) !== undefined;
        if (!failed && event.action.type !== "success") return;
        const list = [...root.key, "list"];
        if (!list.every((part, i) => query.queryKey[i] === part)) return;
        const page = qc.getQueryState(openFileQuery(root, path).queryKey);
        // Only when the listing and the page disagree.
        if (failed === (filesUnavailable(page?.error) !== undefined)) return;
        void qc.refetchQueries(
          { queryKey: openFileQuery(root, path).queryKey, exact: true, type: "active" },
          { cancelRefetch: false },
        );
      }),
    [qc, root, path],
  );
  const off = error !== undefined;
  useEffect(() => {
    if (!off) return;
    const lists = { queryKey: [...root.key, "list"], type: "active" } as const;
    // A tree still beside held edits says so too.
    void qc.refetchQueries(lists);
    return () =>
      void qc.refetchQueries({
        ...lists,
        predicate: (q) => filesUnavailable(q.state.error) !== undefined,
      });
  }, [off, qc, root]);
  return error;
}

/** Above the block: the uploads into the folder, and a new folder's name that was refused. */
function ChangesLeft({ folder }: { folder: string }) {
  const naming = useChanges()?.state.naming;
  return (
    <>
      {naming?.error && <NewFolderRow />}
      <PendingRows folder={folder} />
    </>
  );
}

type PaneProps = {
  path: string;
  file: UseQueryResult<Opened>;
  drill: boolean;
  overview: ReactNode;
  /** The note ending a root listing (a skill's "Showing 2,000 of N files"). */
  footer: ReactNode;
  gone: Gone | undefined;
};

/** A root that can't be saved: a text answer shows straight from the query. */
function ViewerPane({
  path,
  file,
  drill,
  overview,
  footer,
  gone,
  forceSource,
}: PaneProps & { forceSource: ForceSource | undefined }) {
  const view = file.data?.view;
  if (file.data && view?.kind === "text" && file.data.readOnly !== "credential") {
    return (
      <ReadOnlyTextFile
        path={path}
        file={file.data}
        view={view}
        drill={drill}
        forceSource={forceSource?.path === path ? forceSource : undefined}
      />
    );
  }
  return (
    <QueryPane
      path={path}
      file={file}
      drill={drill}
      overview={overview}
      footer={footer}
      gone={gone}
    />
  );
}

/** Once a path has shown a text, its editor stays through any later answer of the disk (gone, another kind,
 *  an error) while it holds edits; `QueryPane` shows otherwise. */
function EditablePane({
  root,
  path,
  file,
  drill,
  overview,
  footer,
  gone,
  shut,
}: PaneProps & { root: EditableRoot; shut: boolean }) {
  const [shown, setShown] = useState<Shown>();
  const view = file.data?.view;
  // What a link into Everyone opens is read-only: no draft starts from it.
  const linked = file.data?.readOnly === "link";
  // Nor from an archived project's file.
  const archived = root.readOnly === "archived";
  // The freshest text of this path: a draft seeded on a return to a path never starts from an older answer.
  const fresh =
    file.data && !linked && !archived && view?.kind === "text"
      ? { path, file: file.data, view }
      : undefined;
  if (fresh && (shown?.path !== path || shown.view !== fresh.view)) setShown(fresh);
  const protectedFile = file.data?.readOnly === "credential";
  const text = protectedFile ? undefined : (fresh ?? (shown?.path === path ? shown : undefined));
  const away = archived || filesUnavailable(file.error) !== undefined;
  const d = useFileDraft(root, path, text?.view, away);
  const held: Held = d.dirty ? "edits" : d.offersUndo ? "offered" : d.hasUndo ? "undo" : "nothing";
  // Mirrored up by effect, not derived in FileBrowser: the draft hook needs root.save, so only this pane can call it.
  const setHeld = useContext(HeldDraftContext);
  useEffect(() => {
    setHeld(path, held);
    return () => setHeld(path, "nothing");
  }, [path, held, setHeld]);
  const rest = (
    <QueryPane
      path={path}
      file={file}
      drill={drill}
      overview={overview}
      footer={footer}
      gone={gone}
    />
  );
  const readOnly = archived && !holdsText(held);
  // It is read-only until a restore, and the editor then starts from the disk's text.
  if (readOnly && shown) setShown(undefined);
  // Brownie rewrites a generated file: it is shown, never edited, and holds no draft. A file in Everyone and an
  // archived project's are shown the same way; edits made before the path became a link, or before the archive, stay in
  // their editor.
  if (
    file.data &&
    (file.data.readOnly === "generated" ||
      (((linked && held === "nothing") || (readOnly && !protectedFile)) && !file.isError)) &&
    view?.kind === "text"
  ) {
    return <ReadOnlyTextFile path={path} file={file.data} view={view} drill={drill} />;
  }
  return text && !readOnly ? (
    <EditableTextFile
      path={path}
      text={text}
      query={file}
      d={d}
      drill={drill}
      shut={shut}
      fallback={rest}
    />
  ) : (
    rest
  );
}

const errorCode = (e: unknown) => (e instanceof ApiError ? e.code : undefined);

/** What the open-file query's current answer shows, for everything but a text. Knows no root's kind. */
function QueryPane({ path, file, drill, overview, footer, gone }: PaneProps) {
  if (file.isPending) return <PaneSkeleton />;
  // The browser's block is about to take this pane's place.
  if (filesUnavailable(file.error)) return null;
  if (file.isError && errorCode(file.error) === "link_outside" && !gone?.when(file.error)) {
    return <RefusedLink path={path} drill={drill} />;
  }
  if (file.isError) {
    return (
      <Pane>
        <PathStrip path={path} drill={drill} />
        {gone?.when(file.error) ? (
          gone.render
        ) : errorCode(file.error) === "path_not_found" ? (
          <Missing path={path} />
        ) : errorCode(file.error) === "credential_protected" ? (
          <CredentialProtected name={nameOf(path)} message={file.error.message} />
        ) : (
          <OpenError
            name={nameOf(path)}
            message={file.error.message}
            onRetry={() => void file.refetch()}
          />
        )}
      </Pane>
    );
  }
  const { view } = file.data;
  if (file.data.readOnly === "credential") {
    return (
      <Pane>
        <PathStrip path={path} drill={drill} />
        <CredentialProtected
          name={nameOf(path)}
          message={CREDENTIAL_NEVER_SHOWN}
          facts={{ size: file.data.size, modifiedAt: file.data.modifiedAt }}
        />
      </Pane>
    );
  }
  if (view.kind === "folder") {
    if (path === "" && overview !== undefined) {
      return (
        <Pane>
          <PaneScroll>
            {overview}
            {/* The tree is out of sight in the drill layout: the root's folder is listed below the Overview. */}
            {drill && <RootListing footer={footer} />}
          </PaneScroll>
        </Pane>
      );
    }
    return <FolderPane key={path} path={path} drill={drill} footer={footer} />;
  }
  if (view.kind === "text") return null;
  return (
    <Pane key={path}>
      <PathStrip path={path} linkTarget={file.data.linkTarget} drill={drill} />
      <PaneScroll>
        <OpenFile path={path} file={file.data} view={view} />
      </PaneScroll>
    </Pane>
  );
}

/** A link the browser doesn't follow, with its target when the parent's listing has one. */
function RefusedLink({ path, drill }: { path: string; drill: boolean }) {
  const root = useFileRoot();
  const parent = useQuery({ ...folderQuery(root, parentOf(path)), retry: false });
  const target = parent.data?.entries.find((e) => e.name === nameOf(path))?.linkTarget;
  return (
    <Pane>
      <PathStrip path={path} linkTarget={target} drill={drill} />
      <OnlyTheAgent name={nameOf(path)} />
    </Pane>
  );
}

/** The open-file query 404s for a broken link: the parent's listing says whether this name is one. */
function Missing({ path }: { path: string }) {
  const root = useFileRoot();
  const parent = useQuery({ ...folderQuery(root, parentOf(path)), retry: false });
  const hit = parent.data?.entries.find((e) => e.name === nameOf(path));
  if (parent.isPending) return <PaneSkeleton />;
  if (hit?.kind === "broken") return <BrokenLink target={hit.linkTarget ?? ""} />;
  return <NothingHere path={path} parentExists={parent.isSuccess} />;
}

/** The root folder's own listing, under the Overview where no tree lists it. */
function RootListing({ footer }: { footer: ReactNode }) {
  const root = useFileRoot();
  const list = useQuery(folderQuery(root, ""));
  return (
    <section className="max-w-3xl border-t pt-4 pb-4">
      <h2 className="mb-2 font-heading text-base leading-5 font-semibold tracking-[-0.01em]">
        Files
      </h2>
      {list.isPending ? (
        <PaneSkeleton />
      ) : list.isError ? (
        <OpenError name="" message={list.error.message} onRetry={() => void list.refetch()} />
      ) : (
        <FolderListing listing={list.data} now={new Date(list.dataUpdatedAt)} />
      )}
      {footer && <p className="px-2 pt-1 text-[0.8125rem] text-muted-foreground">{footer}</p>}
    </section>
  );
}

/** The tree, except while a root with an invitation for its empty state holds nothing: a tree saying only "Empty" beside
 *  that invitation says it twice. It comes with the first file. */
function TreeColumn(props: ComponentProps<typeof FileTree>) {
  const root = useFileRoot();
  const emptyRoot = use(EmptyRootContext);
  const top = useQuery({ ...folderQuery(root, ""), enabled: emptyRoot != null });
  const uploading = (useChanges()?.state.pending.length ?? 0) > 0;
  if (emptyRoot && top.data?.total === 0 && !uploading) return null;
  return <FileTree {...props} />;
}

/** A folder: its strip (the link target comes with the listing) and the listing, one query. */
function FolderPane({ path, drill, footer }: { path: string; drill: boolean; footer: ReactNode }) {
  const root = useFileRoot();
  const list = useQuery(folderQuery(root, path));
  // A listing that failed because no file can be shown: the page is looking again, and says which it is.
  const reading = useIsFetching({ queryKey: root.key }) > 0;
  const waiting = list.isPending || (reading && filesUnavailable(list.error) !== undefined);
  const emptyRoot = use(EmptyRootContext);
  const uploading = (useChanges()?.state.pending.length ?? 0) > 0;
  const bare = path === "" && emptyRoot && list.data?.total === 0 && !uploading;
  return (
    <DropZone>
      <Pane>
        <PathStrip path={path} linkTarget={list.data?.linkTarget} drill={drill} />
        {path !== "" && (
          // The folder's name, as the file strip names a file: where focus lands when a folder opens in the drill layout.
          <div className="flex min-h-10 shrink-0 items-center py-1">
            <h2
              tabIndex={-1}
              className="min-w-0 break-words font-heading text-base leading-5 font-semibold tracking-[-0.01em]"
            >
              {visibleControls(nameOf(path))}
            </h2>
          </div>
        )}
        {list.data?.readOnly === "link" && (
          <EveryoneNote what="folder" path={list.data.everyonePath ?? ""} />
        )}
        <PaneScroll>
          <NewFolderRow />
          <PendingRows folder={path} />
          {waiting ? (
            <PaneSkeleton />
          ) : list.isError ? (
            <OpenError
              name={nameOf(path)}
              message={list.error.message}
              onRetry={() => void list.refetch()}
            />
          ) : bare ? (
            emptyRoot
          ) : (
            <FolderListing listing={list.data} now={new Date(list.dataUpdatedAt)} />
          )}
          {/* The tree, whose end carries the note, is out of sight in the drill layout: the root's listing ends with it. */}
          {drill && path === "" && footer && (
            <p className="px-2 pt-1 text-[0.8125rem] text-muted-foreground">{footer}</p>
          )}
        </PaneScroll>
      </Pane>
    </DropZone>
  );
}
