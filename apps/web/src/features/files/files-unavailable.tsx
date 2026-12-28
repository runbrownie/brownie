import { ApiError } from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { visibleControls } from "@/components/untrusted-text";
import type { FileRoot } from "@/features/files/root";

const HEADING = "Can't show the files right now";
const KEEPS_TRYING =
  "Brownie can't reach this folder and keeps trying. Try again in a few minutes.";
const BACK = "The files are back.";

/** How often a page whose files can't be shown looks again, while it is visible. */
export const CHECK_AGAIN_MS = 60_000;

/** The error when it says that none of the root's files can be shown or changed: they can't be reached, or their
 *  folder needs repair. The server's code decides. */
export function filesUnavailable(error: unknown): ApiError | undefined {
  return error instanceof ApiError &&
    (error.code === "files_unreachable" || error.code === "files_blocked")
    ? error
    : undefined;
}

/** The error when it says that the root's project takes no changes any more: it was archived, or its delete started. */
export function projectClosed(error: unknown): ApiError | undefined {
  return error instanceof ApiError &&
    (error.code === "project_archived" ||
      error.code === "project_deleting" ||
      error.code === "project_partly_deleted")
    ? error
    : undefined;
}

/** After a change was refused with `error`: reads again what can say why, so that the page says so too. For a project's
 *  own refusal that is the project, and then `files` only if it still has files to read. */
export async function lookAgain(
  qc: QueryClient,
  root: FileRoot,
  error: unknown,
  files: readonly unknown[],
) {
  const gone = error instanceof ApiError && error.code === "project_not_found";
  if (gone || projectClosed(error)) {
    if (root.rereadProject && !(await root.rereadProject(qc))) return;
  } else if (!filesUnavailable(error)) return;
  await qc.invalidateQueries({ queryKey: files });
}

const needsRepair = (error: ApiError) => error.code === "files_blocked";

/** The server's sentence, with the folder's path in it as mono. */
function Reason({ error }: { error: ApiError }) {
  if (!needsRepair(error)) return visibleControls(error.message);
  const [before, path, after] = error.message.split(/(shared\/\S+)/);
  return (
    <>
      {before}
      {path && <code>{path}</code>}
      {after}
    </>
  );
}

/** A change that was refused: what failed ("Couldn't save."), then why. */
export function RefusedChange({ what, error }: { what: string; error: ApiError }) {
  return (
    <>
      {what} <Reason error={error} />
    </>
  );
}

function Line({ error }: { error: ApiError }) {
  const repair = needsRepair(error);
  return (
    <p
      className={`min-w-0 max-w-full text-[0.8125rem] leading-[1.125rem] [overflow-wrap:anywhere] ${repair ? "" : "text-muted-foreground"}`}
    >
      {repair ? <Reason error={error} /> : KEEPS_TRYING}
    </p>
  );
}

const AlertIcon = ({ className }: { className: string }) => (
  <CircleAlert aria-hidden="true" className={`size-3.5 shrink-0 ${className}`} />
);

/** Above an open file's strip while its edits are held: the block's line, without the block. */
export function UnavailableNotice({ error }: { error: ApiError }) {
  return (
    <div className="flex items-start gap-1.5 py-1">
      {needsRepair(error) && <AlertIcon className="mt-0.5" />}
      <Line error={error} />
    </div>
  );
}

/** In place of the tree and the pane while the files can't be shown. Focus that was in what it replaces comes to its
 *  heading. */
export function FilesUnavailable({
  error,
  replaces,
  onRetry,
  children,
}: {
  error: ApiError;
  /** The element that held what the block replaces. */
  replaces: RefObject<HTMLElement | null>;
  onRetry(): Promise<unknown>;
  /** Above the block: what is left of the changes made here. */
  children?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [retrying, setRetrying] = useState(false);
  // Read in the block's first render: what it replaces is still on the page then.
  const [hadFocus] = useState(() => replaces.current?.contains(document.activeElement) === true);
  useLayoutEffect(() => {
    // A field that stays above the block has taken its focus back already.
    if (hadFocus && document.activeElement === document.body) heading.current?.focus();
  }, [hadFocus]);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only keeps the browser from opening a dropped file
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
      }}
      onDrop={(e) => e.preventDefault()}
    >
      {children}
      <div className="m-auto flex w-full max-w-sm flex-col items-center gap-2 py-8 text-center">
        <h2
          ref={heading}
          tabIndex={-1}
          className="max-w-full font-heading text-base leading-5 font-semibold tracking-[-0.01em] outline-none"
        >
          {needsRepair(error) && <AlertIcon className="mr-1.5 inline-block align-[-2px]" />}
          {HEADING}
        </h2>
        <Line error={error} />
        <Button
          variant="outline"
          size="sm"
          // As wide as "Retrying…" with its spinner.
          className="min-w-28"
          aria-disabled={retrying || undefined}
          onClick={() => {
            if (retrying) return;
            setRetrying(true);
            void onRetry().finally(() => setRetrying(false));
          }}
        >
          {retrying && <Spinner />}
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      </div>
    </div>
  );
}

const FIRST_ROW = "[data-path]:not([role=treeitem])";
/** Where focus goes with no row to take it: the open file's or folder's name, or the empty state's heading. */
const NAME = "h2[tabindex='-1']";
/** The pane's skeleton: rows may still come. */
const LOADING = "[data-pane-loading]";

/** Whether the query's current answer is one the server gave about this path: its content, or what is wrong with the
 *  path itself. Not an answer kept from before, a server failure or a lost connection. */
export function serverAnswered(q: {
  isFetchedAfterMount: boolean;
  isSuccess: boolean;
  error: unknown;
}): boolean {
  if (!q.isFetchedAfterMount) return false;
  if (q.isSuccess) return true;
  return q.error instanceof ApiError && q.error.status < 500 && !filesUnavailable(q.error);
}

/** When the files are back: says so once, and moves focus that was in the block to the first row. */
export function FilesBack({
  blocked,
  back,
  answered,
  path,
  body,
}: {
  /** The block shows. */
  blocked: boolean;
  /** The files show. */
  back: boolean;
  /** The server has answered for the open path. */
  answered: boolean;
  path: string;
  body: RefObject<HTMLElement | null>;
}) {
  // Undefined until a block. `owed`: still to be said. `at`: the path it is said on, until another is opened.
  const [news, setNews] = useState<{ owed: boolean; at?: string }>();
  if (blocked) {
    if (!news?.owed) setNews({ owed: true });
  } else if (news?.owed && back && answered) {
    setNews({ owed: false, at: path });
  } else if (news?.at !== undefined && news.at !== path) {
    setNews({ owed: false });
  }
  const focusWasIn = useRef(false);
  const moveFocus = useRef(false);

  useEffect(() => {
    const el = body.current;
    if (!blocked || !el) return;
    // The block takes focus as it mounts, before this listens.
    focusWasIn.current = el.contains(document.activeElement);
    const onFocus = (e: FocusEvent) => {
      focusWasIn.current = el.contains(e.target as Node);
    };
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocus);
      moveFocus.current = focusWasIn.current;
    };
  }, [blocked, body]);

  useEffect(() => {
    const el = body.current;
    if (!back || !moveFocus.current || !el) return;
    moveFocus.current = false;
    // The listing comes after the page's own answer: watched until it is there, or focus has gone elsewhere.
    const settle = () => {
      if (document.activeElement !== document.body) return true;
      const target =
        el.querySelector<HTMLElement>(FIRST_ROW) ??
        (el.querySelector(LOADING) ? null : el.querySelector<HTMLElement>(NAME));
      target?.focus();
      return target !== null;
    };
    if (settle()) return;
    const observer = new MutationObserver(() => {
      if (settle()) observer.disconnect();
    });
    observer.observe(el, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [back, body]);

  // On the page since the block came: a live region says only what changes in it.
  if (!news) return null;
  return (
    <p role="status" className="sr-only">
      {news.at === path && BACK}
    </p>
  );
}
