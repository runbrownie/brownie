import {
  type AgentSummary,
  ApiError,
  HARNESSES,
  type HarnessId,
  MAX_BODY_BYTES,
  type QueueItem,
} from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import {
  memo,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ComposerHandle,
  type ComposerNote,
  Composer as ComposerPrimitive,
  NETWORK_ERROR,
  SubmitError,
  type SubmitOptions,
  UNCONFIRMED,
} from "@/components/composer/composer";
import { Button } from "@/components/ui/button";
import { useHandle } from "@/features/agents/use-agent-index";
import { START_OVER } from "@/features/sessions/copy";
import { readDraft, sessionDraftKey, writeDraft } from "@/lib/drafts";
import { postInput, postInterrupt } from "./api";
import { useCommandSource, useCompactOnlySource } from "./commands";
import { LINK_CLASS } from "./message-block";
import { registerComposerFocus, repinTimeline } from "./session-commands";
import type { SendingBlock } from "./session-state";

export { NETWORK_ERROR, UNCONFIRMED, UNCONFIRMED_EDITED } from "@/components/composer/composer";
export type { ComposerHandle };
/** U3 §13.2: a send not answered in this long is aborted; it may still land, so a retry reuses its id. */
export const SEND_TIMEOUT_MS = 15_000;
const NO_LANDED: ReadonlySet<string> = new Set();
const WAITS_NOTE: ComposerNote = {
  kind: "hint",
  text: START_OVER.waits,
};
/** The session composer's hint while a turn is open: raw input is held until it ends. */
const RAW_TURN_NOTE: ComposerNote = { kind: "hint", text: "Runs after the current turn." };

/** Stop's tooltip for a harness whose cancel stops more than the turn (spec §4, CPO). */
export const STOP_TOOLTIP: Partial<Record<HarnessId, string>> = {
  antigravity:
    "Stops the turn, its subagents and all background work, including servers it started.",
};
/** Dropped or pasted files have no place in the raw session. */
const RAW_FILES_NOTE = "Files can be sent from the chat";

/** Moves focus to the composer's textarea (after a Restart or Start over, UI design §3.1). */
export function focusComposer() {
  document.querySelector<HTMLTextAreaElement>("#composer textarea")?.focus();
}

/** After a termination (S7 UI design §5.2, §5.3): Pin drive folder when asked for and there is a
 *  workspace to pin, else the read-only line. */
export function focusReadOnly(preferPin: boolean) {
  const pin = preferPin ? document.querySelector<HTMLElement>("[data-pin-toggle]") : null;
  (pin ?? document.querySelector<HTMLElement>("[data-readonly-line]"))?.focus();
}

export const terminatedNotSent = (handle: string) =>
  `@${handle} was terminated, so this wasn't sent.`;

/**
 * A terminated agent's composer (S7 UI design §5.3): one muted, focusable line. An unsent draft can
 * be copied out (then it is cleared); `notice` is a send that raced the termination.
 */
export function TerminatedComposer({ agentRef, notice }: { agentRef: string; notice?: string }) {
  const [draft, setDraft] = useState(() => readDraft(sessionDraftKey(agentRef)));
  const [copyFailed, setCopyFailed] = useState(false);
  const lineRef = useRef<HTMLParagraphElement>(null);
  async function copy() {
    setCopyFailed(false);
    try {
      const write = navigator.clipboard?.writeText(draft);
      if (!write) throw new Error("no clipboard");
      await write;
      writeDraft(sessionDraftKey(agentRef), "");
      setDraft("");
      lineRef.current?.focus(); // the button is gone
    } catch {
      setCopyFailed(true);
    }
  }
  return (
    <div
      id="composer"
      className="shrink-0 border-t border-border px-4 py-3 pb-[calc(0.75rem_+_var(--safe-bottom))] md:px-6"
    >
      <div className="flex max-w-[52rem] flex-wrap items-center gap-x-3 gap-y-1">
        <p
          ref={lineRef}
          data-readonly-line
          tabIndex={-1}
          className="text-sm text-muted-foreground outline-none" // ui-contract:allow programmatic focus target, not interactive
        >
          This agent was terminated. Its session is read-only.
        </p>
        {draft && (
          <Button type="button" variant="ghost" size="sm" onClick={() => void copy()}>
            Copy unsent message
          </Button>
        )}
      </div>
      {(notice || copyFailed) && (
        <p
          role="alert"
          className="mt-2 flex items-center gap-1.5 text-[0.8125rem] leading-[1.125rem] text-destructive"
        >
          <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" />
          {copyFailed ? "Couldn't copy the message." : notice}
        </p>
      )}
    </div>
  );
}

/** The 64 KB body limit, checked before the box empties (a module constant: a stable prop). */
function checkBody(text: string): string | undefined {
  const bytes = new TextEncoder().encode(text.trim()).length;
  return bytes > MAX_BODY_BYTES
    ? `This message is ${Math.ceil(bytes / 1024)} KB; the limit is 64 KB. Shorten it to send.`
    : undefined;
}

type SessionComposerProps = {
  ref?: Ref<ComposerHandle>;
  agentRef: string;
  agent: AgentSummary;
  /** The session's `stopEpoch`: Stop resets on every turn edge (U3 §6.1) and when a stop went
   *  unconfirmed. Without one the composer shows no Stop. */
  stopEpoch?: number;
  /** The session is still loading: typing works, sending waits. */
  waiting?: boolean;
  /** Called with the 202 queue item: it replaces the "Sending" block (U3 §13.2). */
  onQueued?: (item: QueueItem) => void;
  /** Enter: the optimistic block goes in the queue area at once (U3 §13.2). */
  onSending?: (block: SendingBlock) => void;
  /** The send failed (its block goes); `unconfirmed` when it aborted and may still land. */
  onSendFailed?: (clientMessageId: string, unconfirmed?: boolean) => void;
  /** The session's echoed `clientMessageId`s: an aborted send that shows up counts as sent. */
  landed?: ReadonlySet<string>;
  /** The server took the message (queued, or queued while its start failed). */
  onSent?: () => void;
  /** A send that raced a termination (`409 agent_terminated`), with the sentence that says so. */
  onTerminated?: (notice: string) => void;
  /** ↑ in an empty box: your last message's text from the loaded timeline (U3 §13.2). Stable. */
  recall?: () => string | undefined;
  /** Bottom-docked: its height lifts the toasts above it. */
  docked?: boolean;
  /** While a human has the agent's browser: "Waits until the browser is handed back" (spec §8.5). */
  waitsNote?: string;
};

/** The props compared by identity: every prop but `agent` (keep this list in step with the type). */
const IDENTITY_KEYS = [
  "ref",
  "agentRef",
  "stopEpoch",
  "waiting",
  "onQueued",
  "onSending",
  "onSendFailed",
  "landed",
  "onSent",
  "onTerminated",
  "recall",
  "docked",
  "waitsNote",
] as const satisfies readonly Exclude<keyof SessionComposerProps, "agent">[];

/** Only the agent fields the composer reads: a status frame that changes nothing here (a new
 *  `turnStartedAt`, a status label) never renders it (U3 M3). When the wrapper starts reading another
 *  `agent` field, add it here, or frames that change it won't reach the composer. */
function sameProps(a: SessionComposerProps, b: SessionComposerProps): boolean {
  for (const k of IDENTITY_KEYS) if (a[k] !== b[k]) return false;
  const x = a.agent;
  const y = b.agent;
  return (
    x.displayName === y.displayName &&
    x.turnOpen === y.turnOpen &&
    x.compacting === y.compacting &&
    x.harness === y.harness &&
    x.harnessCapabilities?.slashCommands === y.harnessCapabilities?.slashCommands &&
    x.harnessCapabilities?.compaction === y.harnessCapabilities?.compaction &&
    x.harnessCapabilities?.interrupt === y.harnessCapabilities?.interrupt &&
    x.status === y.status &&
    x.errorKind === y.errorKind
  );
}

/**
 * The session's composer (U3 §13.1): the shared `Composer` with the session's send (the optimistic
 * block, the 15s abort, the `clientMessageId` dedupe), Stop and the turn hint.
 */
export const Composer = memo(function SessionComposer({
  ref,
  agentRef,
  agent,
  stopEpoch,
  waiting = false,
  onQueued,
  onSent,
  onTerminated,
  onSending,
  onSendFailed,
  landed = NO_LANDED,
  recall,
  docked = false,
  waitsNote,
}: SessionComposerProps) {
  const inner = useRef<ComposerHandle>(null);
  useImperativeHandle(
    ref,
    () => ({
      focus: () => inner.current?.focus(),
      insertAtStart: (t) => inner.current?.insertAtStart(t),
      appendLine: (t) => inner.current?.appendLine(t),
      prefillIfEmpty: (t) => inner.current?.prefillIfEmpty(t) ?? false,
      putBackIfEmpty: (t) => inner.current?.putBackIfEmpty(t) ?? false,
      clearIfUnchanged: (t) => inner.current?.clearIfUnchanged(t),
    }),
    [],
  );
  useEffect(() => registerComposerFocus(agentRef, () => inner.current?.focus()), [agentRef]);
  const handle = useHandle(agentRef);
  // Read when a POST settles, long after the render that started it.
  const landedRef = useRef(landed);
  useEffect(() => {
    landedRef.current = landed;
  }, [landed]);

  const onSubmit = useCallback(
    async (text: string, { clientMessageId }: SubmitOptions) => {
      // Raw input goes as typed, its trailing whitespace trimmed (the server does the same).
      const body = text.trimEnd();
      onSending?.({
        clientMessageId,
        body,
        urgent: false,
        raw: true,
        at: new Date().toISOString(),
      });
      repinTimeline(agentRef); // sending follows the conversation again (U3 §8.1)
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
      try {
        const item = await postInput(agentRef, { text: body, clientMessageId }, abort.signal);
        // The item echoes the id; filled in if a server leaves it out, so the block never stays behind.
        if (item) onQueued?.(item.clientMessageId ? item : { ...item, clientMessageId });
        onSent?.();
      } catch (e) {
        if (e instanceof SubmitError) throw e;
        if (e instanceof ApiError && e.code === "agent_start_failed") {
          // 503 from /input: queued server-side; the queue frame shows "Not delivered yet: <reason>".
          onSendFailed?.(clientMessageId);
          onSent?.();
          return;
        }
        if (abort.signal.aborted) {
          // The send already showed up (its queue item or delivery): it was sent.
          if (landedRef.current.has(clientMessageId)) {
            onSent?.();
            return;
          }
          onSendFailed?.(clientMessageId, true);
          throw new SubmitError(UNCONFIRMED, { unconfirmed: true });
        }
        onSendFailed?.(clientMessageId);
        if (e instanceof ApiError && e.code === "agent_terminated") {
          // The draft stays: the read-only line that replaces the composer offers to copy it.
          onTerminated?.(terminatedNotSent(handle));
          throw new SubmitError(terminatedNotSent(handle));
        }
        throw new SubmitError(e instanceof ApiError ? e.message : NETWORK_ERROR);
      } finally {
        clearTimeout(timer);
      }
    },
    [agentRef, handle, onSending, onQueued, onSent, onSendFailed, onTerminated],
  );
  const onStop = useCallback(() => postInterrupt(agentRef), [agentRef]);
  // The raw session has no `@` or files: what it sends is what Claude reads.
  const slash = useCommandSource(agentRef);
  // The session view prefetches the list; an opening menu fetches it if that hasn't (`watch`).
  // A null harness (unreadable agent.yaml) offers neither: the controls are absent, never guessed.
  const slashCommands = agent.harnessCapabilities?.slashCommands === true;
  // A harness with Compact but no list of its own: `/` offers only compact (spec §17.5).
  const compactOnly = !slashCommands && agent.harnessCapabilities?.compaction === true;
  const interrupt = agent.harnessCapabilities?.interrupt === true;
  const target = agent.harness === null ? "the agent" : HARNESSES[agent.harness].label;
  const compactSource = useCompactOnlySource(target);
  const completions = useMemo(
    () => (slashCommands ? { slash } : compactOnly ? { slash: compactSource } : {}),
    [slash, slashCommands, compactOnly, compactSource],
  );

  // Messages still queue; only Start over delivers them (UI design §3.6).
  const waitsForStartOver =
    agent.status === "errored" && agent.errorKind === "resume_unrecoverable";
  // The raw session's one hint: where the text goes, and the way to the chat (one object per
  // inputs, so the composer's `memo` holds).
  const displayName = agent.displayName;
  const restNote = useMemo<ComposerNote>(
    () => ({
      kind: "hint",
      text: (
        <>
          Goes to {target} as typed ·{" "}
          <Link to="/agents/$ref/chat" params={{ ref: agentRef }} className={LINK_CLASS}>
            Message {displayName} in Chat
          </Link>
        </>
      ),
    }),
    [agentRef, displayName, target],
  );
  const heldNote = useMemo<ComposerNote | undefined>(
    () => (waitsNote ? { kind: "hint", text: waitsNote } : undefined),
    [waitsNote],
  );
  const note = waitsForStartOver
    ? WAITS_NOTE
    : (heldNote ?? (agent.turnOpen ? RAW_TURN_NOTE : restNote));
  return (
    <ComposerPrimitive
      docked={docked}
      ref={inner}
      id="composer"
      className="shrink-0 border-t border-border px-4 py-3 pb-[calc(0.75rem_+_var(--safe-bottom))] md:px-6"
      draftKey={sessionDraftKey(agentRef)}
      label={`Message to ${agent.displayName}`}
      placeholder={
        slashCommands
          ? `Raw input to ${target} · / for commands`
          : compactOnly
            ? `Raw input to ${target} · / for compact`
            : `Raw input to ${target}`
      }
      onSubmit={onSubmit}
      validate={checkBody}
      waiting={waiting}
      landed={landed}
      turnOpen={agent.turnOpen}
      stopVisible={agent.turnOpen && interrupt}
      compacting={agent.compacting === true}
      stopEpoch={stopEpoch}
      onStop={stopEpoch === undefined || !interrupt ? undefined : onStop}
      stopTooltip={agent.harness === null ? undefined : STOP_TOOLTIP[agent.harness]}
      hintMode="none"
      completions={completions}
      note={note}
      reserveNote
      noFilesNote={RAW_FILES_NOTE}
      recall={recall}
    />
  );
}, sameProps);
