import type { RunnerView } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { createContext, use, useCallback, useMemo, useState } from "react";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { runnersQueryOptions } from "@/features/runners/api";

/**
 * The risk acknowledgement of a runner change on one page (spec §17.1a): the checkbox, and whether Save has refused
 * it. It belongs to the page, not the row, because the page's Save reads it (and sends `acknowledgedRisk`).
 */
export type SandboxRisk = {
  checked: boolean;
  /** Save found the box unchecked: the Runner row's note says so. */
  refused: boolean;
  setChecked(v: boolean): void;
  refuse(): void;
  /** Back to unchecked and unrefused: switching to a sandboxed runner, Discard, a finished save. */
  reset(): void;
};

export function useSandboxRiskState(): SandboxRisk {
  const [state, setState] = useState({ checked: false, refused: false });
  const setChecked = useCallback((v: boolean) => setState({ checked: v, refused: false }), []);
  const refuse = useCallback(() => setState((s) => ({ ...s, refused: true })), []);
  const reset = useCallback(() => setState({ checked: false, refused: false }), []);
  return useMemo(
    () => ({ ...state, setChecked, refuse, reset }),
    [state, setChecked, refuse, reset],
  );
}

export const SandboxRiskContext = createContext<SandboxRisk | null>(null);
export const useSandboxRiskContext = () => use(SandboxRiskContext);

type Caps = { name: string; capabilities: { sandboxed: boolean } } | undefined;

/**
 * Whether a save must carry the acknowledgement: a harness with a `localRisk`, the runner going to one that isn't
 * sandboxed from one that was (or wasn't known), or to another runner that isn't sandboxed (another machine, so
 * another user's files). An agent already saved on such a runner, and every unrelated save, never asks again.
 */
export const runnerNeedsAck = (
  localRisk: string | undefined,
  saved: Caps,
  pending: Caps,
): boolean =>
  Boolean(localRisk) &&
  unsandboxed(pending) &&
  (!unsandboxed(saved) || saved?.name !== pending?.name);

/**
 * The runner a yaml value names, from the runner list, else the fallback (the payload's) when it names the same. A
 * yaml that names none (`undefined`) runs on the team's default runner: `defaultRunner` is the one it resolves to.
 */
export function runnerNamed(
  runners: readonly RunnerView[] | undefined,
  name: unknown,
  fallback?: RunnerView | null,
  defaultRunner?: string,
): RunnerView | undefined {
  if (name === undefined) {
    if (defaultRunner === undefined) return undefined;
    return runners?.find((r) => r.name === defaultRunner);
  }
  if (typeof name !== "string") return undefined;
  return runners?.find((r) => r.name === name) ?? (fallback?.name === name ? fallback : undefined);
}

/**
 * `runnerNamed` over `GET /api/runners`. A yaml that names no runner takes the agent's own (the fallback, as the
 * payload has it), else the team's default.
 */
export function useRunnerNamed(): (
  name: unknown,
  fallback?: RunnerView | null,
) => RunnerView | undefined {
  const data = useQuery(runnersQueryOptions).data;
  return useCallback(
    (name, fallback) =>
      name === undefined && fallback
        ? fallback
        : runnerNamed(data?.runners, name, fallback, data?.defaultRunner),
    [data],
  );
}
