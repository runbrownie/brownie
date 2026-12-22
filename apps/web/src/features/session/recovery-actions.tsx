import { type AgentSummary, ApiError } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { FilePlus2, Loader2, RefreshCcw } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toaster";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  type AgentKey,
  reason as errorReason,
  restartAgentNow,
  useRestartPending,
} from "@/features/agents/lifecycle";
import { useRestartHold } from "@/features/agents/restart-hold";
import { replaceChat } from "@/features/chat/use-chat";
import { START_OVER } from "@/features/sessions/copy";
import { postStartOver } from "./api";
import { focusComposer } from "./composer";

/** The server's own sentence for a refusal, or none; never its code or the bare status (`ApiError.message` falls back
 *  to those). */
function startOverWhy(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return errorReason(err);
  const sentence = err.body.message;
  return typeof sentence === "string" && sentence.trim() !== "" && sentence !== err.code
    ? sentence
    : undefined;
}

/**
 * Restart and Start over: the buttons show only while Errored, in place of Compact and Interrupt. Mounted for every
 * status, so the pending Start over (whose status frame beats its response and takes the button away) is still tracked
 * here and can toast and move focus to the composer once it answers.
 */
export function RecoveryActions({ agent }: { agent: AgentSummary }) {
  const kind = agent.errorKind;
  const errored = agent.status === "errored";
  // A Restart certain to fail isn't offered (Agent details' Runner section says its Host runner is off).
  const canRestart = errored && kind !== "resume_unrecoverable" && !agent.runnerOff;
  const canReset = errored && (kind === "resume" || kind === "resume_unrecoverable");
  // A taken-over agent's Restart and Start over are refused until the browser is handed back: held.
  const hold = useRestartHold(agent);
  const holdId = useId();
  return (
    <>
      {canRestart && <RestartButton agent={agent} hold={hold} holdId={holdId} />}
      {(canRestart || canReset) && hold && (
        <span id={holdId} className="sr-only">
          {hold}
        </span>
      )}
      {canReset && <StartOverButton agent={agent} hold={hold} holdId={holdId} />}
    </>
  );
}

/**
 * Start over (design §6): no confirm, since the broken conversation is kept as an ended session. aria-disabled
 * "Starting…" while it runs; then a toast with Open (the ended session's Chat) and focus to the composer. A failure is a
 * toast and the button returns. The button is gone by the time the response lands (the status frame leaves Errored), so
 * the outcome is handled in the click, not by the button's state.
 */
function StartOverButton({
  agent,
  hold,
  holdId,
}: {
  agent: AgentSummary;
  hold: string | undefined;
  holdId: string;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const chief = agent.chiefOfStaff;
  const label = pending ? START_OVER.pending : START_OVER.label;
  function startOver() {
    if (pending || hold) return;
    setPending(true);
    postStartOver(agent.ref).then(
      (ended) => {
        setPending(false);
        notify({
          text: START_OVER.toast(chief),
          action: {
            label: START_OVER.open,
            run: () => void router.navigate({ to: "/agents/$ref/chat", params: { ref: ended } }),
          },
        });
        void qc.invalidateQueries({ queryKey: ["agents"] });
        void qc.invalidateQueries({ queryKey: ["agent", agent.ref] });
        replaceChat(qc, agent.ref);
        focusComposer();
      },
      (err) => {
        setPending(false);
        notify({ text: START_OVER.failed(agent.handle, startOverWhy(err)) });
      },
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          aria-disabled={pending || hold !== undefined || undefined}
          aria-describedby={hold ? holdId : undefined}
          onClick={startOver}
        >
          {pending ? (
            <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          ) : (
            <FilePlus2 aria-hidden="true" />
          )}
          <span className="max-md:sr-only">{label}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent className={hold ? undefined : "md:hidden"}>
        {hold ?? START_OVER.tooltip(agent.handle, chief)}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * aria-disabled "Restarting…" while pending (the S3 Interrupt pattern). `useRestartPending` ends it once
 * the response and the next status frame are both in, or on the next `error` event, so a Restart that
 * fails comes back as "Restart"; the failure is a toast.
 */
function RestartButton({
  agent,
  hold,
  holdId,
}: {
  agent: AgentKey;
  hold: string | undefined;
  holdId: string;
}) {
  const qc = useQueryClient();
  const pending = useRestartPending(agent.ref);
  const label = pending ? "Restarting…" : "Restart";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          aria-disabled={pending || hold !== undefined || undefined}
          aria-describedby={hold ? holdId : undefined}
          onClick={() => {
            if (!pending && !hold)
              void restartAgentNow(agent, qc).then((ok) => {
                if (ok) focusComposer();
              });
          }}
        >
          <RefreshCcw aria-hidden="true" />
          <span className="max-md:sr-only">{label}</span>
        </Button>
      </TooltipTrigger>
      {/* The label is visible from md up, so the tooltip only serves icon-only widths (and a held reason). */}
      <TooltipContent className={hold ? undefined : "md:hidden"}>{hold ?? label}</TooltipContent>
    </Tooltip>
  );
}
