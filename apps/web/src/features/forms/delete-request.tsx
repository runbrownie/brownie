import {
  ApiError,
  accessOutcomeWord,
  type FormRequestView,
  type Project,
  typedNameMatches,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Clock, Undo2, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { DelayedSpinner } from "@/components/delayed-spinner";
import { Elapsed } from "@/components/elapsed";
import { TYPED_ACTION_WIDTH, TypedName } from "@/components/typed-confirm";
import { Button } from "@/components/ui/button";
import { UntrustedReason, visibleControls } from "@/components/untrusted-text";
import { useAttributedName, useHandleText } from "@/features/principals/use-principal";
import {
  afterDeleteOptions,
  fileCountOptions,
  projectOptions,
  projectsKey,
} from "@/features/projects/api";
import { serverSaid } from "@/features/projects/archive";
import {
  countedFiles,
  filesAndVersions,
  useFileCount,
} from "@/features/projects/delete-project-dialog";
import { refused, wasDeleted, wasRestored } from "@/features/projects/deletes";
import { isProjectGone } from "@/features/projects/project-not-found";
import { formatDay } from "@/features/session/format";
import { isCoarsePointer } from "@/lib/send-key";
import { cn } from "@/lib/utils";
import { formRequestKey, notOpenOf, useApprove, useDeclineForm, useFormRequest } from "./api";
import {
  declineNote,
  initialState,
  MSG,
  type NotOpen,
  noteTooLong,
  reducer,
  withNotOpen,
} from "./form-request-state";
import {
  at,
  Clamped,
  DeclineRow,
  expiryOf,
  Glyph,
  LINE,
  NOTE,
  NotOpenLine,
  OpenUntil,
  Stamp,
  SwapLabel,
  stateWord,
  useFieldInView,
} from "./request-shell";

/** The pending label shows the time that has passed from this long on. */
const SHOW_TIME_MS = 10_000;

type Deletion = FormRequestView & { deleting: NonNullable<FormRequestView["deleting"]> };
export const isDeletion = (r: FormRequestView): r is Deletion =>
  r.kind === "delete_project" && r.deleting !== null;

/**
 * A request to delete a project (projects spec §7): the access request's sibling, in the same shell. Approving takes the
 * project's typed name and starts the delete, which can take minutes. How it goes is read from the project, and how it
 * ended from the request.
 */
export function DeleteRequest({
  request,
  agentRef,
  place,
  autoFocus = true,
  live,
}: {
  request: Deletion;
  agentRef: string;
  place: "chat" | "inbox";
  /** In the Inbox: false while the pane was reached by a j/k sweep, so the list keeps focus; it focuses once true. */
  autoFocus?: boolean;
  live?: boolean;
}) {
  const [local, setLocal] = useState<{ view?: FormRequestView; notOpen?: NotOpen }>({});
  const wasOpen = useRef(request.state === "open");
  const focusInside = useRef(false);
  const fetched = useFormRequest(
    request.id,
    request.state === "open" || local.notOpen !== undefined,
  ).data;
  let view: FormRequestView = request;
  if (local.view) view = local.view;
  else if (request.state !== "open") view = request;
  else if (fetched && fetched.state !== "open") view = fetched;
  else if (local.notOpen) view = withNotOpen(request, local.notOpen);
  const onResolved = useCallback((v: FormRequestView) => setLocal({ view: v }), []);
  const onNotOpen = useCallback((n: NotOpen) => setLocal({ notOpen: n }), []);
  if (!isDeletion(view)) return null;
  // The entry says why one was withdrawn. It has no reason when the agent ended: the line stays, once that is read.
  const noReason =
    (view === fetched || view === request) &&
    view.deleting.outcome === null &&
    view.state !== "open";

  return (
    <section data-form-request="" data-live={live ? "" : undefined} className="min-w-0">
      <div role="status" aria-live="polite">
        {local.notOpen && (local.notOpen.state !== "withdrawn" || noReason) ? (
          <p className="mb-1 text-[0.8125rem] text-foreground">
            <NotOpenLine n={local.notOpen} agentRef={agentRef} />
          </p>
        ) : view.state !== "open" && wasOpen.current ? (
          <span className="sr-only">{stateWord(view)}</span>
        ) : null}
      </div>
      {view.state === "open" ? (
        <OpenDeletion
          request={view}
          agentRef={agentRef}
          place={place}
          autoFocus={autoFocus}
          focusInside={focusInside}
          onResolved={onResolved}
          onNotOpen={onNotOpen}
        />
      ) : (
        <DeletionEntry view={view} focusOnMount={focusInside.current} />
      )}
    </section>
  );
}

/**
 * Follows this card's approval from its answer until the project, read again after it, says whether the delete runs. An
 * answer that was lost or is a 5xx can come from a delete that runs, so it is no failure by itself.
 */
function useAfterApproval(projectId: string, noRun: (now: Project) => void) {
  const qc = useQueryClient();
  const [since, setSince] = useState<string | null>(null);
  const { data: now } = useQuery({
    ...afterDeleteOptions(projectId, since ?? ""),
    enabled: since !== null,
  });
  const told = useRef(noRun);
  useLayoutEffect(() => {
    told.current = noRun;
  });
  useEffect(() => {
    if (since === null || !now) return;
    let here = true;
    const { queryKey } = projectOptions(projectId);
    // A read that began before the approval may still show an earlier delete that stopped, or none.
    void qc.cancelQueries({ queryKey, exact: true }).then(() => {
      if (!here) return;
      qc.setQueryData(queryKey, now);
      setSince(null);
      if (now.deletion?.state !== "running") told.current(now);
      // It may have ended before this read was here.
      void qc.invalidateQueries({ queryKey: projectsKey });
    });
    return () => {
      here = false;
    };
  }, [qc, projectId, since, now]);
  return {
    waiting: since !== null,
    look: useCallback(() => {
      setSince(new Date().toISOString());
      // The project may be gone already.
      void qc.invalidateQueries({ queryKey: projectsKey });
    }, [qc]),
  };
}

function OpenDeletion({
  request,
  agentRef,
  place,
  autoFocus,
  focusInside,
  onResolved,
  onNotOpen,
}: {
  request: Deletion;
  agentRef: string;
  place: "chat" | "inbox";
  autoFocus: boolean;
  /** Whether focus was inside when the card went away, so the resolved entry takes it. */
  focusInside: { current: boolean };
  onResolved(v: FormRequestView): void;
  onNotOpen(n: NotOpen): void;
}) {
  const qc = useQueryClient();
  const projectId = request.deleting.projectId ?? "";
  const {
    data: project,
    error,
    isPending,
  } = useQuery({
    ...projectOptions(projectId),
    enabled: projectId !== "",
  });
  const deletion = project?.deletion;
  const running = deletion?.state === "running";
  const count = useFileCount(projectId, !!project?.archived && !running);
  const [s, dispatch] = useReducer(reducer, [], initialState);
  const [typed, setTyped] = useState("");
  /** When this card's approval was sent, as an ISO time. */
  const [sentAt, setSentAt] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  /** What the line says came of this person's own click, so it is an alert. */
  const [clicked, setClicked] = useState(false);
  /** An approval of this card is out, and what came of it isn't known yet. */
  const awaited = useRef(false);
  const uid = useId();
  const handle = useHandleText()(agentRef);
  const approve = useApprove(request.id, agentRef);
  const decline = useDeclineForm(request.id, agentRef);
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  const runningRef = useRef<HTMLParagraphElement>(null);
  const refocusDecline = useRef(false);
  const inView = useFieldInView(formRef);

  // The name to type is the one the server compares with.
  const storedName = project?.name ?? request.deleting.name;
  const name = visibleControls(storedName);
  const couldnt = `Couldn't delete ${name}. Try again.`;
  const after = useAfterApproval(projectId, (now) => {
    awaited.current = false;
    if (!now.deletion) setFailed(couldnt);
  });
  const pending = approve.isPending || after.waiting;
  // Nothing is sent before the project is read: it may show a delete that runs.
  const held = pending || isPending;
  const declining = s.phase === "declining" || s.phase === "declineSubmitting";

  // Restored, or gone: the request has ended with it.
  const over = isProjectGone(error) || project?.archived === null;
  useEffect(() => {
    if (over) void qc.invalidateQueries({ queryKey: formRequestKey(request.id) });
  }, [over, qc, request.id]);
  // An earlier failure's words aren't true of a delete that has started since.
  // A run that no click here waits for is somebody else's, and so is how it ends.
  useEffect(() => {
    if (!running) return;
    setFailed(null);
    setClicked(awaited.current);
    awaited.current = false;
    dispatch({ type: "cancelDecline" });
  }, [running]);
  // As the access request: the Inbox pane on a fine pointer focuses the heading, and the chat nothing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount, and when autoFocus turns on
  useEffect(() => {
    if (place === "inbox" && autoFocus && !isCoarsePointer())
      headingRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  // What had the focus gave way to something else: it goes on to that. The decline row takes it by itself.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!focusInside.current || (active && active !== document.body)) return;
    if (running) runningRef.current?.focus();
    else if (!declining) (refocusDecline.current ? declineRef : deleteRef).current?.focus();
    refocusDecline.current = false;
  });

  const matches = typedNameMatches(typed, storedName);
  const send = () => {
    if (held || !matches || s.phase !== "open") return;
    // Safari doesn't focus a button that is clicked.
    deleteRef.current?.focus();
    setFailed(null);
    setClicked(true);
    setSentAt(new Date().toISOString());
    awaited.current = true;
    approve.mutate(typed, {
      // It is still open while the delete runs.
      onSuccess: (v) => (v.state === "open" ? after.look() : onResolved(v)),
      onError: (err) => {
        const n = notOpenOf(err);
        if (n) return onNotOpen(n);
        const code = err instanceof ApiError ? err.code : undefined;
        if (code === "project_deleting") {
          awaited.current = false;
          setClicked(false);
          return after.look();
        }
        if (!refused(err)) return after.look();
        awaited.current = false;
        setFailed(serverSaid(err) ?? couldnt);
        void qc.invalidateQueries({ queryKey: projectsKey });
        if (code === "project_name_mismatch") fieldRef.current?.focus();
      },
    });
  };
  const sendDecline = () => {
    if (s.phase !== "declining") return;
    dispatch({ type: "declineSubmit" });
    if (noteTooLong(s.note)) return;
    decline.mutate(declineNote(s.note), {
      onSuccess: onResolved,
      onError: (err) => {
        const n = notOpenOf(err);
        if (n) return onNotOpen(n);
        if (err instanceof ApiError && err.status === 400)
          return dispatch({ type: "declineFailed", message: MSG.noteTooLong, noteError: true });
        dispatch({ type: "declineFailed", message: MSG.declineFailed });
        if (err instanceof ApiError && err.code === "project_deleting") {
          // Somebody has approved it: the project shows the delete.
          dispatch({ type: "cancelDecline" });
          void qc.invalidateQueries({ queryKey: projectsKey });
        }
      },
    });
  };
  const cancelDecline = () => {
    if (s.phase !== "declining") return;
    refocusDecline.current = true;
    dispatch({ type: "cancelDecline" });
  };

  const line = pending || running ? null : (failed ?? (deletion ? couldnt : null));
  const noteId = `${uid}-note`;
  const lineId = `${uid}-line`;
  const describedBy = [matches ? "" : noteId, line ? lineId : ""].filter(Boolean).join(" ");
  const expires = expiryOf(request.createdAt);
  const files = filesAndVersions(count);
  return (
    <form
      ref={formRef}
      noValidate
      // Only the button sends it: Enter in the field doesn't.
      onSubmit={(e) => e.preventDefault()}
      onFocus={(e) => {
        inView(e);
        if (!focusInside.current)
          void qc.invalidateQueries({ queryKey: fileCountOptions(projectId).queryKey });
        focusInside.current = true;
      }}
      onBlur={(e) => {
        // When the whole window loses the focus, what had it here is still the active element.
        if (!e.currentTarget.contains(e.relatedTarget) && document.activeElement !== e.target)
          focusInside.current = false;
      }}
      aria-labelledby={`${uid}-title`}
      data-form-card=""
      className="grid min-w-0 gap-3 rounded-[6px] border border-border bg-card p-4 max-sm:p-3"
    >
      <div className="grid min-w-0 gap-1">
        <h3
          ref={headingRef}
          id={`${uid}-title`}
          tabIndex={-1}
          className="text-sm font-medium outline-none [overflow-wrap:anywhere]"
        >
          Delete the project “<bdi>{name}</bdi>”
        </h3>
        <Clamped
          text={request.reason}
          quoted
          className="text-sm text-muted-foreground"
          clampClassName="max-md:line-clamp-2"
          buttonClassName="md:hidden"
        />
      </div>
      <div className="grid min-w-0 gap-1">
        <p className={NOTE}>Approving deletes</p>
        <ul className="grid list-disc gap-0.5 pl-5 text-sm leading-[1.375rem] text-foreground [overflow-wrap:anywhere]">
          {project ? (
            <li>
              The folder <code>shared/{project.folder}</code>
            </li>
          ) : isPending ? (
            // Keeps the line's room, so nothing moves when the folder is known.
            <li aria-hidden="true" className="invisible">
              {"\u00a0"}
            </li>
          ) : null}
          <li>{files.charAt(0).toUpperCase() + files.slice(1)}</li>
        </ul>
        <p className="text-sm leading-[1.375rem] text-foreground">It can't be undone.</p>
        <ArchivedLine archived={project?.archived} loading={isPending} />
      </div>
      {line ? (
        <p
          id={lineId}
          role={clicked ? "alert" : "status"}
          className="flex items-start gap-1.5 text-[0.8125rem] text-destructive"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{line}</span>
        </p>
      ) : null}
      {deletion?.state === "running" ? (
        <RunningLine lineRef={runningRef} startedAt={deletion.startedAt} by={deletion.by} />
      ) : declining ? (
        <>
          <DeclineRow
            id={`${uid}-decline`}
            handle={handle}
            state={s}
            onNote={(value) => dispatch({ type: "note", value })}
            onDecline={sendDecline}
            onCancel={cancelDecline}
          />
          <div className="flex justify-end max-sm:mt-1 max-sm:justify-start">
            <OpenUntil at={expires} />
          </div>
        </>
      ) : (
        <>
          <div className="min-w-0 [&_input]:scroll-mb-[calc(var(--composer-h,0px)+1rem)] pointer-coarse:[&_input]:h-10">
            <TypedName
              name={storedName}
              value={typed}
              onChange={setTyped}
              disabled={held}
              inputRef={fieldRef}
              noteId={noteId}
            />
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
            <Button
              ref={deleteRef}
              type="button"
              variant="destructive"
              inForm
              aria-disabled={held || !matches || undefined}
              aria-busy={pending || undefined}
              aria-describedby={describedBy || undefined}
              className={TYPED_ACTION_WIDTH}
              onClick={send}
            >
              <SwapLabel
                busy={pending}
                idle="Delete project"
                pending={
                  <span>
                    Deleting…
                    {/* Its ticks aren't read out. */}
                    <span aria-hidden="true">
                      {pending && (
                        <Elapsed since={sentAt} hideUnderMs={SHOW_TIME_MS} before={"\u00a0"} />
                      )}
                    </span>
                  </span>
                }
              />
            </Button>
            <Button
              ref={declineRef}
              type="button"
              variant="ghost"
              inForm
              aria-disabled={held || undefined}
              onClick={() => !held && dispatch({ type: "openDecline" })}
            >
              Decline
            </Button>
            <OpenUntil at={expires} />
          </div>
        </>
      )}
    </form>
  );
}

/** "Archived 20 Dec by @penny." Keeps its room while the project loads. */
function ArchivedLine({
  archived,
  loading,
}: {
  archived: Project["archived"] | undefined;
  loading: boolean;
}) {
  const by = useAttributedName(archived?.by ?? null);
  if (!archived)
    return loading ? (
      <p aria-hidden="true" className={NOTE}>
        {"\u00a0"}
      </p>
    ) : null;
  return (
    <p className={cn(NOTE, "[overflow-wrap:anywhere]")}>
      Archived {formatDay(new Date(archived.at), new Date())}
      {by ? ` by ${by}` : ""}.
    </p>
  );
}

/** In place of the field and the buttons while the delete runs, whoever started it. */
function RunningLine({
  lineRef,
  startedAt,
  by,
}: {
  lineRef: { current: HTMLParagraphElement | null };
  startedAt: string;
  by: string | null;
}) {
  const who = useAttributedName(by);
  return (
    <p
      ref={lineRef}
      role="status"
      tabIndex={-1}
      className="rounded-[4px] text-sm text-muted-foreground tabular-nums [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ring"
    >
      {/* It keeps its room from the start, so the words don't move. */}
      <span aria-hidden="true" className="mr-1.5 inline-block size-3.5 align-[-2px]">
        <DelayedSpinner />
      </span>
      Deleting… · started {at(startedAt)}
      {who ? ` by ${who}` : ""}
    </p>
  );
}

/** What the entry says under its first line. */
function outcomeLine({ deleting, resolvedBy }: Deletion): string | null {
  const name = visibleControls(deleting.name);
  switch (deleting.outcome) {
    case "approved": {
      const files = countedFiles(deleting.files);
      if (!files) return `${name} is deleted.`;
      return `${name} and ${deleting.files?.more ? "" : "its "}${files} are deleted.`;
    }
    case "restored":
      return wasRestored(name);
    case "deleted":
      return resolvedBy
        ? `${name} was already deleted by ${visibleControls(resolvedBy.name)}.`
        : wasDeleted(name);
    case null:
      return null;
  }
}

/** The resolved entry: "<State> · Delete <project> · <time>", as the Inbox row says it, and what came of the project. */
function DeletionEntry({ view, focusOnMount }: { view: Deletion; focusOnMount: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const headId = useId();
  const lineId = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, []);
  const { state } = view;
  const resolvedAt = view.resolvedAt ?? (state === "expired" ? expiryOf(view.createdAt) : null);
  const line = outcomeLine(view);
  const Icon =
    state === "declined" ? X : state === "expired" ? Clock : state === "withdrawn" ? Undo2 : Check;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a history entry named by its line, not a form fieldset
    <div
      ref={ref}
      role="group"
      aria-labelledby={headId}
      aria-describedby={line ? lineId : undefined}
      tabIndex={-1}
      className="grid min-w-0 gap-1 rounded-[4px] py-[5px] focus-visible:outline-2 focus-visible:outline-ring"
    >
      <p id={headId} className={cn(LINE, "text-pretty")}>
        <Glyph Icon={Icon} />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {state === "open" ? "" : accessOutcomeWord(state, null)} · Delete{" "}
          <bdi>{visibleControls(view.deleting.name)}</bdi>
          <Stamp when={at(resolvedAt)} />
        </span>
      </p>
      {line ? (
        <p id={lineId} className={cn(LINE, "block pl-5 [overflow-wrap:anywhere]")}>
          {line}
        </p>
      ) : null}
      {state === "declined" && view.declineNote ? (
        <p className={cn(LINE, "pl-5")}>
          <UntrustedReason text={`“${view.declineNote}”`} />
        </p>
      ) : null}
    </div>
  );
}
