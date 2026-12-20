import type { MessageAttachment } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CalendarClock, Clock } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AttributedSender } from "@/components/attributed-sender";
import { Markdown } from "@/components/markdown/markdown";
import { clampSource, longestFence } from "@/components/markdown/split-blocks";
import { Spinner } from "@/components/ui/spinner";
import { SystemMark } from "@/components/wordmark";
import { useHandle } from "@/features/agents/use-agent-index";
import { useOwnerLabel } from "@/features/principals/use-principal";
import { ScheduleBadge } from "@/features/schedules/schedule-badge";
import { RedirectMark } from "@/features/sessions/redirect-mark";
import { agentsListQueryOptions, agentsQueryOptions, endedMoreQueryOptions } from "./api";
import { AttachmentList } from "./attachment-list";
import { formatTime } from "./format";
import { useLongPressRegion } from "./long-press-region";
import { rowOf } from "./row-of";
import { type PartyKind, type SenderKind, SpeakerLine } from "./speaker-line";
import { stripAttachedLines } from "./uploads";
import { refOfWho, whoHandle } from "./who";

/** The `FixLink` underline: visible and muted, turning signal on hover. */
export const LINK_CLASS =
  "underline underline-offset-4 decoration-muted-foreground hover:decoration-ring";

/** One active agent's display name (cached list): `null` when the ref isn't active, `undefined`
 *  until the list has loaded. */
/** A reason that starts a sentence ("Connecting to gpu-box…") reads lowercase after a colon; one that starts with a name stays. */
const afterColon = (reason: string): string =>
  reason.startsWith("Connecting to ") ? `c${reason.slice(1)}` : reason;

export function useAgentName(agentRef: string): string | null | undefined {
  // A primitive select: every agent_status frame patches the list, but a link only re-renders when
  // its own name changes.
  const select = useCallback(
    (agents: { ref: string; displayName: string }[]) =>
      agents.find((a) => a.ref === agentRef)?.displayName ?? null,
    [agentRef],
  );
  return useQuery({ ...agentsQueryOptions, select }).data;
}

/** Ref -> an ended agent's display name, or null when it was archived (it stays unlinked). */
const toEnded = (agents: { ref: string; displayName: string; terminatedAt?: string }[]) =>
  new Map(agents.map((a) => [a.ref, a.terminatedAt ? a.displayName : null]));

/**
 * How to show an agent (S7 UI design §4.4): from the active list, else from the ended list (fetched
 * only when it isn't active). A terminated agent keeps its link and name (its read-only session
 * is worth opening); an archived or unknown one is plain text. An agent in neither list while
 * older ended agents exist beyond the newest 200 may be an old terminated one: it keeps the link
 * (the session route resolves any ref), without a name. `link` until the lists have loaded.
 */
const ENDED_LOOKUP_STALE_MS = 30_000;
function useAgentLinkTarget(agentRef: string, known: boolean): { link: boolean; display?: string } {
  const active = useAgentName(agentRef);
  // `known`: the caller has the agent from the principals cache (a session is in no agents list), so it is a link.
  const needEnded = active === null && !known;
  // Many links share this lookup as a timeline fills: one fetch serves them for a while, and a
  // terminated frame invalidates it anyway (status-frames.ts).
  const ended = useQuery({
    ...agentsListQueryOptions("only"),
    select: toEnded,
    enabled: needEnded,
    staleTime: ENDED_LOOKUP_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const { data: more } = useQuery(endedMoreQueryOptions);
  if (!needEnded) return { link: true, display: active ?? undefined };
  // A failed lookup falls back to S6's plain text for anything not active.
  if (!ended.data) return { link: !ended.isError };
  const display = ended.data.get(agentRef);
  if (display) return { link: true, display };
  return { link: display === undefined && more === true };
}

/** An agent's `@handle` in mono, as a link to its chat (resolved by `useAgentLinkTarget`). `name` adds
 *  " · Display name" when it is known. A hidden Chief of Staff is the attributed sender instead. */
export function AgentLink({
  agentRef,
  name = false,
  known = false,
}: {
  agentRef: string;
  name?: boolean;
  /** The principals cache has this agent (a live session, which the agents lists leave out): a link with no lookup. */
  known?: boolean;
}) {
  const { link, display } = useAgentLinkTarget(agentRef, known);
  const handle = useHandle(agentRef);
  const ownerLabel = useOwnerLabel(agentRef);
  // A Chief of Staff the viewer can't see: its owner label, never a handle or a link to its pages (vis §5.1).
  if (ownerLabel !== undefined)
    return <AttributedSender principalRef={agentRef} ownerLabel={ownerLabel} size="inline" />;
  if (!link) return <span className="font-mono text-foreground">@{handle}</span>;
  return (
    <>
      <Link
        to="/agents/$ref/chat"
        params={{ ref: agentRef }}
        aria-label={`Open @${handle}'s chat`}
        className={`font-mono text-foreground ${LINK_CLASS}`}
      >
        @{handle}
      </Link>
      {name && display && <span className="text-muted-foreground"> · {display}</span>}
    </>
  );
}

/** "Mon 23 Nov 09:00 UTC+01:00": the envelope's `due` read at its own offset (the zone's name isn't on the envelope). */
export function formatDue(due: string): string {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(due);
  const at = new Date(due);
  if (!m || Number.isNaN(at.getTime())) return due;
  const offMin = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(at.getTime() + offMin * 60_000))
      .map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  const off = offMin === 0 ? "UTC" : `UTC${m[1]}${m[2]}:${m[3]}`;
  return `${p.weekday} ${p.day} ${p.month} ${p.hour}:${p.minute} ${off}`;
}

/** Who scheduled a message, by the kind the envelope carries (`byKind`). */
function ScheduledBy({ by, kind }: { by: string; kind: PartyKind }) {
  const bare = whoHandle(by);
  const ref = refOfWho(by);
  return kind === "agent" && ref ? (
    <AgentLink agentRef={ref} />
  ) : (
    <span className="font-mono text-foreground">@{bare}</span>
  );
}

/** Incoming input (UI design §4.1): on the ground with a 1px rule edge and 6px radius, never a bubble.
 *  The sender line is generic (`from` + badges), never the raw envelope XML. A `system` message is a
 *  notice from Brownie itself (S5 UI design §3.5): sender "Brownie", never Urgent, never Caramel. */
export function MessageBlock(props: {
  /** The sender's handle, with or without its `@`. */
  from: string;
  /** What the sender is: the envelope's or the queue item's `fromKind`. */
  fromKind: SenderKind;
  system?: boolean;
  body: string;
  urgent?: boolean;
  at?: string;
  /** Held, not delivered yet: `reason` follows "Not delivered yet:"; `text` replaces the whole line. */
  queued?: { reason?: string; text?: string };
  /** Not delivered. */
  failed?: boolean;
  /** S8: the task badge of a task message, after the sender. */
  badge?: ReactNode;
  /** S9: a scheduled message: sender "Scheduler", the schedule badge, who wrote it, and the notes. */
  scheduled?: {
    key: string;
    by?: string | undefined;
    /** What `by` is (the envelope's `byKind`). */
    byKind?: PartyKind | undefined;
    /** ISO 8601 with the schedule zone's offset (the envelope's `due`). */
    due?: string | undefined;
    late?: boolean | undefined;
    firings?: number | undefined;
  };
  /** U3 §7.6: a queued (or sending) block, its body clamped at three lines. */
  brief?: boolean;
  /** U3 §6.4: Cancel on a held message you sent, at the end of the sender line. */
  action?: ReactNode;
  /** U3 §13.2: an optimistic send, in the delivered card's shape with its body muted and named
   *  "Sending"; `label` ("Sending…") takes the time's place once the POST is slow. */
  sending?: { label?: ReactNode };
  /** U3 §13.5: the message's confirmed uploads (the envelope's list), shown as chips; their
   *  `[attached: …]` lines are hidden. Needs `agentRef` for the previews. */
  attachments?: readonly MessageAttachment[] | undefined;
  agentRef?: string;
  /** B3 §8.3: the archived session this was meant for (the envelope's `redirectedFrom`, a mention), delivered here. */
  redirectedFrom?: string | undefined;
}) {
  const region = useLongPressRegion();
  const {
    from,
    fromKind,
    system,
    body,
    urgent,
    at,
    queued,
    failed,
    badge,
    scheduled,
    action,
    sending,
    brief,
    attachments,
    agentRef,
    redirectedFrom,
  } = props;
  const redirectRef = redirectedFrom ? refOfWho(redirectedFrom) : undefined;
  // Only the lines of this message's own uploads go; a typed `[attached: …]` stays text.
  // The chips render only with a agentRef: without them the lines stay, so no file ever disappears.
  const chips = attachments?.length && agentRef ? attachments : undefined;
  const shown = useMemo(() => stripAttachedLines(body, chips), [body, chips]);
  const notes = scheduled
    ? [
        ...(scheduled.late && scheduled.due
          ? [`due ${formatDue(scheduled.due)} · delivered late`]
          : []),
        ...(scheduled.late && !scheduled.due ? ["delivered late"] : []),
        ...((scheduled.firings ?? 1) > 1 ? [`covers ${scheduled.firings} runs`] : []),
      ]
    : [];
  const status = sending ? (
    sending.label ? (
      <span className="flex items-center gap-1 text-muted-foreground">
        <Spinner size="text" />
        {sending.label}
      </span>
    ) : null
  ) : queued ? (
    <span className="flex items-center gap-1 text-muted-foreground">
      <Clock aria-hidden="true" className="size-3.5" />
      {queued.text ??
        (queued.reason ? `Not delivered yet: ${afterColon(queued.reason)}` : "Not delivered yet")}
    </span>
  ) : null;
  // A delivered Brownie notice is no card: a quiet line with the Brownie mark and its badge, the
  // body two muted lines clamped with Show all (U3 §7.2), so an assignment's brief isn't swallowed.
  if (system && !queued && !sending)
    return (
      <div data-message-block data-notice className="text-[0.8125rem] leading-[1.125rem]">
        <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <SystemMark className="size-4" />
            Brownie
          </span>
          {badge}
          {at && <Time at={at} />}
        </div>
        <div
          data-message-body
          dir="auto"
          className="mt-0.5 pl-[22px] text-muted-foreground [--foreground:var(--muted-foreground)]"
        >
          {/* A notice's single newlines are its line breaks ("assigned you T-1" / "The task, …"). */}
          <LinesBody source={body} lines={2} className="[&_p]:whitespace-pre-line" />
        </div>
      </div>
    );
  const extras = (
    <>
      {scheduled && <ScheduleBadge scheduleKey={scheduled.key} />}
      {scheduled?.by && scheduled.byKind && (
        <span className="text-muted-foreground">
          by <ScheduledBy by={scheduled.by} kind={scheduled.byKind} />
        </span>
      )}
      {badge}
      {urgent && !system && <UrgentBadge />}
    </>
  );
  return (
    <div
      data-message-block
      {...(sending ? { role: "group", "aria-label": "Sending" } : {})}
      // pr-9: the row menu's ⋯ sits inside the card (U3 §7.5); queued and Sending cards keep the same
      // padding, so a body wraps the same before and after the handoff.
      className={`rounded-lg border bg-card py-2 pr-9 pl-3 ${queued ? "border-dashed border-input" : "border-border"}`}
    >
      {scheduled || system ? (
        // Scheduler and queued Brownie notices keep their own sender (S9, S5); a long-press region, as a
        // speaker line is (U4 §11.2).
        <div
          {...region}
          className="mb-1 flex flex-wrap items-center gap-x-2 text-[0.8125rem] leading-[1.125rem]"
        >
          <span className="flex items-center gap-1 text-foreground">
            {scheduled ? (
              <CalendarClock aria-hidden="true" className="size-3.5" />
            ) : (
              <SystemMark className="size-4" />
            )}
            {scheduled ? "Scheduler" : "Brownie"}
          </span>
          {extras}
          {status ?? (at ? <Time at={at} /> : null)}
          {action && <span className="ml-auto">{action}</span>}
        </div>
      ) : (
        <SpeakerLine from={from} fromKind={fromKind} at={at} status={status} action={action}>
          {extras}
        </SpeakerLine>
      )}
      {notes.length > 0 && (
        <p className="mb-1 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
          {notes.join(" · ")}
        </p>
      )}
      {failed && (
        <p className="mb-1 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
          Not delivered
        </p>
      )}
      {redirectRef && <RedirectMark sessionRef={redirectRef} />}
      {/* One wrapper either way, so a send becoming its queued item keeps the parsed body. The prose
          reads --foreground, so muting it means pointing that at the muted token. */}
      <div
        data-message-body
        dir="auto"
        className={
          sending ? "text-muted-foreground [--foreground:var(--muted-foreground)]" : undefined
        }
      >
        {brief ? <LinesBody source={shown} lines={3} /> : <ClampedMarkdown source={shown} />}
      </div>
      {chips && agentRef ? <AttachmentList agentRef={agentRef} attachments={chips} /> : null}
    </div>
  );
}

export function UrgentBadge() {
  return <span className="rounded-sm border border-border px-1.5 text-foreground">Urgent</span>;
}

function Time({ at }: { at: string }) {
  return (
    <time
      dateTime={at}
      title={new Date(at).toLocaleString()}
      className="shrink-0 text-muted-foreground tabular-nums"
    >
      {formatTime(at)}
    </time>
  );
}

/** What a clamped body renders while clamped (`clampSource`), well past its visible lines: a 64 KB
 *  body never lays out in full, and a code block, which `line-clamp` doesn't stop, stays short. */
const CUT_LINES = 12;
const CUT_CHARS = 1200;
/** Past this many rendered characters per line a body surely runs over its lines, so Show all is
 *  offered where nothing can be measured; once layout has measured the box, the measurement decides. */
const CHARS_PER_LINE = 120;
/** Literal classes per line count (Tailwind reads the source): the clamp, and a code plate capped at
 *  the box's height. A `pre` is its own formatting context, so `line-clamp` skips its lines and its
 *  clipped lines never reach the box's `scrollHeight`; inside its 24px of padding the cap shows about
 *  `lines - 1` code lines (13/1.55, about 20px each). Show all is offered for any fence longer. */
const CLAMP_CLASS = {
  2: "line-clamp-2 [&_pre]:max-h-12 [&_pre]:overflow-hidden",
  3: "line-clamp-3 [&_pre]:max-h-[4.5rem] [&_pre]:overflow-hidden",
} as const;

/**
 * A body shown as a few lines with Show all (U3 §7.2, §7.6): a Brownie notice's two muted lines, a
 * queued or sending message's three. The source is cut before rendering, and the box clamped; overflow
 * is measured after layout and again when the width changes. `className` (a notice's soft line
 * breaks) applies to the clamped box.
 */
function LinesBody({
  source,
  lines,
  className,
}: {
  source: string;
  lines: 2 | 3;
  className?: string;
}) {
  const [all, setAll] = useState(false);
  /** undefined until layout has measured the box (or where it can't: no layout). */
  const [overflows, setOverflows] = useState<boolean | undefined>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const cut = useMemo(() => clampSource(source, CUT_LINES, CUT_CHARS), [source]);
  const long = useMemo(
    () => cut !== undefined || clampSource(source, lines, lines * CHARS_PER_LINE) !== undefined,
    [source, cut, lines],
  );
  // A fence the capped plate can't show whole: offered however the box measures.
  const longCode = useMemo(() => longestFence(source) >= lines, [source, lines]);
  useLayoutEffect(() => {
    const el = box.current;
    if (all || !el) return;
    // The box, and each capped plate on its own: a plate's hidden lines never reach the box.
    const over = (n: HTMLElement) => n.scrollHeight > n.clientHeight + 1;
    const measure = () =>
      setOverflows(
        el.clientHeight > 0
          ? over(el) || [...el.querySelectorAll<HTMLElement>("pre")].some(over)
          : undefined,
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [all]);
  const more = !all && (cut !== undefined || longCode || (overflows ?? long));
  return (
    <>
      <div
        ref={box}
        className={[all ? undefined : CLAMP_CLASS[lines], className].filter(Boolean).join(" ")}
      >
        <Markdown source={all ? source : (cut ?? source)} variant="detail" />
      </div>
      {more && <ShowAll onShow={() => setAll(true)} />}
    </>
  );
}

/** "Show all", a `data-expands` toggle: the timeline's click capture anchors its row before the body
 *  expands. The button unmounts, so focus moves to the row first, without scrolling it into view:
 *  nothing above moves. */
export function ShowAll({ onShow }: { onShow(): void }) {
  return (
    <button
      type="button"
      data-expands
      onClick={(e) => {
        // `rowOf`: a body control (a tool body's) belongs to the row above it, not an ancestor.
        rowOf(e.currentTarget)?.focus({ preventScroll: true });
        onShow();
      }}
      className="mt-1 text-[0.8125rem] text-muted-foreground underline-offset-4 hover:underline"
    >
      Show all
    </button>
  );
}

const CLAMP_LINES = 40;

/** Message, outgoing and spawn bodies (U3 §7.6; agent text stays unclamped) clamp at 40 lines or 4,000
 *  rendered characters, whichever comes first, cut at a block boundary with "Show all" (bodies may be
 *  up to 64 KB); update parts clamp at 8 lines. "Show all" is a `data-expands` toggle: the timeline's
 *  click capture calls `expandAnchor` on its row before this expands, so nothing above moves. */
export function ClampedMarkdown({
  source,
  limit = CLAMP_LINES,
  variant = "detail",
}: {
  source: string;
  limit?: number;
  variant?: "default" | "detail";
}) {
  const [all, setAll] = useState(false);
  const clamped = useMemo(() => clampSource(source, limit), [source, limit]);
  if (all || clamped === undefined) return <Markdown source={source} variant={variant} />;
  return (
    <>
      <Markdown source={clamped} variant={variant} />
      <ShowAll onShow={() => setAll(true)} />
    </>
  );
}
