import { ApiError, type DeletedEntry, HISTORY_DAYS, joinDeleted } from "@brownie/shared";
import {
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, File, Folder, Search } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Elapsed } from "@/components/elapsed";
import { ErrorLine } from "@/components/error-line";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { dayLabel } from "@/features/chat/chat-days";
import { openFileQuery } from "@/features/files/api";
import { useChangedByName } from "@/features/files/changed-by";
import { FailureLine } from "@/features/files/failure-line";
import { filesUnavailable, lookAgain, projectClosed } from "@/features/files/files-unavailable";
import { afterRestore, deletedQuery } from "@/features/files/history-api";
import { useHistoryView } from "@/features/files/history-view";
import { Pane, PaneScroll } from "@/features/files/pane";
import { nameOf, parentOf } from "@/features/files/paths";
import { type FileHistory, type FileRoot, useFileRoot } from "@/features/files/root";
import { formatDay } from "@/features/session/format";
import { useLocalDay } from "@/features/viewport/clock";

const PAGE = 50;
const KEPT = `Deleted files are kept for ${HISTORY_DAYS} days.`;
const NONE = `Nothing deleted in the last ${HISTORY_DAYS} days.`;
const FAILED = "Couldn't restore. Try again.";
const FOLDER_FAILED = "Couldn't restore that folder. Try again.";
const PART_FAILED = "Couldn't restore the whole folder. Try again.";
const muted = "text-[0.8125rem] leading-[1.125rem] text-muted-foreground";

const keyOf = (e: DeletedEntry) => `${e.kind} ${e.path}`;

/** A row that is being restored, or whose restore failed. */
type RowState = {
  entry: DeletedEntry;
  /** Since when it is being restored. */
  since?: string;
  failure?: string;
  /** The same away from the row: it names what failed. */
  said?: string;
  /** Where the part that came back is. */
  open?: string | undefined;
  /** When a restore was cut off: what came back is only known from a list read after that. */
  cutAt?: number | undefined;
  /** The drive has nothing left to restore here. */
  over?: boolean;
};
type Rows = {
  state: Readonly<Record<string, RowState>>;
  /** Restored rows, by key and id: a list read before the restore still has them. */
  done: readonly string[];
  /** Folders restored as a whole, and when: a list read before then can still have their files. */
  back: readonly { path: string; id: number; at: number }[];
};
const NO_ROWS: Rows = { state: {}, done: [], back: [] };

/** Kept outside the view: a restore goes on when the view is left. */
const rowsQuery = (root: FileRoot) =>
  queryOptions({
    queryKey: ["deleted-rows", ...root.key],
    queryFn: () => NO_ROWS,
    initialData: NO_ROWS,
    enabled: false,
    gcTime: Number.POSITIVE_INFINITY,
  });

function setRow(qc: QueryClient, root: FileRoot, key: string, row: RowState | undefined) {
  qc.setQueryData(rowsQuery(root).queryKey, (old = NO_ROWS) => {
    const { [key]: _, ...state } = old.state;
    return { ...old, state: row ? { ...state, [key]: row } : state };
  });
}

/** A failed row goes with the view; a restore that is running stays. */
function clearFailed(qc: QueryClient, root: FileRoot) {
  qc.setQueryData(rowsQuery(root).queryKey, (old = NO_ROWS) => ({
    ...old,
    state: Object.fromEntries(Object.entries(old.state).filter(([, r]) => r.since !== undefined)),
  }));
}

/** On the page as long as its address asks for the deleted files, also while the files can't be shown: only once the
 *  person leaves do the failed rows go. One per root (`key`). */
export function DeletedRowsKept() {
  const root = useFileRoot();
  const qc = useQueryClient();
  useQuery(rowsQuery(root));
  const kept = useRef(root).current;
  useEffect(() => () => clearFailed(qc, kept), [qc, kept]);
  return null;
}

/** The restores that failed, where something else stands in the rows' place. */
export function FailedRestores() {
  const rows = useQuery(rowsQuery(useFileRoot())).data;
  return Object.entries(rows.state).map(
    ([key, { said }]) => said !== undefined && <FailureLine key={key}>{said}</FailureLine>,
  );
}

/** The deleted files of a project or Everyone, in the file pane's place. `path`: what the page has open. */
export function DeletedFiles({ path, history }: { path: string; history: FileHistory }) {
  const root = useFileRoot();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { go } = useHistoryView();
  const today = useLocalDay();
  const heldId = useId();
  const query = deletedQuery(root, history);
  const list = useInfiniteQuery(query);
  const rows = useQuery(rowsQuery(root)).data;
  const [search, setSearch] = useState("");
  const [count, setCount] = useState(PAGE);
  // Kept here: the list's own error goes when it is read again.
  const [lookFailed, setLookFailed] = useState(false);

  const listError = list.error;
  useEffect(() => {
    if (listError) void lookAgain(qc, root, listError, openFileQuery(root, path).queryKey);
  }, [qc, root, path, listError]);

  const loaded = list.data?.pages.reduce(joinDeleted);
  const listed = new Map((loaded?.entries ?? []).map((e) => [keyOf(e), e]));
  // A row on its way back, or with a failure, stays whatever the list says meanwhile.
  const kept = new Map<string, DeletedEntry>();
  for (const [key, { entry, since }] of Object.entries(rows.state)) {
    const now = listed.get(key);
    if (since !== undefined) kept.set(key, entry);
    // A failure isn't about a later delete at the same path.
    else if (!now || now.id <= entry.id) kept.set(key, now?.id === entry.id ? now : entry);
  }
  const wanted = search.trim().toLowerCase();
  // A kept folder stands for what is still missing in it. A search finds those files all the same.
  const folders = [...kept].flatMap(([key, e]) =>
    e.kind === "folder" && !rows.state[key]?.over ? [e] : [],
  );
  const under = (e: DeletedEntry, f: { path: string; id: number }) =>
    e.id <= f.id && e.path.startsWith(`${f.path}/`);
  const inKept = (e: DeletedEntry) => wanted === "" && folders.some((f) => under(e, f));
  // Nothing is missing in a restored folder, so a search doesn't find its files either.
  const inBack = (e: DeletedEntry) =>
    rows.back.some((f) => list.dataUpdatedAt <= f.at && under(e, f));
  const all = [
    ...kept.values(),
    ...[...listed.values()].filter(
      (e) =>
        !kept.has(keyOf(e)) &&
        !rows.done.includes(`${keyOf(e)} ${e.id}`) &&
        !inKept(e) &&
        !inBack(e),
    ),
  ].sort((a, b) => b.id - a.id);
  /** What a row says. After a restore that was cut off, the list says whether part of a folder is back. */
  const stateOf = (e: DeletedEntry): RowState | undefined => {
    const state = rows.state[keyOf(e)];
    // A failure isn't about a later delete at the same path.
    if (!state || state.entry.id < e.id) return undefined;
    if (!loaded || state.cutAt === undefined || list.dataUpdatedAt < state.cutAt) return state;
    if (e.kind === "file") return { ...state, failure: FAILED };
    // A list that doesn't reach back to the delete can't tell.
    const reaches = loaded.next === undefined || Date.parse(e.at) >= Date.parse(loaded.since);
    return listed.has(keyOf(e)) || !reaches
      ? { ...state, failure: FOLDER_FAILED }
      : { ...state, failure: PART_FAILED, open: e.path };
  };
  const matches = all.filter((e) => nameOf(e.path).toLowerCase().includes(wanted));
  const shown = matches.slice(0, count);
  const days = new Map<string, DeletedEntry[]>();
  for (const e of shown) {
    const day = dayLabel(Date.parse(e.at), today);
    days.set(day, [...(days.get(day) ?? []), e]);
  }

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
    // A toast that loses the focus gives it to what had it before: the heading takes it from there.
    if (document.activeElement !== heading.current) heading.current?.focus();
  }, []);
  // A row that leaves hands its focus to the next one's Restore, else the one before's, else the heading.
  const buttons = useRef(new Map<string, HTMLButtonElement>()).current;
  const focused = useRef<string>(undefined);
  const order = useRef<string[]>([]);
  /** The last press of a button that lists more, and the rows there were. */
  const pressed = useRef<{ button: HTMLElement; had: string[] }>(undefined);
  const listMore = (button: HTMLElement) => {
    pressed.current = { button, had: order.current };
  };
  // A press elsewhere gives up the claim of a row or a button on the focus.
  useEffect(() => {
    const onPress = (e: PointerEvent) => {
      const to = e.target as Element;
      if (to.closest("[data-row]")?.getAttribute("data-row") !== focused.current)
        focused.current = undefined;
      if (!pressed.current?.button.contains(to)) pressed.current = undefined;
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, []);
  useLayoutEffect(() => {
    const was = order.current;
    const now = [...days.values()].flat().map(keyOf);
    order.current = now;
    // Such a button that has removed itself hands its focus to the first row it brought, else the heading.
    const press = pressed.current;
    if (press && !press.button.isConnected) {
      pressed.current = undefined;
      if (!document.activeElement || document.activeElement === document.body) {
        const first = now.find((k) => !press.had.includes(k));
        ((first && buttons.get(first)) || heading.current)?.focus();
        return;
      }
    }
    const key = focused.current;
    // A row that stays without its Restore passes the focus on too.
    const has = (k: string) => now.includes(k) && buttons.has(k);
    if (!key || !was.includes(key) || has(key)) return;
    focused.current = undefined;
    if (document.activeElement && document.activeElement !== document.body) return;
    const at = was.indexOf(key);
    const next = was.slice(at + 1).find(has) ?? was.slice(0, at).findLast(has);
    ((next && buttons.get(next)) || heading.current)?.focus();
  });

  const open = (to: string) =>
    void navigate({ ...root.href(to), state: { filesFocusName: to } } as never);

  async function restore(entry: DeletedEntry) {
    const key = keyOf(entry);
    const latest = qc.getQueryData(rowsQuery(root).queryKey);
    if (history.held !== undefined || latest?.state[key]?.since !== undefined) return;
    setRow(qc, root, key, { entry, since: new Date().toISOString() });
    const name = visibleControls(nameOf(entry.path));
    const again = `Couldn't restore ${name}. Try again.`;
    // With the view left, no row is there to say it: a toast does, and names what failed.
    const fail = (row: RowState & { failure: string }, toast: string) => {
      const view = qc.getQueryCache().find({ queryKey: rowsQuery(root).queryKey });
      const left = !view?.getObserversCount();
      setRow(qc, root, key, left ? undefined : { ...row, said: toast });
      if (left)
        notify({
          text: toast,
          durationMs: Number.POSITIVE_INFINITY,
          action: { label: "Deleted files", run: () => go(path, { view: "deleted" }) },
        });
    };
    try {
      const res = await history.restoreDeleted(entry);
      if (res.failed > 0) {
        const none = res.failed === res.files;
        const failure = none
          ? FOLDER_FAILED
          : `Couldn't restore ${res.failed} of its ${res.files} files. Try again.`;
        fail(
          { entry, failure, open: none ? undefined : res.path },
          none
            ? again
            : `Couldn't restore ${res.failed} of the ${res.files} files in ${name}. Try again.`,
        );
      } else {
        setRow(qc, root, key, undefined);
        qc.setQueryData(rowsQuery(root).queryKey, (old = NO_ROWS) => ({
          ...old,
          done: [...old.done, `${key} ${entry.id}`],
          back:
            entry.kind === "folder"
              ? [...old.back, { path: entry.path, id: entry.id, at: Date.now() }]
              : old.back,
        }));
        notify({
          text: res.renamed
            ? `Restored as ${visibleControls(nameOf(res.path))} because ${name} exists`
            : `Restored ${name}`,
          action: { label: "Open", run: () => open(res.path) },
        });
      }
      await afterRestore(qc, root, res.path);
    } catch (e) {
      // A refusal says why in its own words.
      const reason =
        e instanceof ApiError && (e.status < 500 || filesUnavailable(e) !== undefined)
          ? visibleControls(e.message)
          : undefined;
      const cut = reason === undefined || filesUnavailable(e) !== undefined;
      fail(
        {
          entry,
          failure: reason ?? (entry.kind === "folder" ? FOLDER_FAILED : FAILED),
          cutAt: cut ? Date.now() : undefined,
          over: e instanceof ApiError && e.code === "nothing_deleted",
        },
        reason === undefined
          ? again
          : reason.startsWith("Couldn't restore")
            ? reason
            : `Couldn't restore ${name}. ${reason}`,
      );
      void lookAgain(qc, root, e, openFileQuery(root, path).queryKey);
      // Some files may be back all the same. A closed project has its own reading, above.
      if (!projectClosed(e)) await afterRestore(qc, root, entry.path);
    }
  }

  const since = loaded && formatDay(new Date(loaded.since), new Date(today));
  const more = loaded?.next !== undefined;
  const looking = list.isFetchingNextPage;

  return (
    <Pane>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 py-1">
        <h2
          ref={heading}
          tabIndex={-1}
          className="min-w-0 break-words font-heading text-base leading-5 font-semibold tracking-[-0.01em] outline-none"
        >
          Deleted files
        </h2>
        <Button variant="ghost" size="sm" onClick={() => go(path, {})}>
          <ArrowLeft aria-hidden="true" />
          Back to files
        </Button>
      </div>
      <div className="relative max-w-sm shrink-0">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          aria-label="Search deleted files"
          placeholder="Search deleted files"
          className="pl-8"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setCount(PAGE);
          }}
        />
      </div>
      {history.held !== undefined && (
        <p id={heldId} className={`${muted} shrink-0 pt-2`}>
          {history.held}
        </p>
      )}
      <PaneScroll>
        <div className="py-2">
          {!loaded ? (
            list.isError ? (
              <ErrorLine text="Couldn't load deleted files" onRetry={() => void list.refetch()} />
            ) : (
              <StillRows />
            )
          ) : (
            <>
              {[...days].map(([day, entries]) => (
                <section key={day}>
                  <h3 className={`${muted} pt-3 pb-1`}>{day}</h3>
                  <ul aria-label={day} className="grid">
                    {entries.map((e) => {
                      const key = keyOf(e);
                      return (
                        <Row
                          key={key}
                          entry={e}
                          state={stateOf(e)}
                          heldId={history.held !== undefined ? heldId : undefined}
                          buttonRef={(el) => {
                            if (el) buttons.set(key, el);
                            else buttons.delete(key);
                          }}
                          onFocus={() => {
                            focused.current = key;
                          }}
                          onBlur={() => {
                            focused.current = undefined;
                          }}
                          onRestore={() => void restore(e)}
                          onOpen={open}
                        />
                      );
                    })}
                  </ul>
                </section>
              ))}
              {matches.length > count && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2"
                  onClick={(e) => {
                    listMore(e.currentTarget);
                    setCount(count + PAGE);
                  }}
                >
                  Show {PAGE} more
                </Button>
              )}
              {wanted !== "" && matches.length === 0 && (all.length > 0 || more) && (
                <p className={`${muted} py-2`}>
                  {more
                    ? `No matches since ${since}.`
                    : `No deleted files match “${visibleControls(search.trim())}”.`}
                </p>
              )}
              {more && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-3">
                  <p className={muted}>Showing files deleted since {since}.</p>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-disabled={looking || undefined}
                    aria-busy={looking || undefined}
                    onClick={(e) => {
                      if (looking) return;
                      listMore(e.currentTarget);
                      setLookFailed(false);
                      void list.fetchNextPage({ throwOnError: true }).catch(() => {
                        setLookFailed(true);
                      });
                    }}
                  >
                    {looking && <Spinner />}
                    {looking ? "Looking…" : "Look further back"}
                  </Button>
                  {lookFailed && !looking && (
                    <FailureLine className="basis-full">
                      Couldn't look further back. Try again.
                    </FailureLine>
                  )}
                </div>
              )}
              {all.length === 0 && !more ? (
                <p className={`${muted} py-2`}>{NONE}</p>
              ) : (
                <p className={`${muted} pt-3`}>{KEPT}</p>
              )}
            </>
          )}
        </div>
      </PaneScroll>
    </Pane>
  );
}

function StillRows() {
  return (
    <div role="status" aria-label="Loading deleted files" className="grid gap-2 py-3">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-12 rounded-md bg-muted" />
      ))}
    </div>
  );
}

function Row({
  entry,
  state,
  heldId,
  buttonRef,
  onFocus,
  onBlur,
  onRestore,
  onOpen,
}: {
  entry: DeletedEntry;
  state: RowState | undefined;
  /** Present: Restore is held, and this says why. */
  heldId: string | undefined;
  buttonRef(el: HTMLButtonElement | null): void;
  onFocus(): void;
  onBlur(): void;
  onRestore(): void;
  onOpen(path: string): void;
}) {
  const nameId = useId();
  const by = useChangedByName(entry.by);
  const folder = entry.kind === "folder";
  const Icon = folder ? Folder : File;
  const at = new Date(entry.at);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const since = state?.since;
  const open = state?.open;
  return (
    <li
      data-row={keyOf(entry)}
      // Without room beside it, the buttons go under the text.
      className="flex min-h-14 flex-wrap items-center gap-x-2 border-b py-1 last:border-b-0"
      onFocus={onFocus}
      // Only a move to something else: a row that is removed keeps its claim on the focus.
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) onBlur();
      }}
    >
      <div className="flex min-w-0 flex-[1_1_11rem] items-center gap-2">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 [overflow-wrap:anywhere]">
          <span id={nameId} className="min-w-0 text-sm">
            {visibleControls(nameOf(entry.path))}
            {folder && "/"}
          </span>
          {parentOf(entry.path) !== "" && (
            <span className={`${muted} min-w-0 font-mono`}>
              {visibleControls(parentOf(entry.path))}
            </span>
          )}
          {folder && (
            <span className={muted}>
              {entry.files} {entry.files === 1 ? "file" : "files"}
            </span>
          )}
          <span className={`${muted} min-w-0 @max-[40rem]:basis-full`}>
            Deleted {time} by {by}
          </span>
          {state?.failure !== undefined && (
            <FailureLine className="basis-full">{state.failure}</FailureLine>
          )}
        </div>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {open !== undefined && (
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 pointer-coarse:h-10"
            onClick={() => onOpen(open)}
          >
            Open
          </Button>
        )}
        {!state?.over && (
          <Button
            ref={buttonRef}
            variant="ghost"
            size="sm"
            // While it runs it looks the same under a pointer.
            className="shrink-0 aria-busy:hover:bg-transparent pointer-coarse:h-10"
            aria-disabled={heldId !== undefined || since !== undefined || undefined}
            aria-busy={since !== undefined || undefined}
            aria-describedby={heldId ? `${nameId} ${heldId}` : nameId}
            onClick={onRestore}
          >
            {since !== undefined && <Spinner />}
            {since !== undefined ? "Restoring…" : "Restore"}
            {since !== undefined && <Elapsed since={since} hideUnderMs={10_000} />}
          </Button>
        )}
      </div>
    </li>
  );
}
