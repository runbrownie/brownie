import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { RUNNER_COPY } from "@/features/runners/messages";
import { harnessesQueryOptions } from "@/features/settings/api";

/**
 * What choosing a runner that isn't sandboxed says when the harness has a `localRisk` (spec §17.1a), by the harness
 * label. The paragraph and the announcement are the same wherever the choice is made; the checkbox label and the
 * submit error name the act.
 */
export const sandboxRiskCopy = (label: string) => ({
  paragraph: `${label} will run directly on this machine with full access. It has no approval prompts and no sandbox. Forbidden commands are a guard against mistakes, not a boundary. Choose a sandboxed runner, such as This machine (Docker), unless you trust everything this agent will read and run.`,
  /** Create and Configure. */
  checkbox:
    "I understand this agent can read and change anything on this machine that the user running Brownie can.",
  /** The profile editor: the profile's agents, not this one. */
  profileCheckbox:
    "I understand agents from this profile can read and change anything on this machine that the user running Brownie can.",
  /** Creating, switching an agent's runner and saving a profile: one line, the checkbox beside it gives the context. */
  error: "Confirm you understand the risk first.",
  announce: "A Host runner needs your confirmation below.",
});

/**
 * The inline risk block under the Runner field: behind a 1px left rule, no box, no modal. One paragraph and one real
 * checkbox (40px target on touch, a freely wrapping label). Its error is the Runner row's note line, not shown here;
 * `invalid` flags the box's edge and `describedBy` names that note.
 */
export function SandboxRiskBlock({
  label,
  checked,
  onChange,
  invalid,
  describedBy,
  variant = "agent",
}: {
  label: string;
  /** The profile editor's checkbox names the profile's agents. */
  variant?: "agent" | "profile";
  checked: boolean;
  onChange(v: boolean): void;
  invalid?: boolean;
  describedBy?: string;
}) {
  const id = `field-ack-${useId()}`;
  const copy = sandboxRiskCopy(label);
  return (
    <div data-sandbox-risk="" className="mt-1 grid min-w-0 gap-2 border-l border-border pl-3">
      <p className="text-[0.8125rem] leading-[1.125rem] [overflow-wrap:anywhere]">
        {copy.paragraph}
      </p>
      <div className="flex min-h-7 items-start gap-2 pointer-coarse:min-h-10 pointer-coarse:items-center">
        <Checkbox
          id={id}
          checked={checked}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onCheckedChange={(c) => onChange(c === true)}
          className="mt-0.5 pointer-coarse:mt-0"
        />
        <label htmlFor={id} className="text-[0.8125rem] leading-[1.125rem]">
          {variant === "profile" ? copy.profileCheckbox : copy.checkbox}
        </label>
      </div>
    </div>
  );
}

/**
 * The persistent badge of a run on a runner that isn't sandboxed, where it widens what an agent can touch (spec
 * §17.1a): plain Geist, a warning icon (accessible name "Warning") and words, never colour alone and not crimson: it
 * is a standing fact, not an error.
 */
export function FullAccessBadge({
  inline,
  named,
}: {
  inline?: boolean;
  /** The runner's name is already beside the badge: "⚠ full access". */
  named?: boolean;
} = {}) {
  const icon = (
    <TriangleAlert role="img" aria-label="Warning" className="size-3.5 shrink-0 text-warning" />
  );
  // In a subtitle that already names the harness, the runner reads first: "Codex · Host ⚠ full access".
  if (named)
    return (
      <span className="inline-flex items-center gap-1 text-[0.8125rem]">
        {icon}
        full access
      </span>
    );
  if (inline)
    return <span className="inline-flex items-center gap-1">Host {icon} full access</span>;
  return (
    <span className="inline-flex items-center gap-1 text-[0.8125rem]">
      {icon}
      {RUNNER_COPY.fullAccess}
    </span>
  );
}

/** A runner as the payloads carry it, or nothing known (an unreadable agent.yaml). */
type RunnerLike = { capabilities: { sandboxed: boolean } } | null | undefined;

/** Whether a known runner isn't sandboxed. An unknown one (none named, not listed) is never said to be. */
export const unsandboxed = (r: RunnerLike): boolean => r?.capabilities.sandboxed === false;

/**
 * The harness a run on a runner that isn't sandboxed widens access for (spec §17.1a): its label when the server says
 * this harness carries a `localRisk` and the runner isn't sandboxed, else undefined. Read from the harness list, never
 * from an id.
 */
export function useFullAccessLabel(
  harness: string | null | undefined,
  runner: RunnerLike,
): string | undefined {
  const list = useQuery(harnessesQueryOptions).data;
  if (!unsandboxed(runner)) return undefined;
  const meta = list?.find((h) => h.id === harness);
  return meta?.localRisk ? meta.label : undefined;
}

/**
 * Whether a profile runs on a runner that isn't sandboxed, on a harness for which that widens access (spec §17.1a):
 * read from the harness list, like `useFullAccessLabel`, so the Profiles list and the pickers mark the same profiles.
 */
export function useFullAccess(): (p: {
  harness?: string | undefined;
  runner?: RunnerLike;
}) => boolean {
  const list = useQuery(harnessesQueryOptions).data;
  return (p) =>
    unsandboxed(p.runner) && Boolean(list?.some((h) => h.id === p.harness && h.localRisk));
}
