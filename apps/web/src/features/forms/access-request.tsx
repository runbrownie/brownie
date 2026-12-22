import {
  ApiError,
  accessOutcomeWord,
  approvingGives,
  blockerLine,
  capabilityHeading,
  type FormRequestView,
} from "@brownie/shared";
import {
  Check,
  CircleAlert,
  Clock,
  SlidersHorizontal,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import {
  type FocusEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { Mention } from "@/components/mention/mention";
import { Button } from "@/components/ui/button";
import { UntrustedReason } from "@/components/untrusted-text";
import { useHandleText } from "@/features/principals/use-principal";
import { isCoarsePointer } from "@/lib/send-key";
import { useSelfRef } from "@/lib/session";
import { cn } from "@/lib/utils";
import { notOpenOf, useApprove, useDeclineForm, useFormRequest } from "./api";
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
  RestartLine,
  Stamp,
  SwapLabel,
  stateWord,
} from "./request-shell";

type AccessView = FormRequestView & {
  kind: "access";
  capability: NonNullable<FormRequestView["capability"]>;
};

/**
 * An access request (spec §5.6): the form card's sibling for `request_access`. It shares the shell (Open until, the
 * decline row, the not-open line, the resolved entry's glyph line and restart line) and differs in what it asks:
 * Approve, never the default focus and with no ⌘/Ctrl+Enter, and a list of what approving gives. The chat's and the
 * Inbox's view carry no blocker; the open card reads `GET /api/form-requests/:id` for it.
 */
export function AccessRequest({
  request,
  agentRef,
  place,
  autoFocus = true,
  live,
}: {
  request: FormRequestView & { kind: "access" };
  agentRef: string;
  place: "chat" | "inbox";
  /** In the Inbox: false while the pane was reached by a j/k sweep, so the list keeps focus; it focuses once true. */
  autoFocus?: boolean;
  live?: boolean;
}) {
  const [local, setLocal] = useState<{ view?: FormRequestView; notOpen?: NotOpen; byUs?: boolean }>(
    {},
  );
  const wasOpen = useRef(request.state === "open");
  const focusInside = useRef(false);
  // The open card's own copy: the only view that computes the blocker. After a 409 it says what resolved the request.
  const fetched = useFormRequest(
    request.id,
    request.state === "open" || local.notOpen !== undefined,
  ).data;
  let view: FormRequestView = request;
  if (local.view) view = local.view;
  else if (request.state !== "open") view = request;
  else if (fetched && fetched.state !== "open") view = fetched;
  else if (local.notOpen) view = withNotOpen(request, local.notOpen);
  const onResolved = useCallback((v: FormRequestView) => setLocal({ view: v, byUs: true }), []);
  const onNotOpen = useCallback((n: NotOpen, byUs: boolean) => setLocal({ notOpen: n, byUs }), []);
  const resolved = view.state !== "open" && wasOpen.current;

  return (
    <section data-form-request="" data-live={live ? "" : undefined} className="min-w-0">
      <div role="status" aria-live="polite">
        {local.notOpen ? (
          <p className="mb-1 text-[0.8125rem] text-foreground">
            <NotOpenLine n={local.notOpen} agentRef={agentRef} />
          </p>
        ) : resolved ? (
          <span className="sr-only">{stateWord(view)}</span>
        ) : null}
      </div>
      {view.state === "open" && view.capability ? (
        <OpenAccess
          request={{ ...view, kind: "access", capability: view.capability }}
          blocker={fetched?.blocker ?? request.blocker}
          unsupported={fetched?.unsupported}
          unsupportedRunner={fetched?.unsupportedRunner}
          agentRef={agentRef}
          place={place}
          autoFocus={autoFocus}
          focusInside={focusInside}
          onResolved={onResolved}
          onNotOpen={onNotOpen}
        />
      ) : (
        <AccessEntry
          view={view}
          agentRef={agentRef}
          focusOnMount={local.byUs === true || focusInside.current}
        />
      )}
    </section>
  );
}

function OpenAccess({
  request,
  blocker,
  unsupported,
  unsupportedRunner,
  agentRef,
  place,
  autoFocus,
  focusInside,
  onResolved,
  onNotOpen,
}: {
  request: AccessView;
  blocker: FormRequestView["blocker"];
  unsupported: FormRequestView["unsupported"];
  unsupportedRunner: FormRequestView["unsupportedRunner"];
  agentRef: string;
  place: "chat" | "inbox";
  autoFocus: boolean;
  /** Whether focus was inside when the card went away, so the resolved entry takes it. */
  focusInside: { current: boolean };
  onResolved(v: FormRequestView): void;
  onNotOpen(n: NotOpen, byUs: boolean): void;
}) {
  const [s, dispatch] = useReducer(reducer, [], initialState);
  // A 409 `cannot_approve`'s human line holds Approve; any other failed send only says so.
  const [refused, setRefused] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const uid = useId();
  const handle = useHandleText()(agentRef);
  const approve = useApprove(request.id, agentRef);
  const decline = useDeclineForm(request.id, agentRef);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const approveRef = useRef<HTMLButtonElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  const refocusApprove = useRef(false);
  const refocusDecline = useRef(false);

  // Spec §5.6: the Inbox pane on a fine pointer focuses the heading, on mount and once a j/k-reached pane is opened.
  // Never Approve, and never in the chat.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount, and when autoFocus turns on
  useEffect(() => {
    if (place === "inbox" && autoFocus && !isCoarsePointer())
      headingRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  useLayoutEffect(() => {
    if (s.phase === "open" && refocusDecline.current) {
      refocusDecline.current = false;
      declineRef.current?.focus();
    }
    if (refocusApprove.current) {
      refocusApprove.current = false;
      approveRef.current?.focus();
    }
  });

  // The blocker the server found before any click is not an error (nothing failed, and the person can't fix it): a
  // warning line. A 409 after a click, or a failed send, is crimson.
  const blockerText = blocker
    ? blockerLine(blocker, `@${handle}`, unsupported, unsupportedRunner)
    : null;
  const held = refused ?? blockerText;
  const warn = refused === null && blockerText !== null;
  const line = held ?? failed;
  const pending = approve.isPending;
  const declining = s.phase === "declining" || s.phase === "declineSubmitting";

  const send = (e: FormEvent) => {
    e.preventDefault();
    if (pending || held || s.phase !== "open") return;
    setFailed(null);
    approve.mutate(undefined, {
      onSuccess: onResolved,
      onError: (err) => {
        const n = notOpenOf(err);
        if (n) return onNotOpen(n, true);
        refocusApprove.current = true;
        // A blocker the server found: its human line (spec §5.6); another 409 or 400 (a config to repair, stale, built in): the server's own message; else the card's send failure.
        if (err instanceof ApiError && err.status === 409 && err.code === "cannot_approve")
          setRefused(err.message);
        else if (err instanceof ApiError && (err.status === 409 || err.status === 400))
          setFailed(err.message);
        else setFailed(MSG.sendFailed);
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
        if (n) return onNotOpen(n, true);
        if (err instanceof ApiError && err.status === 400)
          return dispatch({ type: "declineFailed", message: MSG.noteTooLong, noteError: true });
        dispatch({ type: "declineFailed", message: MSG.declineFailed });
      },
    });
  };
  const cancelDecline = () => {
    if (s.phase !== "declining") return;
    refocusDecline.current = true;
    dispatch({ type: "cancelDecline" });
  };
  const track = (inside: boolean) => (e: FocusEvent<HTMLFormElement>) => {
    focusInside.current = inside && e.currentTarget.contains(e.target);
  };

  const expires = expiryOf(request.createdAt);
  return (
    <form
      noValidate
      onSubmit={send}
      onFocus={track(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) focusInside.current = false;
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
          {capabilityHeading(request.capability)}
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
        <p className={NOTE}>
          Approving gives <Mention principalRef={agentRef} interactive={false} />
        </p>
        <ul className="grid list-disc gap-0.5 pl-5 text-sm leading-[1.375rem] text-foreground [overflow-wrap:anywhere]">
          {approvingGives(request.capability).map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      {line ? (
        <p
          id={`${uid}-line`}
          role={warn ? "status" : "alert"}
          className={cn(
            "flex items-start gap-1.5 text-[0.8125rem]",
            warn ? "text-foreground" : "text-destructive",
          )}
        >
          {warn ? (
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
          ) : (
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span className="min-w-0 [overflow-wrap:anywhere]">{line}</span>
        </p>
      ) : null}
      {declining ? (
        <DeclineRow
          id={`${uid}-decline`}
          handle={handle}
          state={s}
          onNote={(value) => dispatch({ type: "note", value })}
          onDecline={sendDecline}
          onCancel={cancelDecline}
        />
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
          <Button
            ref={approveRef}
            type="submit"
            inForm
            aria-disabled={pending || held !== null || undefined}
            aria-busy={pending || undefined}
            aria-describedby={line ? `${uid}-line` : undefined}
          >
            <SwapLabel busy={pending} idle="Approve" pending="Approving…" />
          </Button>
          <Button
            ref={declineRef}
            type="button"
            variant="ghost"
            inForm
            aria-disabled={pending || undefined}
            onClick={() => !pending && dispatch({ type: "openDecline" })}
          >
            Decline
          </Button>
          <OpenUntil at={expires} />
        </div>
      )}
      {declining ? (
        <div className="flex justify-end max-sm:mt-1 max-sm:justify-start">
          <OpenUntil at={expires} />
        </div>
      ) : null}
    </form>
  );
}

/** The resolved entry's head, "<State> · <capability> · <time>", with its glyph (spec §5.6's table). */
function AccessEntry({
  view,
  agentRef,
  focusOnMount,
}: {
  view: FormRequestView;
  agentRef: string;
  focusOnMount: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const headId = useId();
  const self = useSelfRef();
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, []);
  const name = view.capability ? capabilityHeading(view.capability) : "";
  const onAlready = view.outcome === "already_on";
  const resolvedAt =
    view.state === "expired" ? (view.resolvedAt ?? expiryOf(view.createdAt)) : view.resolvedAt;
  const word = view.state === "open" ? "" : accessOutcomeWord(view.state, view.outcome);
  const Icon =
    view.state === "declined"
      ? X
      : view.state === "expired"
        ? Clock
        : view.state === "withdrawn"
          ? Undo2
          : onAlready
            ? SlidersHorizontal
            : Check;
  let by: ReactNode = null;
  if (onAlready) {
    const who = view.resolvedBy;
    by = (
      <p className={cn(LINE, "pl-5")}>
        Turned on by{" "}
        {who === undefined || who === null ? "Brownie" : who.ref === self ? "you" : who.name}
      </p>
    );
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a history entry named by its line, not a form fieldset
    <div
      ref={ref}
      role="group"
      aria-labelledby={headId}
      tabIndex={-1}
      className="grid min-w-0 gap-1 rounded-[4px] py-[5px] focus-visible:outline-2 focus-visible:outline-ring"
    >
      <p id={headId} className={cn(LINE, "text-pretty")}>
        <Glyph Icon={Icon} />
        <span>
          {word} · {name}
          <Stamp when={at(resolvedAt)} />
        </span>
      </p>
      {by}
      <RestartLine view={view} agentRef={agentRef} />
      {view.state === "declined" && view.declineNote ? (
        <p className={cn(LINE, "pl-5")}>
          <UntrustedReason text={`“${view.declineNote}”`} />
        </p>
      ) : null}
    </div>
  );
}
