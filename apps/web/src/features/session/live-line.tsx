import {
  type AgentSummary,
  ApiError,
  backgroundCounts,
  backgroundNoun,
  CREDENTIAL_CHANGED,
  summarizeChanges,
} from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { InlineOutcome } from "@/components/inline-outcome";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { whoText } from "@/features/principals/who-text";
import { MOVE_COPY } from "@/features/runners/messages";
import {
  NoBreakHyphens,
  OpenRunnerLink,
  type RunnerNotice,
} from "@/features/runners/runner-notice";
import { cn } from "@/lib/utils";
import { setWorkspacePin } from "./api";
import { NETWORK_ERROR } from "./composer";
import { formatInboxTime, formatResetTime } from "./format";
import { UnpinDialog } from "./unpin-dialog";

export type LiveFact = {
  kind: "terminated" | "errored" | "move" | "queued" | "restart" | "tasks" | "crons";
  /** The whole line; for `tasks` the counts and the since are joined with " · ". */
  text: string;
  /** The full text when `text` is shortened. */
  title?: string;
  /** `tasks` only: "Waiting on 2 shells, 1 monitor" / "2 shells, 1 monitor": the full counts, no suffix, no since. */
  head?: string;
  /** `tasks` only, with two or more kinds: the same with the mixed-noun total ("Waiting on 3 tasks"), for a narrow line. */
  short?: string;
  /** `tasks`, Working only: " in background", its own span so a narrow line can drop it before it truncates. */
  suffix?: string;
  /** `tasks` only: "since 14:02", the oldest task's start. */
  since?: string;
  /** `errored` only: the runner the line is about; "Open runner" follows the text (design F1). */
  runner?: string;
};

/** "Waiting on 2 shells" / "2 shells in background": the head of the tasks line and of the badge's name. */
export const backgroundHead = (status: AgentSummary["status"], counts: string) =>
  status === "waiting" ? `Waiting on ${counts}` : `${counts} in background`;

/** The sr-only tail of the status badge's name as the trigger ("Waiting" + ", 2 shells, 1 monitor"):
 *  Working keeps "in background", Waiting never has it. "" with no tasks. */
export function backgroundSrCounts(agent: AgentSummary): string {
  const tasks = agent.background.tasks;
  if (tasks.length === 0) return "";
  const counts = backgroundCounts(tasks);
  return agent.status === "waiting" ? `, ${counts}` : `, ${counts} in background`;
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .find((l) => l.trim() !== "")
      ?.trim() ?? text
  );
}

function terminatedText(agent: AgentSummary, now: Date): string {
  const by = agent.terminatedBy;
  const who =
    by === undefined ? "" : by === null ? " after 3 days without activity" : ` by ${whoText(by)}`;
  const parts = [`Terminated${who}`];
  if (agent.terminatedAt) parts.push(formatInboxTime(new Date(agent.terminatedAt), now));
  if (agent.workspaceDeletedAt) parts.push("drive folder deleted");
  else if (agent.workspacePinned) parts.push("drive folder pinned");
  else if (agent.workspaceGraceEndsAt) {
    const ends = new Date(agent.workspaceGraceEndsAt);
    parts.push(
      ends.getTime() <= now.getTime() ? "deletion due" : `deletes ${formatResetTime(ends, now)}`,
    );
  }
  return parts.join(" · ");
}

/** I2 §7.3: what the pending restart applies, as at most three kinds; the full list is the title. */
function restartFact(changes: string[]): LiveFact {
  if (changes.length === 0) return { kind: "restart", text: "Restarts when idle" };
  const credentialOnly = changes.length === 1 && changes[0] === CREDENTIAL_CHANGED;
  return {
    kind: "restart",
    text: credentialOnly
      ? "Restart pending" // the cause is in the details panel and the timeline
      : `Restarts when idle to apply: ${summarizeChanges(changes)}`,
    title: credentialOnly ? CREDENTIAL_CHANGED : changes.join("\n"),
  };
}

/**
 * The one fact the session header shows beside the status badge (U2 §8.2), the first that applies.
 * Rate-limited has none (the badge carries its reset time). Times are absolute, never ticking.
 */
export function liveFact(
  agent: AgentSummary,
  ctx: { now: Date; runner?: RunnerNotice | null },
): LiveFact | null {
  if (agent.status === "terminated" || agent.terminatedAt)
    return { kind: "terminated", text: terminatedText(agent, ctx.now) };
  if (agent.status === "errored" && ctx.runner)
    return {
      kind: "errored",
      text: ctx.runner.text,
      title: agent.lastError ?? ctx.runner.text,
      runner: ctx.runner.name,
    };
  if (agent.status === "errored" && agent.lastError)
    return {
      kind: "errored",
      text: firstLine(agent.lastError),
      title: agent.lastError,
    };
  // A pending move is a neutral fact (CPO cl.48): the short form; Agent details says when.
  if (agent.pendingMove) return { kind: "move", text: MOVE_COPY.headerLine(agent.pendingMove.to) };
  if (agent.pulling) return { kind: "queued", text: "Pulling the image…" };
  if (agent.restartPending) return restartFact(agent.restartChanges);
  const tasks = agent.background.tasks;
  const waiting = agent.status === "waiting";
  if (tasks.length > 0 && !agent.turnOpen && (waiting || agent.status === "working")) {
    const counts = backgroundCounts(tasks);
    const oldest = Math.min(...tasks.map((t) => Date.parse(t.startedAt)));
    // Mid-line the day word is lower case: "since yesterday 23:10".
    const when = formatInboxTime(new Date(oldest), ctx.now).replace(/^Yesterday /, "yesterday ");
    const since = `since ${when}`;
    const full = backgroundHead(agent.status, counts);
    const mixed = new Set(tasks.map((t) => t.kind)).size > 1;
    const suffix = waiting ? undefined : " in background";
    const lead = (c: string) => (waiting ? `Waiting on ${c}` : c);
    return {
      kind: "tasks",
      text: `${full} · ${since}`,
      head: lead(counts),
      ...(mixed ? { short: lead(backgroundNoun(tasks)) } : {}),
      ...(suffix === undefined ? {} : { suffix }),
      since,
    };
  }
  const crons = agent.background.crons;
  if (crons > 0)
    return { kind: "crons", text: `Kept awake by ${crons} ${crons === 1 ? "cron" : "crons"}` };
  return null;
}

/** The tasks fact inside the combined trigger button (hidden below 640px, where the badge alone is the
 *  trigger). The line's own wrapper is the query container (it grows to the room the line has), so the
 *  line's width decides: "since" hides below 20rem, then with two or more kinds the full counts give way
 *  to the mixed-noun total below 16rem, then the " in background" suffix hides below 13rem, all before
 *  any ellipsis. The wrapper takes the free header room (flex 1 1 0). A single kind never collapses to a
 *  total (`fact.short` is absent, so that span isn't rendered). Real text, so the button's name follows
 *  what shows; the since is aria-hidden, and the full counts stay in the button's `title`. */
export function TasksLineText({ fact }: { fact: LiveFact }) {
  return (
    <span className="@container hidden min-w-0 flex-1 basis-0 sm:block">
      <span className="flex min-w-0 items-baseline text-[0.8125rem] text-muted-foreground group-hover/trigger:text-foreground">
        <span className={fact.short === undefined ? "truncate" : "truncate @max-[16rem]:hidden"}>
          {fact.head}
        </span>
        {fact.short !== undefined && (
          <span className="hidden truncate @max-[16rem]:inline">{fact.short}</span>
        )}
        {fact.suffix !== undefined && (
          <span data-suffix className="shrink-0 whitespace-pre @max-[13rem]:hidden">
            {fact.suffix}
          </span>
        )}
        <span data-since aria-hidden="true" className="shrink-0 whitespace-pre @max-[20rem]:hidden">
          {` · ${fact.since}`}
        </span>
      </span>
    </span>
  );
}

/** The fact as a truncating line (hidden below 640px; Agent details' Now carries it there). With
 *  no fact it is an empty, hidden region that takes no room. The tasks fact is not drawn here: it
 *  lives inside the trigger button (`TasksLineText`); only its quiet status region stays. */
export function LiveLine({
  fact,
  sessionOf,
  threeViews = false,
}: {
  fact: LiveFact | null;
  sessionOf?: string;
  /** The header shows the three views: it is fuller, so a repeated fact gives way below a 60rem header. */
  threeViews?: boolean;
}) {
  if (!fact) return <span role="status" className="hidden" />;
  // Beside the button, never around it. Count changes don't announce (spec §5.4).
  if (fact.kind === "tasks") return <span role="status" className="sr-only" />;
  const giveWay = threeViews ? "@max-[60rem]:hidden" : "@max-[48rem]:hidden";
  const runnerLine = fact.runner !== undefined;
  // The text is content-sized (one left-aligned run with its units) for a runner's reason and for a pending move.
  const sized = runnerLine || fact.kind === "move";
  return (
    // One run: the text and its " · " units sit adjacent, left-aligned; the wrapper takes the free header room (never
    // the text), so "Open session" never floats away from the line. An errored runner line stays on a phone, for its link.
    <span
      className={cn(
        "min-w-0 grow basis-0 items-baseline whitespace-pre",
        runnerLine ? "flex" : "hidden sm:flex",
      )}
    >
      <span
        role="status"
        title={fact.title}
        className={cn(
          // The text is sized to its content and truncates only when nothing else on the line can give way first
          // ("Open session" hides below its own breakpoint); any other fact fills the line.
          "hidden min-w-0 truncate text-[0.8125rem] whitespace-normal text-muted-foreground sm:block",
          sized ? "shrink grow-0 basis-auto" : "grow basis-0",
          // The pending restart is also in the details and the timeline, an error in the details' Now: below this
          // header width the line would be cut to a letter or two beside the status badge, so it gives way entirely.
          (fact.kind === "restart" || fact.kind === "errored" || fact.kind === "move") && giveWay,
        )}
      >
        {fact.kind === "move" || (fact.kind === "errored" && runnerLine) ? (
          <NoBreakHyphens>{fact.text}</NoBreakHyphens>
        ) : (
          fact.text
        )}
      </span>
      {runnerLine && (
        // The one part of an errored runner line that stays below the give-way width, on a phone too: the way to
        // the runner's page, with no reason or separator beside it.
        <span className="shrink-0 text-[0.8125rem] whitespace-pre text-muted-foreground">
          <span className={cn("hidden sm:inline", giveWay)}>{" · "}</span>
          <OpenRunnerLink
            name={fact.runner as string}
            className="underline-offset-2 hover:text-foreground hover:underline"
          />
        </span>
      )}
      {sessionOf !== undefined && (
        // From the Chat: the fact's detail is in the session. Never shown in the Session itself.
        <span
          className={cn(
            "hidden shrink-0 text-[0.8125rem] whitespace-pre text-muted-foreground sm:block",
            // An errored agent's line gives way as one unit with its text (#351): below this header width it would
            // sit beside the view switch's Session, which leads to the same place (so does Agent details' Now).
            (fact.kind === "errored" || fact.kind === "move") && giveWay,
            // Beside a runner's reason it is the first unit to give way, so the reason keeps its full text.
            runnerLine && "@max-[56rem]:hidden",
          )}
        >
          {" · "}
          <Link
            to="/agents/$ref/session"
            params={{ ref: sessionOf }}
            className="underline-offset-2 hover:text-foreground hover:underline"
          >
            Open session
          </Link>
        </span>
      )}
    </span>
  );
}

/** While a human has the agent's browser, outside the Browser view (spec §8.1): who has it, and the way
 *  there: "You have the browser · Return" while this window drives, else "<name> has the browser · Open
 *  browser" ("You have the browser" for your other window). It takes the live line's place; the badge
 *  beside it stays the short "Paused", so the header never says it twice. In a tight header the words
 *  truncate and the link stays: the line never gets narrower than its link. */
export function BrowserLine({
  agentRef,
  text,
  link,
}: {
  agentRef: string;
  text: string;
  link: "Return" | "Open browser";
}) {
  return (
    <span
      role="status"
      // An explicit floor wider than " · Return": the words' own width never counts towards it.
      className="hidden min-w-16 grow basis-0 items-baseline text-[0.8125rem] whitespace-nowrap text-muted-foreground sm:flex"
    >
      <span className="min-w-0 truncate" title={text}>
        {text}
      </span>
      <span className="shrink-0 whitespace-pre"> · </span>
      <Link
        to="/agents/$ref/browser"
        params={{ ref: agentRef }}
        className="shrink-0 font-medium text-foreground underline-offset-2 hover:underline"
      >
        {link}
      </Link>
    </span>
  );
}

export type PinOutcome = { tone: "success" | "error"; text: string };

/** Whether a terminated agent's workspace can still be pinned or unpinned. */
export const canPin = (agent: AgentSummary) =>
  !agent.workspaceDeletedAt && (agent.workspacePinned === true || !!agent.workspaceGraceEndsAt);

/**
 * Pin / Unpin drive folder (S7 UI design §5.3): one button whose label swaps (focus stays on it). Pin,
 * and Unpin within the grace, act at once; Unpin after the grace confirms. In the header it is its
 * own `shrink-0` action, never inside the truncating live line, and hands its outcome to the
 * header's notice row (`onOutcome`); elsewhere the outcome shows on its own line below it.
 */
export function PinButton({
  agent,
  onAgent,
  onOutcome,
  header = false,
}: {
  agent: AgentSummary;
  /** A fresh summary from the pin/unpin response. */
  onAgent?: ((a: AgentSummary) => void) | undefined;
  /** Where the outcome goes instead of the line below the button. */
  onOutcome?: (o: PinOutcome | undefined) => void;
  /** The header's size: the label hides below md, a tooltip names it. */
  header?: boolean;
}) {
  const pinned = agent.workspacePinned === true;
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [own, setOwn] = useState<PinOutcome>();
  const setOutcome = onOutcome ?? setOwn;
  const graceOver =
    agent.workspaceGraceEndsAt !== undefined &&
    Date.now() >= Date.parse(agent.workspaceGraceEndsAt);

  const request = async (pin: boolean) => {
    const a = await setWorkspacePin(agent.ref, pin);
    onAgent?.(a);
    setOutcome({ tone: "success", text: pin ? "Drive folder pinned." : "Drive folder unpinned." });
  };
  async function act(pin: boolean) {
    setPending(true);
    setOutcome(undefined);
    try {
      await request(pin);
    } catch (e) {
      setOutcome({ tone: "error", text: e instanceof ApiError ? e.message : NETWORK_ERROR });
    } finally {
      setPending(false);
    }
  }

  const label = pinned ? "Unpin drive folder" : "Pin drive folder";
  const button = (
    <Button
      data-pin-toggle
      variant="ghost"
      size={header ? "default" : "xs"}
      className={header ? "shrink-0" : undefined}
      aria-disabled={pending || undefined}
      onClick={() => {
        if (pending) return;
        if (pinned && graceOver) {
          setOutcome(undefined);
          setConfirm(true);
        } else void act(!pinned);
      }}
    >
      {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
      <span className={header ? "max-md:sr-only" : undefined}>{label}</span>
    </Button>
  );
  return (
    <>
      {header ? (
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent className="md:hidden">{label}</TooltipContent>
        </Tooltip>
      ) : (
        button
      )}
      {!onOutcome && (
        // Its own line: empty, a zero-height row that adds no gap.
        <div className="basis-full">
          <InlineOutcome tone={own?.tone}>{own?.text}</InlineOutcome>
        </div>
      )}
      <UnpinDialog
        handle={agent.handle}
        open={confirm}
        onOpenChange={setConfirm}
        onConfirm={() => request(false)}
      />
    </>
  );
}
