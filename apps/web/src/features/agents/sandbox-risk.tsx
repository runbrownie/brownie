import { THIS_MACHINE_DOCKER } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { runnersQueryOptions } from "@/features/runners/api";
import { RUNNER_COPY } from "@/features/runners/messages";
import { harnessesQueryOptions } from "@/features/settings/api";

/**
 * The risk paragraph for a runner that isn't sandboxed, by the harness label. It points at This machine (Docker) only
 * when that runner is available on the server; read it with `useSandboxRiskParagraph`.
 */
export const sandboxRiskParagraph = (
  label: string,
  ssh: SshIdentity | undefined,
  docker: boolean,
) => {
  const choose = docker
    ? "Choose a sandboxed runner, such as This machine (Docker), unless you trust everything this agent will read and run."
    : "Choose a sandboxed runner unless you trust everything this agent will read and run.";
  const rest = `It has no approval prompts and no sandbox. Forbidden commands are a guard against mistakes, not a boundary. ${choose}`;
  return ssh
    ? `${label} will run on ${ssh.runner} as ${ssh.user} with full access. ${rest}`
    : `${label} will run directly on this machine with full access. ${rest}`;
};

/**
 * Whether This machine (Docker) is available on the server, read from the runner list: undefined while the list
 * loads, false when it can't be read.
 */
export function useDockerAvailable(): boolean | undefined {
  const query = useQuery(runnersQueryOptions);
  if (query.isPending) return undefined;
  return (
    query.data?.runners.some((r) => r.name === THIS_MACHINE_DOCKER && r.status === "ready") ?? false
  );
}

/** The risk paragraph, shared by every place that shows it; undefined until the runner list has settled. */
export function useSandboxRiskParagraph(label: string, ssh?: SshIdentity): string | undefined {
  const docker = useDockerAvailable();
  return docker === undefined ? undefined : sandboxRiskParagraph(label, ssh, docker);
}

/**
 * What choosing a runner that isn't sandboxed says when the harness has a `localRisk` (spec §17.1a), by the harness
 * label. The announcement is the same wherever the choice is made; the checkbox label and the submit error name the
 * act.
 */
export const sandboxRiskCopy = (ssh?: SshIdentity) => {
  const where = ssh
    ? `${ssh.runner} that ${ssh.user} can`
    : "this machine that the user running Brownie can";
  return {
    /** Create and Configure. */
    checkbox: `I understand this agent can read and change anything on ${where}.`,
    /** The profile editor: the profile's agents, not this one. */
    profileCheckbox: `I understand agents from this profile can read and change anything on ${where}.`,
    /** Creating, switching an agent's runner and saving a profile: one line, the checkbox beside it gives the context. */
    error: "Confirm you understand the risk first.",
    announce: "A Host runner needs your confirmation below.",
  };
};

/**
 * What the Add SSH runner sheet says when Host isolation is chosen: no harness yet, so the paragraph is about the
 * runner's agents, and so is the checkbox.
 */
export const hostRunnerRiskCopy = (ssh: SshIdentity) => ({
  paragraph: `Agents on ${ssh.runner} will run as ${ssh.user} with full access and no sandbox, so they can also open each other's files. Use Docker isolation unless you trust everything they will read and run.`,
  checkbox: `I understand agents on this runner can read and change anything on ${ssh.runner} that ${ssh.user} can.`,
  error: "Confirm you understand the risk first.",
});

/** Who an agent runs as on an SSH Host runner: the runner's label and the SSH user. */
export type SshIdentity = { runner: string; user: string };

/** The identity a risk block names when the runner is an SSH Host runner (not sandboxed, with an SSH user). */
export const sshIdentityOf = (
  r:
    | { label: string; sshUser?: string | undefined; capabilities: { sandboxed: boolean } }
    | null
    | undefined,
): SshIdentity | undefined =>
  r && !r.capabilities.sandboxed && r.sshUser ? { runner: r.label, user: r.sshUser } : undefined;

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
  ssh,
}: {
  label: string;
  /** Set on an SSH Host runner: the block names the runner and its user. */
  ssh?: SshIdentity | undefined;
  /** The profile editor's checkbox names the profile's agents. */
  variant?: "agent" | "profile" | "runner";
  checked: boolean;
  onChange(v: boolean): void;
  invalid?: boolean;
  describedBy?: string;
}) {
  const id = `field-ack-${useId()}`;
  const copy = sandboxRiskCopy(ssh);
  const paragraph = useSandboxRiskParagraph(label, ssh);
  const runnerCopy = variant === "runner" && ssh ? hostRunnerRiskCopy(ssh) : undefined;
  return (
    <div data-sandbox-risk="" className="mt-1 grid min-w-0 gap-2 border-l border-border pl-3">
      <p className="text-[0.8125rem] leading-[1.125rem] [overflow-wrap:anywhere]">
        {runnerCopy?.paragraph ?? paragraph}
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
          {runnerCopy?.checkbox ?? (variant === "profile" ? copy.profileCheckbox : copy.checkbox)}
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
  runner,
}: {
  inline?: boolean;
  /** The runner's label is already beside the badge. "Host" is dropped only when that label says it. */
  runner?: string;
} = {}) {
  const icon = (
    <TriangleAlert role="img" aria-label="Warning" className="size-3.5 shrink-0 text-warning" />
  );
  // In a subtitle that already names the harness, the runner reads first: "Codex · Host ⚠ full access".
  if (runner !== undefined && /\bHost\b/.test(runner))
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
