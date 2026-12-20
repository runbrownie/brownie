import type { RunnerListItem } from "@brownie/shared";
import { CircleAlert } from "lucide-react";
import { ReadOnlyLine } from "@/components/read-only-line";
import { RUNNER_COPY } from "./messages";
import { RunnerSelect, runnerItemLabel, type TeamDefaultOption } from "./runner-select";

export { runnerItemLabel };

/**
 * The runners a field offers (design A4, D2): every runner that can be used, and an unavailable one only when the
 * agent already names it (`current`), so it shows in the trigger.
 */
export function runnerOptions(list: readonly RunnerListItem[], current?: string): RunnerListItem[] {
  return list.filter((r) => r.status !== "unavailable" || r.name === current);
}

/**
 * The runner field (runners spec §14, design D2-D6): a Select of the offered runners,
 * the read-only line "Runner · <label>" when there is only one, and "No runner is available." when there is none.
 */
export function RunnerField({
  options,
  value,
  onChange,
  id,
  describedBy,
  invalid,
  refused,
  handle,
  teamDefault,
}: {
  options: readonly RunnerListItem[];
  value: string | undefined;
  onChange(name: string): void;
  id?: string | undefined;
  describedBy?: string | undefined;
  invalid?: boolean | undefined;
  /** With no runner: a refused Create makes the line itself the error (one message, focusable). */
  refused?: boolean | undefined;
  /** The agent the field is for, named in the unreachable note ("" before it has one; undefined for a profile). */
  handle?: string | undefined;
  /** A profile's or kit's unset option. */
  teamDefault?: TeamDefaultOption | undefined;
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
        {RUNNER_COPY.noneAvailable}
      </p>
    );
  if (only && !teamDefault)
    return (
      <ReadOnlyLine label={RUNNER_COPY.label} describedBy={describedBy}>
        {runnerItemLabel(only)}
      </ReadOnlyLine>
    );
  return (
    <RunnerSelect
      options={options}
      value={value}
      onChange={onChange}
      id={id}
      describedBy={describedBy}
      invalid={invalid}
      handle={handle}
      teamDefault={teamDefault}
    />
  );
}
