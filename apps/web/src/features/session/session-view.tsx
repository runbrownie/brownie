import type { AgentSummary, QueueItem } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { warmHighlighter } from "@/components/markdown/highlight";
import { ResourceNotFound } from "@/components/route-states";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentActions, useAgentShell } from "@/features/agents/agent-layout";
import { AgentArchivedNotice } from "@/features/agents/archived-notice";
import { useHandle } from "@/features/agents/use-agent-index";
import { useAgentSummary } from "@/features/agents/use-agent-summary";
import { SessionEndedNotice } from "@/features/sessions/session-ended-notice";
import { sessionQueryOptions } from "@/lib/session";
import { TurnActivity } from "./activity-line";
import { agentsListQueryOptions } from "./api";
import { commandsQueryOptions } from "./commands";
import { Composer, type ComposerHandle, focusReadOnly, TerminatedComposer } from "./composer";
import { childrenOf } from "./display-passes";
import { parseSendResults } from "./outgoing-message";
import { QueueItems } from "./queue-items";
import { rawTailRows } from "./raw-tail";
import type { Row } from "./rows";
import type { CancelledEntry } from "./session-state";
import { SpeakerProvider } from "./speaker-line";
import { holderOf, statusAnnouncement, waitsForHandback } from "./status-badge";
import { Timeline } from "./timeline";
import { recallText, uploadsFor, uploadsUsedSince } from "./uploads";
import { useReadFrom } from "./use-read-from";
import { useSession } from "./use-session";
import { refOfWho } from "./who";

export function SessionView({
  agentRef,
  eventSeq,
  messageId,
}: {
  agentRef: string;
  eventSeq?: number | undefined;
  messageId?: string | undefined;
}) {
  const { panel, raceNotice, adopted } = useAgentShell();
  const actions = useAgentActions();
  const s = useSession(agentRef, eventSeq, messageId);
  // The highlighter's import lands in idle time while the session opens, before any stream (U3 §11.4).
  useEffect(() => warmHighlighter(), []);
  const { data: me } = useQuery(sessionQueryOptions);
  // Cancel puts the message back into an empty box; Undo takes it out again if untouched (U3 §6.4).
  const composerRef = useRef<ComposerHandle>(null);
  const { cancelItem, undoCancel } = s;
  const onCancel = useCallback(
    (item: QueueItem) => {
      const body = item.body ?? "";
      // A command never comes back as text: Enter would send it as a message (U3 §13.3).
      const inBox = item.kind !== "raw" && (composerRef.current?.putBackIfEmpty(body) ?? false);
      cancelItem(
        item,
        inBox,
        inBox ? () => composerRef.current?.clearIfUnchanged(body) : undefined,
      );
    },
    [cancelItem],
  );
  const onUndo = useCallback(
    (id: string, entry: CancelledEntry) => {
      const body = entry.item.body ?? "";
      undoCancel(id, entry.inBox ? () => composerRef.current?.clearIfUnchanged(body) : undefined);
    },
    [undoCancel],
  );
  useReadFrom(agentRef, s.state.ordered.at(-1)?.at);
  const navigate = useNavigate();
  const qc = useQueryClient();
  // The `/` menu's list loads beside the session, never behind it (m11): an open menu reads the cache.
  useEffect(() => {
    void qc.prefetchQuery(commandsQueryOptions(agentRef));
  }, [qc, agentRef]);
  const loaded = s.state.agent;
  // The turn open when the session loaded: its activity line never fades (only a later turn's does).
  const [loadedTurn, setLoadedTurn] = useState<string | null>();
  if (loaded && loadedTurn === undefined)
    setLoadedTurn(loaded.turnOpen ? String(s.state.turnEpoch) : null);
  // The layout's agent (the cached list's summary until the detail loads) shows until the session has
  // loaded; its state takes over then. A summary the layout brought (a terminate, a pin, a refetch)
  // is adopted once, never an old one on a remount.
  const summary = useAgentSummary(agentRef);
  const handleNow = useHandle(agentRef);
  const agent = loaded ?? summary;
  const { adoptAgent } = s;
  const seenAdopted = useRef(adopted);
  useEffect(() => {
    if (adopted === seenAdopted.current) return;
    seenAdopted.current = adopted;
    if (adopted) adoptAgent(adopted.agent);
  }, [adopted, adoptAgent]);
  // The announcer hears the loaded agent only: a stale summary's status turning into the real one
  // isn't a transition.
  // The unmerged rows: a repeated failure folded into one timeline row is still announced (U3 §7.6).
  const announce = useAnnouncer(agent?.displayName ?? handleNow, loaded, s.rawRows, !!loaded);
  // Terminated while viewing (S7 UI design §5.3): by the spawner, another human or the TTL, never
  // by this human's own confirmed Terminate (that focuses Pin drive folder when the dialog closes).
  // Open popovers and dialogs close as their controls unmount; focus goes to the read-only line.
  const { selfTerminating } = actions;
  // The loaded status only: a stale list summary turning into the real status isn't a transition.
  const status = loaded?.status;
  const prevStatus = useRef(status);
  useEffect(() => {
    const was = prevStatus.current;
    prevStatus.current = status;
    if (status !== "terminated" || was === undefined || was === "terminated") return;
    if (!selfTerminating.current) focusReadOnly(false);
  }, [status, selfTerminating]);
  // An agent that couldn't load has no details: an open sheet would stay empty (the error states
  // have no toggle), so it closes.
  const failed = s.error?.code === "agent_not_found" || (!loaded && !!s.error);
  const sheetOpen = panel.open && panel.mode !== "inflow";
  const closePanel = panel.setOpen;
  useEffect(() => {
    if (failed && sheetOpen) closePanel(false);
  }, [failed, sheetOpen, closePanel]);
  // Leaving `?event` remounts the view (the route keys it), which loads the newest page.
  const leaveWindow = useCallback(
    () => void navigate({ to: "/agents/$ref/session", params: { ref: agentRef }, search: {} }),
    [navigate, agentRef],
  );
  // A live frame changes only `state.live`: everything below is memoized on its own inputs, so the
  // header, Agent details, the queue and the composer never re-render for one (U3 §11.4, M1).
  // Stable, so the memoised composer doesn't render for frames that change nothing it reads (U3 M3).
  const { setRaceNotice, refreshAgent } = actions;
  const onSendRaced = useCallback(
    (notice: string) => {
      setRaceNotice(notice);
      void refreshAgent();
    },
    [setRaceNotice, refreshAgent],
  );
  // Stored text names you by your mention (a command's sender, the operator input you typed).
  const selfMention = me ? mentionOf(me.user.ref) : undefined;
  const selfRef = me?.user.ref;
  const holder = holderOf(agent?.takeover, selfMention);
  const waitsNote = holder ? waitsForHandback(holder) : undefined;
  const { queue, sending, cancelled, stopEpoch, landed } = s.state;
  const queueItems = useMemo(
    () =>
      agent ? (
        <QueueItems
          items={queue}
          sending={sending}
          agent={agent}
          cancelled={cancelled}
          selfMention={selfMention}
          onCancel={onCancel}
          onUndo={onUndo}
        />
      ) : null,
    [queue, sending, agent, cancelled, selfMention, onCancel, onUndo],
  );
  const pendingRows = useMemo(
    () => rawTailRows(queue, sending, cancelled, selfMention, onCancel),
    [queue, sending, cancelled, selfMention, onCancel],
  );
  const { onQueued, onSending, onSendFailed, clearCancelled } = s;
  // ↑ recall reads the loaded timeline when the key is pressed, so a new event never renders the composer.
  const orderedRef = useRef(s.state.ordered);
  // A delivered message of yours used its uploads: any chip still holding one goes (a send that landed
  // after its 15s abort and a remount, whose chips came back). Only events past the last look are read.
  const lookedThrough = useRef({ agentRef, seq: 0 });
  const userId = me?.user.id;
  useEffect(() => {
    const ordered = s.state.ordered;
    orderedRef.current = ordered;
    if (!selfRef) return; // read again once you are known
    const from = lookedThrough.current.agentRef === agentRef ? lookedThrough.current.seq : 0;
    const used = uploadsUsedSince(ordered, from, selfRef);
    lookedThrough.current = { agentRef, seq: ordered.at(-1)?.seq ?? from };
    if (used.length) uploadsFor(userId, agentRef).forgetUploads(used);
  }, [s.state.ordered, agentRef, selfRef, userId]);
  const recall = useCallback(() => recallText(orderedRef.current, selfMention), [selfMention]);
  const composer = useMemo(
    () =>
      agent ? (
        <Composer
          ref={composerRef}
          docked
          agentRef={agentRef}
          agent={agent}
          stopEpoch={stopEpoch}
          // A send before the session loads would be lost when the load replaces the queue.
          waiting={!loaded}
          onQueued={onQueued}
          onSending={onSending}
          onSendFailed={onSendFailed}
          landed={landed}
          onSent={clearCancelled}
          onTerminated={onSendRaced}
          recall={recall}
          waitsNote={waitsNote}
        />
      ) : null,
    [
      agentRef,
      agent,
      stopEpoch,
      loaded,
      onQueued,
      onSending,
      onSendFailed,
      landed,
      clearCancelled,
      onSendRaced,
      recall,
      waitsNote,
    ],
  );
  // The route only maps an unknown agentRef itself when nothing was cached; a cached one lands here.
  if (s.error?.code === "agent_not_found")
    return (
      <ResourceNotFound title="Agent not found." backTo="/agents" backLabel="Back to agents" />
    );
  if (!loaded && s.error)
    return <LoadError message={s.error.message} onRetry={() => void s.retry()} />;
  if (!agent) return null; // nothing cached and the route's fetch failed: useSession's answer or error follows
  const archived = agent.archivedAt !== null;
  const terminated = agent.status === "terminated";
  return (
    <>
      {s.missingEvent !== undefined && (
        <p className="shrink-0 px-4 pt-3 text-[0.8125rem] leading-[1.125rem] text-muted-foreground md:px-6">
          Event {s.missingEvent} isn't in this session. Showing the latest.
        </p>
      )}
      {s.messageNotice && (
        <p className="shrink-0 px-4 pt-3 text-[0.8125rem] leading-[1.125rem] text-muted-foreground md:px-6">
          {s.messageNotice.kind === "rejected" ? (
            <RejectedReason to={s.messageNotice.to} viewed={agent} />
          ) : s.messageNotice.kind === "cancelled" ? (
            "You cancelled this message."
          ) : (
            "Message not found. Showing the latest."
          )}
        </p>
      )}
      {s.error && <LoadError message={s.error.message} onRetry={() => void s.retry()} />}
      {/* One speaker index for every row (U3 §7.2, m7): the agent as primitives, so a status frame
            changes nothing in it. Mounted while the events load, so the users and agents lists
            fetch alongside them and no name pops in after the first paint. */}
      <SpeakerProvider
        agentRef={agent.ref}
        displayName={agent.displayName}
        kind={agent.kind}
        avatarVersion={agent.avatarVersion}
        color={agent.color}
      >
        {loaded ? (
          <Timeline
            ref={panel.timeline}
            agentRef={agentRef}
            spawned={agent.kind === "ephemeral"}
            chiefOfStaff={agent.session ? agent.session.parentChiefOfStaff : agent.chiefOfStaff}
            rows={s.rows}
            failedIds={s.failedIds}
            interruptedEnds={s.interruptedEnds}
            liveAfter={s.state.liveAfter}
            handedOff={s.state.handedOff}
            highlightSeq={s.missingEvent === undefined ? (eventSeq ?? s.messageSeq) : undefined}
            highlightMessageId={eventSeq === undefined ? messageId : undefined}
            hasMoreBefore={s.state.hasMoreBefore}
            onLoadEarlier={s.loadEarlier}
            earlierError={s.earlierError}
            windowed={s.state.windowed}
            newSpeech={s.state.newSpeech}
            onLeaveWindow={leaveWindow}
            liveTexts={s.state.live.texts}
            subagents={s.state.live.subagents}
            textHead={s.textHead}
            pendingRows={pendingRows}
            footer={
              <>
                {s.rows.length === 0 &&
                  s.state.queue.length === 0 &&
                  s.state.sending.length === 0 &&
                  s.state.cancelled.size === 0 && (
                    <p className="text-sm text-muted-foreground">
                      {archived ? "No messages yet." : "No messages yet. Send the first one below."}
                    </p>
                  )}
                {/* Time order under the last row: now, then next (U3 §5.2). */}
                {agent.turnOpen && !s.state.windowed && (
                  <TurnActivity
                    open={s.open}
                    live={s.state.live}
                    startedAt={agent.turnStartedAt}
                    turnKey={String(s.state.turnEpoch)}
                    compacting={agent.compacting === true}
                    fade={loadedTurn !== undefined && String(s.state.turnEpoch) !== loadedTurn}
                  />
                )}
                {queueItems}
              </>
            }
          />
        ) : (
          <TimelineSkeleton />
        )}
      </SpeakerProvider>
      <div role="status" aria-live="polite" className="sr-only">
        {announce}
      </div>
      {archived && agent ? (
        agent.kind === "session" ? (
          <SessionEndedNotice agent={agent} onRestored={() => void refreshAgent()} />
        ) : (
          <AgentArchivedNotice agent={agent} onRestored={() => void refreshAgent()} />
        )
      ) : terminated ? (
        <TerminatedComposer agentRef={agentRef} notice={raceNotice} />
      ) : (
        composer
      )}
    </>
  );
}

/** Static rows where the timeline will be, while the session loads behind a cached header. */
function TimelineSkeleton() {
  return (
    <div data-timeline-skeleton aria-hidden="true" className="min-h-0 flex-1 px-4 py-4 md:px-6">
      <div className="grid max-w-[52rem] gap-3">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-16" />
        <Skeleton className="h-4 w-1/4" />
        <Skeleton className="h-10 w-5/6" />
      </div>
    </div>
  );
}

function LoadError({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <div className="flex shrink-0 items-center gap-2 px-4 pt-3 text-sm md:px-6">
      <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
      <span className="min-w-0">Couldn't load this session: {message}</span>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

type RowScan = {
  /** Every outgoing `send_message` row, including those nested under a subagent's call. */
  outgoing: Extract<Row, { kind: "outgoing" }>[];
  highestSeq: number;
  /** Top-level error rows only. */
  errorCount: number;
  lastError: Extract<Row, { kind: "error" }> | undefined;
};

/** What the announcer needs from the rows, in one walk rather than a scan per question. */
function scanRows(rows: Row[]): RowScan {
  const scan: RowScan = { outgoing: [], highestSeq: 0, errorCount: 0, lastError: undefined };
  const walk = (list: readonly Row[], top: boolean) => {
    for (const r of list) {
      if (r.seq > scan.highestSeq) scan.highestSeq = r.seq;
      if (r.kind === "outgoing") scan.outgoing.push(r);
      else if (top && r.kind === "error") {
        scan.errorCount++;
        scan.lastError = r;
      }
      walk(childrenOf(r), false);
    }
  };
  walk(rows, true);
  return scan;
}

/** Announces messages to the viewer, errors and status changes only (never every tool call, and
 *  not updates, peer events or messages between agents). */
function useAnnouncer(name: string, agent: AgentSummary | undefined, rows: Row[], loaded: boolean) {
  const status = agent?.status;
  const until = agent?.rateLimitedUntil;
  const exact = agent?.rateLimitExact;
  const prevStatus = useRef(status);
  const prevErrors = useRef<number | undefined>(undefined);
  const [msg, setLiveText] = useState("");
  // A live region only speaks when its text changes: the same announcement twice in a row
  // alternates a zero-width space so the second one is announced too.
  const setMsg = useCallback(
    (text: string) => setLiveText((prev) => (prev === text ? `${text}\u200b` : text)),
    [],
  );
  const { data: me } = useQuery(sessionQueryOptions);
  const handle = me?.user.handle;
  useEffect(() => {
    if (status && prevStatus.current && status !== prevStatus.current)
      setMsg(statusAnnouncement(name, status, { rateLimitedUntil: until, rateLimitExact: exact }));
    prevStatus.current = status;
  }, [status, name, until, exact, setMsg]);
  // An agent's text is not a reply to anyone: announce a successful message to this human.
  // Only sends newer than what was on screen at load count, so Load earlier and reloads stay quiet,
  // plus calls that were on screen at load still waiting for their result.
  const baseSeq = useRef<number | undefined>(undefined);
  const pendingAtLoad = useRef(new Set<number>());
  const announced = useRef(new Set<number>());
  const agentHandle = agent?.handle;
  const scan = useMemo(() => scanRows(rows), [rows]);
  useEffect(() => {
    if (!loaded) return;
    if (baseSeq.current === undefined) {
      baseSeq.current = scan.highestSeq;
      for (const r of scan.outgoing) if (!r.result) pendingAtLoad.current.add(r.seq);
    }
    for (const r of scan.outgoing) {
      const toMe =
        handle !== undefined &&
        parseSendResults(r.result)?.results.some(
          (x) => "kind" in x && x.kind === "human" && refOfWho(x.to) === me?.user.ref,
        ) === true;
      const fresh = r.seq > baseSeq.current || pendingAtLoad.current.has(r.seq);
      if (toMe && fresh && !announced.current.has(r.seq)) {
        announced.current.add(r.seq);
        setMsg(`@${agentHandle} messaged you`);
      }
    }
  }, [scan, loaded, handle, me?.user.ref, agentHandle, setMsg]);
  const { errorCount, lastError } = scan;
  useEffect(() => {
    // The first render with rows (history load) announces nothing.
    if (prevErrors.current !== undefined && errorCount > prevErrors.current)
      setMsg(`Error: ${lastError?.event.message ?? ""}`);
    if (loaded) prevErrors.current = errorCount;
  }, [errorCount, lastError, loaded, setMsg]);
  return msg;
}

/** "This message wasn't delivered: @dev was terminated." or "…was archived." (S7 UI design §5.3), from
 *  the recipient's state: the viewed agent itself, else the ended list. When neither says (the list
 *  failed, or the recipient is older than its newest 200), "…is no longer available.", which never
 *  guesses. Nothing until it is known. */
function RejectedReason({ to, viewed }: { to: string; viewed: AgentSummary }) {
  const self = to === viewed.handle ? viewed : undefined;
  const ended = useQuery({
    ...agentsListQueryOptions("only"),
    enabled: !self,
    staleTime: 30_000,
  });
  if (!self && ended.isPending) return null;
  const recipient = self ?? ended.data?.find((a) => a.handle === to);
  const why =
    recipient?.terminatedAt || recipient?.status === "terminated"
      ? "was terminated"
      : recipient?.archivedAt
        ? "was archived"
        : "is no longer available";
  return (
    <>
      This message wasn't delivered: <span className="font-mono">@{to}</span> {why}.
    </>
  );
}
