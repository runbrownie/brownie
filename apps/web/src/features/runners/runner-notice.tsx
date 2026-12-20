import type { AgentSummary, RunnerView } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { runnersQueryOptions } from "./api";

/** The runner notice's copy (design F1-F2; CPO clarification 39: no copy for a runner that is back). */
export const RUNNER_NOTICE_COPY = {
  unreachable: (label: string) => `${label} is unreachable`,
  open: "Open runner",
  /** A send that couldn't wake its agent (design F1). */
  notStarted: (why: string) => `Not started: ${why}`,
} as const;

/** What an agent's runner problem says: "gpu-box is unreachable", or the reason an unavailable runner gives. */
export function runnerProblemText(
  r: Pick<RunnerView, "label" | "status" | "reason">,
): string | null {
  if (r.status === "unreachable") return RUNNER_NOTICE_COPY.unreachable(r.label);
  if (r.status === "unavailable") return r.reason ?? null;
  return null;
}

/** A pending move is a neutral notice, never an error (CPO clarification 29). */
export const isPendingMove = (message: string | undefined): boolean =>
  message !== undefined && /^Moves to .+ once its other sessions stop\.$/.test(message);

export type RunnerNotice = { name: string; text: string };

/**
 * The agent's runner as `GET /api/runners` has it now, while the agent is errored: its notice, or null once the runner
 * is Ready again (the agent then shows its usual errored state, with Wake). Until the list loads the agent's own view
 * of the runner is used.
 */
export function useRunnerNotice(
  agent: Pick<AgentSummary, "runner" | "status"> | undefined,
): RunnerNotice | null {
  const named = agent?.runner;
  const errored = agent?.status === "errored";
  const live = useQuery({
    ...runnersQueryOptions,
    enabled: errored && named != null,
    select: (l) => l.runners.find((r) => r.name === named?.name),
  }).data;
  if (!errored || !named) return null;
  const runner = live ?? named;
  const text = runnerProblemText(runner);
  return text === null ? null : { name: runner.name, text };
}

const LINK =
  "text-[0.8125rem] leading-[1.125rem] text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring";

/** "Open runner": the runner's page in Settings. */
export function OpenRunnerLink({ name, className }: { name: string; className?: string }) {
  return (
    <Link to="/settings/runners/$name" params={{ name }} className={className ?? LINK}>
      {RUNNER_NOTICE_COPY.open}
    </Link>
  );
}
