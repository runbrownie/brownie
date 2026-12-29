import {
  type AgentSummary,
  accessOutcomeWord,
  FORM_TTL_HOURS,
  type FormRequestView,
  formStateWord,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import {
  type FocusEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { FieldShell } from "@/components/field-shell";
import { Mention } from "@/components/mention/mention";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { UntrustedReason } from "@/components/untrusted-text";
import { agentIndex } from "@/features/agents/use-agent-index";
import { usePrincipalLookup } from "@/features/principals/use-principal";
import { agentsListQueryOptions } from "@/features/session/api";
import { formatClockTime } from "@/features/session/format";
import { isCoarsePointer } from "@/lib/send-key";
import { cn } from "@/lib/utils";
import type { CardState, NotOpen } from "./form-request-state";
import { secretReceivers } from "./form-request-state";

/** The polite region's word for a resolved view: a request that is approved says its outcome's own words (spec §5.6). */
export const stateWord = (v: FormRequestView) =>
  v.state === "open"
    ? ""
    : v.kind === "form"
      ? formStateWord(v.state)
      : accessOutcomeWord(v.state, v.outcome);

export const at = (iso: string | null | undefined) => (iso ? formatClockTime(iso, new Date()) : "");

/** When a request stops being open: 24 hours after it was made (spec §9.7); an expired one resolved then. */
export const expiryOf = (createdAt: string) =>
  new Date(new Date(createdAt).getTime() + FORM_TTL_HOURS * 3_600_000).toISOString();

/** Spec §9.4: the line a 409 `not_open` shows. */
export function NotOpenLine({ n, agentRef }: { n: NotOpen; agentRef: string }) {
  const when = at(n.resolvedAt);
  switch (n.state) {
    case "answered":
    case "provided":
      return when ? `Already answered at ${when}.` : "Already answered.";
    case "declined":
      return when ? `Already declined at ${when}.` : "Already declined.";
    case "expired":
      return when ? `This request expired at ${when}.` : "This request expired.";
    case "withdrawn":
      return (
        <>
          <Mention principalRef={agentRef} /> no longer needs this.
        </>
      );
  }
}

/**
 * A button's label that swaps for a pending one ("Submit" / "Sending…", "Approve" / "Approving…", with the spinner) and
 * keeps the button's width: both sit in one grid cell and the one not shown is invisible and hidden from assistive
 * technology, so the button is as wide as the wider and Decline beside it never moves.
 */
export function SwapLabel({
  busy,
  idle,
  pending,
}: {
  busy: boolean;
  idle: string;
  pending: ReactNode;
}) {
  const hide = (off: boolean) =>
    cn(
      "col-start-1 row-start-1 inline-flex items-center justify-center gap-1.5",
      off && "invisible",
    );
  return (
    <span className="inline-grid">
      <span aria-hidden={busy ? "true" : undefined} className={hide(busy)}>
        {idle}
      </span>
      <span aria-hidden={busy ? undefined : "true"} className={hide(!busy)}>
        <Spinner />
        {pending}
      </span>
    </span>
  );
}

export const NOTE = "text-[0.8125rem] text-muted-foreground";

/** A focused field in a tall card stays above the docked composer (and the phone keyboard over it). */
export const SCROLL_MARGIN = "scroll-mb-[calc(var(--composer-h,0px)+1rem)]";

export const CONTROL = "pointer-coarse:h-10";

/**
 * Spec §9.8: on a phone, a focused field scrolls into view above the keyboard and the composer (its scroll margin),
 * and again when the visual viewport resizes (the keyboard opening) while focus is in the card. One listener per card.
 * Answers what the card does when something in it takes the focus.
 */
export function useFieldInView(
  formRef: RefObject<HTMLFormElement | null>,
): (e: FocusEvent<HTMLFormElement>) => void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const lift = () => {
      const el = document.activeElement;
      if (isCoarsePointer() && el instanceof HTMLElement && formRef.current?.contains(el))
        el.scrollIntoView?.({ block: "nearest" });
    };
    vv.addEventListener("resize", lift);
    return () => vv.removeEventListener("resize", lift);
  }, [formRef]);
  return useCallback((e) => {
    if (isCoarsePointer()) (e.target as HTMLElement).scrollIntoView?.({ block: "nearest" });
  }, []);
}

export function OpenUntil({ at: iso }: { at: string }) {
  return (
    <span className={cn(NOTE, "ml-auto tabular-nums max-sm:ml-0")}>
      Open until <time dateTime={iso}>{at(iso)}</time>
    </span>
  );
}

export function DeclineRow({
  id,
  handle,
  state,
  onNote,
  onDecline,
  onCancel,
}: {
  id: string;
  handle: string;
  state: CardState;
  onNote(v: string): void;
  onDecline(): void;
  onCancel(): void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const sending = state.phase === "declineSubmitting";
  return (
    // Esc cancels from the note and from its buttons alike.
    // biome-ignore lint/a11y/noStaticElementInteractions: a key handler for the controls inside, not a control
    <div
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        onCancel();
      }}
      className="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1 max-sm:flex-col max-sm:items-stretch"
    >
      <div className="min-w-0 flex-1">
        <FieldShell
          name={id}
          label={
            <>
              Tell @{handle} why{" "}
              <span className="ml-1 font-normal text-muted-foreground">Optional</span>
            </>
          }
          help={`@${handle} will see this.`}
          error={state.noteError ?? (typeof state.failure === "string" ? state.failure : undefined)}
        >
          {(a) => (
            <Input
              ref={ref}
              id={a.id}
              aria-describedby={a.describedBy}
              aria-invalid={a.invalid || undefined}
              value={state.note}
              readOnly={sending}
              enterKeyHint="send"
              onChange={(e) => onNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                e.preventDefault();
                onDecline();
              }}
              className={cn(CONTROL, SCROLL_MARGIN)}
            />
          )}
        </FieldShell>
      </div>
      <div className="flex shrink-0 gap-2 pt-[1.375rem] max-sm:flex-col max-sm:pt-0">
        <Button
          type="button"
          variant="outline"
          inForm
          aria-disabled={sending || undefined}
          aria-busy={sending || undefined}
          onClick={onDecline}
        >
          <SwapLabel busy={sending} idle="Decline" pending="Declining…" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          inForm
          aria-disabled={sending || undefined}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Text clamped by `className`'s line clamp, with "Show all" once it overflows. */
export function Clamped({
  text,
  quoted = false,
  className,
  clampClassName,
  buttonClassName,
}: {
  text: string;
  /** Wrap the text in curly quotes that stay outside its own direction, so an RTL reason keeps its start. */
  quoted?: boolean;
  /** Always applied (the text's own style). */
  className: string;
  /** The line clamp, dropped by "Show all". */
  clampClassName: string;
  buttonClassName?: string;
}) {
  const [all, setAll] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `text` changes what fits, so it re-measures
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || all) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const o = new ResizeObserver(measure);
    o.observe(el);
    return () => o.disconnect();
  }, [all, text]);
  return (
    <div className="min-w-0">
      <p
        ref={ref}
        className={cn(
          "whitespace-pre-wrap [overflow-wrap:anywhere]",
          className,
          all ? undefined : clampClassName,
        )}
      >
        {quoted ? "“" : null}
        <UntrustedReason text={text} />
        {quoted ? "”" : null}
      </p>
      {overflows && !all ? (
        <button
          type="button"
          onClick={() => setAll(true)}
          className={cn(
            "mt-1 text-xs text-muted-foreground underline-offset-2 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-10 pointer-coarse:items-center",
            buttonClassName,
          )}
        >
          Show all
        </button>
      ) : null}
    </div>
  );
}

export const LINE =
  "flex min-w-0 items-start text-[0.8125rem] leading-[1.125rem] text-muted-foreground";

export function Glyph({ Icon }: { Icon: LucideIcon }) {
  return (
    <span aria-hidden="true" className="mr-2 inline-flex h-[1.125rem] shrink-0 items-center">
      <Icon className="size-3" />
    </span>
  );
}

/** A resolved line's " · time": the separator and the time never break apart (N13). The space before it stays a
 *  plain one (a screen reader's name keeps it); the line's `text-pretty` then wraps the word ahead of it too, so
 *  "· time" isn't left alone on the next line either. */
export function Stamp({ when }: { when: string | null | undefined }) {
  if (!when) return null;
  return (
    <>
      {" "}
      <span className="whitespace-nowrap">· {when}</span>
    </>
  );
}

/** How long after an answer its restart line may show (design §10.2): a restart still pending later isn't this one's. */
const RESTART_LINE_MS = 10 * 60_000;

/** Whether the clock is still before `at` (ms); re-renders once when it passes, by a timeout rather than a poll. */
function useBefore(at: number): boolean {
  const [, passed] = useReducer((n: number) => n + 1, 0);
  const before = Date.now() < at;
  useEffect(() => {
    if (!before) return;
    const t = setTimeout(passed, at - Date.now());
    return () => clearTimeout(t);
  }, [at, before]);
  return before;
}

/** A receiver restarts while its restart is pending and until its new process is up (`queued` is starting). */
const restartingNow = (a: AgentSummary | undefined) =>
  a !== undefined && (a.restartPending || a.status === "queued");

/**
 * "@dev is restarting to use it" (design §10.2, 13.8) under an answered entry with a secret: the receivers of this
 * request's secrets that the viewer can see and that are restarting now, within 10 minutes of the answer. Each leaves
 * the line once it runs again; the line goes with the last. Live statuses come from the agents list the sidebar reads.
 */
export function RestartLine({ view, agentRef }: { view: FormRequestView; agentRef: string }) {
  const resolvedMs = view.resolvedAt ? Date.parse(view.resolvedAt) : Number.NaN;
  const recent = useBefore(Number.isNaN(resolvedMs) ? 0 : resolvedMs + RESTART_LINE_MS);
  const key = recent ? secretReceivers(view, agentRef).join(" ") : "";
  const select = useCallback(
    (l: AgentSummary[]) => {
      const ix = agentIndex(l);
      return key === "" ? [] : key.split(" ").filter((r) => restartingNow(ix.get(r)));
    },
    [key],
  );
  const restarting = useQuery({
    ...agentsListQueryOptions("exclude"),
    refetchOnMount: false,
    select,
    enabled: key !== "",
  }).data;
  // A receiver the viewer can't see is left out, never named.
  const visible = usePrincipalLookup();
  const shown = key === "" ? [] : (restarting ?? []).filter((r) => visible(r) !== undefined);
  const [first, second] = shown;
  if (!first) return null;
  // N4: the pronoun follows how many secrets were provided, not how many receivers restart.
  const them = providedCount(view) > 1 ? "them" : "it";
  let line: ReactNode;
  if (!second)
    line = (
      <>
        <Mention principalRef={first} /> is restarting to use {them}
      </>
    );
  else if (shown.length === 2)
    line = (
      <>
        <Mention principalRef={first} /> and <Mention principalRef={second} /> are restarting to use
        them
      </>
    );
  else
    line = (
      <>
        <Mention principalRef={first} />, <Mention principalRef={second} /> and {shown.length - 2}{" "}
        more are restarting to use them
      </>
    );
  return (
    <p role="status" aria-live="polite" className={cn(LINE, "block pl-5")}>
      {line}
    </p>
  );
}

/** How many secret fields this request's answer provided (not skipped). */
const providedCount = (view: FormRequestView) =>
  view.fields.filter((f) => {
    const a = view.answers?.[f.name];
    return f.type === "secret" && a && "provided" in a;
  }).length;
