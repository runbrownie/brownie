import type { FileEntry, FolderListing } from "@brownie/shared";
import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, CircleAlert, Link2, TriangleAlert, Unlink } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { MiddleTruncate } from "@/components/middle-truncate";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { visibleControls } from "@/components/untrusted-text";
import { folderQuery } from "@/features/files/api";
import { filesUnavailable } from "@/features/files/files-unavailable";
import { formatCount } from "@/features/files/format";
import { ancestorsOf, joinPath, segmentsOf, shownTarget } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";
import { sortEntries } from "@/features/files/sort-entries";
import { useTreeKeys, type VisibleRow } from "@/features/files/use-tree-keys";

type Result = UseQueryResult<FolderListing>;

type Tree = {
  openPath: string;
  expanded: ReadonlySet<string>;
  results: ReadonlyMap<string, Result>;
  focused: string;
  toggle(path: string): void;
  activate(path: string, isFolder: boolean): void;
  onFocus(path: string): void;
};

const MAX_INDENT_LEVELS = 8;
const indent = (level: number) => 8 + (Math.min(level, MAX_INDENT_LEVELS) - 1) * 16;

/** A folder's rows as last read, but for a root none of whose files can be shown: that folder couldn't load. */
const listingOf = (r: Result | undefined) => (filesUnavailable(r?.error) ? undefined : r?.data);

const childPath = (folder: string, name: string) => joinPath([...segmentsOf(folder), name]);

/** The rows on screen, in order: what the keyboard walks. */
function visibleRows(
  folder: string,
  expanded: ReadonlySet<string>,
  results: ReadonlyMap<string, Result>,
  out: VisibleRow[] = [],
): VisibleRow[] {
  for (const e of sortEntries(listingOf(results.get(folder))?.entries ?? [])) {
    const path = childPath(folder, e.name);
    const isFolder = e.kind === "folder";
    const isOpen = isFolder && expanded.has(path);
    out.push({ path, name: e.name, parent: folder, isFolder, isOpen });
    if (isOpen) visibleRows(path, expanded, results, out);
  }
  return out;
}

/** `leadsWithRoot`: the browser has an Overview, so the tree's first row is the root itself, linking to it (Gap 11). */
export function FileTree({
  openPath,
  leadsWithRoot = false,
  footer,
}: {
  openPath: string;
  leadsWithRoot?: boolean;
  /** A muted, non-interactive row ending the tree (the skill's "Showing 2,000 of 2,050 files"). */
  footer?: ReactNode;
}) {
  const root = useFileRoot();
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(() => new Set(ancestorsOf(openPath)));
  const [seen, setSeen] = useState(openPath);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  // Every new open path adds its ancestors once; after that the user may collapse them.
  if (seen !== openPath) {
    setSeen(openPath);
    setExpanded((s) => new Set([...s, ...ancestorsOf(openPath)]));
  }
  // One query per open folder, all started together: a deep link never waits level by level.
  const folders = ["", ...[...expanded].filter((p) => p !== "")];
  const queries = useQueries({ queries: folders.map((f) => folderQuery(root, f)) });
  const results = new Map(folders.map((f, i) => [f, queries[i] as Result]));
  const entryRows = visibleRows("", expanded, results);
  // The root row (path "") is a real row: in the roving set, reachable by Home and ArrowUp.
  const rows: VisibleRow[] = leadsWithRoot
    ? [{ path: "", name: root.label, parent: "", isFolder: false, isOpen: false }, ...entryRows]
    : entryRows;
  // A focused row that vanished (its parent collapsed) falls back to its nearest visible ancestor.
  const focused =
    (focusedPath === null
      ? undefined
      : [focusedPath, ...ancestorsOf(focusedPath).reverse()].find((p) =>
          rows.some((r) => r.path === p),
        )) ??
    (rows.find((r) => r.path === openPath) ?? rows[0])?.path ??
    "";

  const set = (path: string, open: boolean) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (open) next.add(path);
      else next.delete(path);
      return next;
    });
  const activate = (path: string, isFolder: boolean) => {
    if (isFolder) set(path, true);
    // The open item again is no navigation: it would only ask the leave question for nothing.
    if (path === openPath) return;
    void navigate(root.href(path));
  };
  const onKeyDown = useTreeKeys(rows, focused, {
    focus: (path) =>
      [...(box.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])]
        .find((el) => el.dataset.path === path)
        ?.focus(),
    expand: (path) => set(path, true),
    collapse: (path) => set(path, false),
    open: (path) => activate(path, rows.find((r) => r.path === path)?.isFolder ?? false),
  });
  const tree: Tree = {
    openPath,
    expanded,
    results,
    focused,
    toggle: (path) => set(path, !expanded.has(path)),
    activate,
    onFocus: setFocusedPath,
  };
  return (
    <div
      ref={box}
      role="tree"
      aria-label={visibleControls(root.label)}
      // `relative`: each entry's sr-only full name (MiddleTruncate) is held here, never stretching the page (#210).
      className="relative min-h-0 w-56 shrink-0 overflow-y-auto border-r pt-1"
      onKeyDown={onKeyDown}
    >
      {leadsWithRoot && (
        <Link
          {...root.href("")}
          role="treeitem"
          data-path=""
          tabIndex={focused === "" ? 0 : -1}
          onFocus={() => tree.onFocus("")}
          aria-level={1}
          aria-posinset={1}
          aria-setsize={1 + (results.get("")?.data?.total ?? 0)}
          // The link's own "active" is a prefix match: every file under the root would mark the root current.
          activeOptions={{ exact: true }}
          aria-current={openPath === "" ? "page" : undefined}
          className="bwn-row flex min-h-8 items-center gap-1 pr-2 pl-[28px] text-[0.8125rem] leading-[1.125rem] pointer-coarse:min-h-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
        >
          <MiddleTruncate text={visibleControls(root.label)} keepEnd headMin />
        </Link>
      )}
      <TreeGroup folder="" level={1} offset={leadsWithRoot ? 1 : 0} tree={tree} />
      {footer !== undefined && <NoteRow pad={indent(1)}>{footer}</NoteRow>}
    </div>
  );
}

/** `offset`: rows ahead of this group's own in its level (the root row, before the top-level entries). */
function TreeGroup({
  folder,
  level,
  offset = 0,
  tree,
}: {
  folder: string;
  level: number;
  offset?: number;
  tree: Tree;
}) {
  const result = tree.results.get(folder);
  const pad = indent(level);
  const body = (() => {
    if (!result || (result.isPending && !result.data)) return <LoadingRow pad={pad} />;
    const shown = listingOf(result);
    if (!shown)
      return (
        <ErrorRow pad={pad} retrying={result.isFetching} onRetry={() => void result.refetch()} />
      );
    const { entries, total } = shown;
    if (total === 0) return <NoteRow pad={pad}>Empty</NoteRow>;
    return (
      <>
        {sortEntries(entries).map((e, i) => (
          <TreeEntry
            key={e.name}
            entry={e}
            folder={folder}
            level={level}
            posinset={i + 1 + offset}
            setsize={total + offset}
            tree={tree}
          />
        ))}
        {total > entries.length && (
          <NoteRow pad={pad}>
            Showing {formatCount(entries.length)} of {formatCount(total)} items. The rest aren't
            listed; open one by its address.
          </NoteRow>
        )}
      </>
    );
  })();
  if (level === 1) return body;
  // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group, not a tree group
  return <div role="group">{body}</div>;
}

function TreeEntry({
  entry,
  folder,
  level,
  posinset,
  setsize,
  tree,
}: {
  entry: FileEntry;
  folder: string;
  level: number;
  posinset: number;
  setsize: number;
  tree: Tree;
}) {
  const path = childPath(folder, entry.name);
  const isFolder = entry.kind === "folder";
  const isOpen = isFolder && tree.expanded.has(path);
  return (
    <>
      <TreeRow
        entry={entry}
        path={path}
        level={level}
        posinset={posinset}
        setsize={setsize}
        isFolder={isFolder}
        isOpen={isOpen}
        current={path === tree.openPath}
        focused={path === tree.focused}
        tree={tree}
      />
      {isOpen && <TreeGroup folder={path} level={level + 1} tree={tree} />}
    </>
  );
}

const linkLabel = (e: FileEntry): string | undefined => {
  const name = visibleControls(e.name);
  if (e.kind === "broken") return `${name}, link, target missing`;
  if (e.isLink)
    return e.linkTarget === undefined
      ? `${name}, link`
      : `${name}, link to ${shownTarget(e.linkTarget)}`;
  return undefined;
};

/** The accessible name: the link's label, if it has one, and ", runs code" for an executable file. */
const rowLabel = (e: FileEntry): string | undefined => {
  const base = linkLabel(e);
  if (e.kind !== "file" || e.executable !== true) return base;
  return `${base ?? visibleControls(e.name)}, runs code`;
};

function TreeRow({
  entry,
  path,
  level,
  posinset,
  setsize,
  isFolder,
  isOpen,
  current,
  focused,
  tree,
}: {
  entry: FileEntry;
  path: string;
  level: number;
  posinset: number;
  setsize: number;
  isFolder: boolean;
  isOpen: boolean;
  current: boolean;
  focused: boolean;
  tree: Tree;
}) {
  const row = useRef<HTMLDivElement>(null);
  // A deep link arrives with its row centred; the scroll never takes focus.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the row first appears
  useEffect(() => {
    if (current) row.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the tree's onKeyDown opens the focused row
    <div
      ref={row}
      role="treeitem"
      data-path={path}
      tabIndex={focused ? 0 : -1}
      aria-level={level}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-expanded={isFolder ? isOpen : undefined}
      aria-current={current ? "page" : undefined}
      aria-label={rowLabel(entry)}
      title={
        entry.kind === "broken"
          ? `${visibleControls(entry.name)}, target missing`
          : visibleControls(entry.name)
      }
      onFocus={() => tree.onFocus(path)}
      onClick={() => tree.activate(path, isFolder)}
      style={{ paddingLeft: indent(level) }}
      className="bwn-row flex min-h-8 cursor-default items-center gap-1 pr-2 text-[0.8125rem] leading-[1.125rem] pointer-coarse:min-h-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
    >
      {isFolder ? (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          aria-label={`${isOpen ? "Collapse" : "Expand"} ${visibleControls(entry.name)}`}
          className="flex size-4 shrink-0 items-center justify-center text-muted-foreground"
          onClick={(e) => {
            e.stopPropagation();
            tree.toggle(path);
          }}
        >
          <ChevronRight className={`size-3.5 ${isOpen ? "rotate-90" : ""}`} />
        </button>
      ) : (
        <span aria-hidden="true" className="size-4 shrink-0" />
      )}
      <span className="flex min-w-0">
        <MiddleTruncate text={visibleControls(entry.name)} keepEnd headMin />
      </span>
      {/* Right after the name, so a lone glyph at the row's edge is never mistaken for a spinner. */}
      {entry.kind === "broken" ? (
        <Unlink
          aria-hidden="true"
          strokeWidth={2.25}
          className="ml-1 size-3.5 shrink-0 text-muted-foreground"
        />
      ) : entry.isLink ? (
        <Link2 aria-hidden="true" className="ml-1 size-3 shrink-0 text-muted-foreground" />
      ) : null}
      {entry.kind === "file" && entry.executable === true && (
        <TriangleAlert aria-hidden="true" className="ml-1 size-3 shrink-0 text-warning" />
      )}
    </div>
  );
}

const NOTE = "min-h-8 py-1.5 pr-2 text-[0.8125rem] leading-[1.125rem] text-muted-foreground";

function NoteRow({ pad, children }: { pad: number; children: React.ReactNode }) {
  return (
    <div style={{ paddingLeft: pad + 20 }} className={NOTE}>
      {children}
    </div>
  );
}

/** Shown only after about 200 ms: a quick folder never flashes it. */
function LoadingRow({ pad }: { pad: number }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 200);
    return () => clearTimeout(t);
  }, []);
  if (!late) return null;
  return (
    <div style={{ paddingLeft: pad + 20 }} className={`flex items-center gap-2 ${NOTE}`}>
      <Spinner size="text" />
      Loading…
    </div>
  );
}

function ErrorRow({ pad, retrying, onRetry }: { pad: number; retrying: boolean; onRetry(): void }) {
  if (retrying) return <LoadingRow pad={pad} />;
  return (
    <div style={{ paddingLeft: pad + 20 }} className={`flex items-center gap-1 ${NOTE}`}>
      <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
      <span className="text-destructive">Couldn't load</span>
      <span aria-hidden="true">·</span>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
