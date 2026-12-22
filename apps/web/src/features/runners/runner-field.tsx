import type { RunnerStatus, RunnerSummary } from "@brownie/shared";
import { CircleAlert } from "lucide-react";
import { ReadOnlyLine } from "@/components/read-only-line";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RUNNER_COPY } from "./messages";

/** A runner's label with its status word when it isn't ready: "This machine (Host) · Unavailable". */
export function runnerItemLabel(r: { label: string; status: RunnerStatus }): string {
  if (r.status === "unavailable") return `${r.label} · ${RUNNER_COPY.unavailable}`;
  if (r.status === "unreachable") return `${r.label} · ${RUNNER_COPY.unreachable}`;
  return r.label;
}

/**
 * The runners a field offers (design A4, D2): every runner that can be used, and an unavailable one only when the
 * agent already names it (`current`), so it shows in the trigger.
 */
export function runnerOptions(list: readonly RunnerSummary[], current?: string): RunnerSummary[] {
  return list.filter((r) => r.status !== "unavailable" || r.name === current);
}

/**
 * The runner field (runners spec §14, the minimal one; PR8 brings the full field): a Select of the offered runners,
 * the read-only line "Runner · <label>" when there is only one, and "Add a runner first" when there is none.
 */
export function RunnerField({
  options,
  value,
  onChange,
  id,
  describedBy,
  invalid,
  refused,
}: {
  options: readonly RunnerSummary[];
  value: string | undefined;
  onChange(name: string): void;
  id?: string | undefined;
  describedBy?: string | undefined;
  invalid?: boolean | undefined;
  /** With no runner: a refused Create makes the line itself the error (one message, focusable). */
  refused?: boolean | undefined;
}) {
  const only = options.length === 1 ? options[0] : undefined;
  if (options.length === 0 && refused)
    return (
      <p
        id={id}
        role="alert"
        tabIndex={-1}
        aria-invalid="true"
        className="flex min-h-7 items-start gap-1.5 py-1 text-sm leading-5 text-destructive outline-none"
      >
        <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span>{RUNNER_COPY.none}</span>
      </p>
    );
  if (options.length === 0)
    return (
      <p id={id} aria-describedby={describedBy} className="min-h-7 py-1 text-sm leading-5">
        {RUNNER_COPY.none}
      </p>
    );
  if (only)
    return (
      <ReadOnlyLine label={RUNNER_COPY.label} describedBy={describedBy}>
        {runnerItemLabel(only)}
      </ReadOnlyLine>
    );
  return (
    <Select value={value ?? ""} onValueChange={onChange}>
      <SelectTrigger
        id={id}
        aria-label={RUNNER_COPY.label}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((r) => (
          <SelectItem
            key={r.name}
            value={r.name}
            textValue={runnerItemLabel(r)}
            {...(r.reason && r.status !== "ready" ? { description: r.reason } : {})}
          >
            {runnerItemLabel(r)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
