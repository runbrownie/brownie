import { ApiError, type OpenFile as Opened } from "@brownie/shared";
import { type UseQueryResult, useQuery } from "@tanstack/react-query";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  use,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Diag } from "@/components/code-editor/code-editor-setup";
import { visibleControls } from "@/components/untrusted-text";
import { folderQuery, openFileQuery } from "@/features/files/api";
import { BrokenLink } from "@/features/files/broken-link";
import { ChangesProvider, useChanges } from "@/features/files/changes";
import { DropZone } from "@/features/files/drop-zone";
import { EditableTextFile, type TextView } from "@/features/files/editable-text-file";
import { FileTree } from "@/features/files/file-tree";
import { FolderListing } from "@/features/files/folder-listing";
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

/** The latest text a path showed: while a draft is held, the disk's later answers don't unmount its editor. */
type Shown = { path: string; file: Opened; view: TextView };

/** A path the viewer shows as Source only (an unusable SKILL.md), with the diagnostics to show on it. */
type ForceSource = { path: string; diagnostics: readonly Diag[] };

type Gone = {
  when(error: unknown): boolean;
  render: ReactNode;
  /** The gone block carries its own way back: the lead (facts, a back link) isn't shown above it. */
  hideLead?: boolean;
};

/** The editable pane tells the browser whether it holds edits (or an Undo): a gone root doesn't replace those. */
const HeldDraftContext = createContext<(held: boolean) => void>(() => {});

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
  forceSource,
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
  /** Shown in place of the root folder's listing while it holds nothing (Team files' invitation to upload). */
  emptyRoot?: ReactNode;
  /** Replaces the body when the root itself is gone (WorkspaceDeleted, SkillGone). */
  gone?: Gone;
  /** Read-only roots: a path shown as Source only, with diagnostics. */
  forceSource?: ForceSource;
}) {
  const root = useFileRoot();
  const file = useQuery(openFileQuery(root, path));
  const body = useRef<HTMLDivElement>(null);
  const drill = useDrill(body);
  useDrillFocus(body, path, drill);
  const [held, setHeld] = useState(false);
  // The tree skeleton is for the first load only: after that the tree stays mounted, keeping its expanded folders.
  const [treeSeen, setTreeSeen] = useState(false);
  if (!treeSeen && !file.isPending) setTreeSeen(true);
  const isGone = file.isError && gone?.when(file.error) === true && !held;
  const folder = file.data?.view.kind === "folder" ? path : parentOf(path);
  return (
    <ChangesProvider folder={folder} openPath={path}>
      <EmptyRootContext value={emptyRoot}>
        {/* As the Inbox: the page is one screen tall, so the tree and the pane each scroll inside it and the header stays put. */}
        <div className="flex h-svh min-h-0 flex-col">
          {header(isGone || root.pinned ? null : <RefreshButton />)}
          <div
            ref={body}
            className="@container flex min-h-0 flex-1 flex-col gap-3 px-4 pt-6 pb-[calc(1rem+var(--safe-bottom))] md:px-6"
          >
            {isGone && gone?.hideLead ? null : lead}
            {isGone ? (
              gone?.render
            ) : (
              <div className="flex min-h-0 flex-1 gap-4">
                {!drill &&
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
                  {root.save ? (
                    <EditablePane
                      root={root as EditableRoot}
                      path={path}
                      file={file}
                      drill={drill}
                      overview={overview}
                      footer={treeFooter}
                      gone={gone}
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
          </div>
        </div>
      </EmptyRootContext>
    </ChangesProvider>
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
}: PaneProps & { root: EditableRoot }) {
  const [shown, setShown] = useState<Shown>();
  const view = file.data?.view;
  if (file.data && view?.kind === "text" && (shown?.path !== path || shown.view !== view)) {
    setShown({ path, file: file.data, view });
  }
  // The freshest text of this path: a draft seeded on a return to a path never starts from an older answer.
  const fresh = file.data && view?.kind === "text" ? { path, file: file.data, view } : undefined;
  const protectedFile = file.data?.readOnly === "credential";
  const text = protectedFile ? undefined : (fresh ?? (shown?.path === path ? shown : undefined));
  const d = useFileDraft(root, path, text?.view);
  const held = d.dirty || d.hasUndo;
  // Mirrored up by effect, not derived in FileBrowser: the draft hook needs root.save, so only this pane can call it.
  const setHeld = useContext(HeldDraftContext);
  useEffect(() => {
    setHeld(held);
    return () => setHeld(false);
  }, [held, setHeld]);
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
  // Brownie rewrites a generated file: it is shown, never edited, and holds no draft.
  if (file.data?.readOnly === "generated" && view?.kind === "text") {
    return <ReadOnlyTextFile path={path} file={file.data} view={view} drill={drill} />;
  }
  return text ? (
    <EditableTextFile path={path} text={text} query={file} d={d} drill={drill} fallback={rest} />
  ) : (
    rest
  );
}

const errorCode = (e: unknown) => (e instanceof ApiError ? e.code : undefined);

/** What the open-file query's current answer shows, for everything but a text. Knows no root's kind. */
function QueryPane({ path, file, drill, overview, footer, gone }: PaneProps) {
  if (file.isPending) return <PaneSkeleton />;
  if (file.isError) {
    return (
      <Pane>
        <PathStrip path={path} drill={drill} />
        {gone?.when(file.error) ? (
          gone.render
        ) : errorCode(file.error) === "path_not_found" ? (
          <Missing path={path} />
        ) : errorCode(file.error) === "link_outside" ? (
          <OnlyTheAgent name={nameOf(path)} />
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
        <PaneScroll>
          <NewFolderRow />
          <PendingRows folder={path} />
          {list.isPending ? (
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
