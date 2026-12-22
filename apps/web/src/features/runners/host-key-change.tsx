import { CircleAlert } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { sandboxRiskCopy } from "@/features/agents/sandbox-risk";
import { monoClass, smallClass } from "@/features/settings/shared";
import { hostKeyText } from "./host-key-format";
import { RUNNER_PAGE_COPY as COPY } from "./messages";
import { NoBreakHyphens } from "./runner-notice";

/**
 * A changed host key (design B6, CPO clarification 8): DESIGN's Risk acknowledgement, inline behind a 1px left rule at
 * the top of the runner page. The checkbox is validated on Trust only, with the button left enabled.
 */
export function HostKeyChange({
  id: blockId,
  runnerLabel,
  oldFingerprint,
  newFingerprint,
  onTrust,
}: {
  /** The block's id: a held Connect points at it. */
  id?: string;
  runnerLabel: string;
  oldFingerprint: string;
  newFingerprint: string;
  onTrust(): Promise<void>;
}) {
  const id = useId();
  const [checked, setChecked] = useState(false);
  const [refused, setRefused] = useState(false);
  const [pending, setPending] = useState(false);
  const showError = refused && !checked;
  const errorId = `${id}-error`;

  async function trust() {
    if (pending) return;
    if (!checked) {
      setRefused(true);
      return;
    }
    setPending(true);
    try {
      await onTrust();
    } finally {
      setPending(false);
    }
  }

  return (
    <div id={blockId} className="grid min-w-0 gap-2 border-l border-border pl-3">
      <p className="flex items-start gap-1.5 text-sm font-medium text-destructive">
        <CircleAlert aria-hidden="true" className="mt-[3px] size-3.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <NoBreakHyphens>{COPY.hostKeyChanged(runnerLabel)}</NoBreakHyphens>
        </span>
      </p>
      <dl className={`${smallClass} grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1`}>
        <dt className="text-muted-foreground">{COPY.hostKeyOld}</dt>
        <dd className={`${monoClass} select-text [overflow-wrap:anywhere]`}>
          {hostKeyText(oldFingerprint)}
        </dd>
        <dt className="text-muted-foreground">{COPY.hostKeyNew}</dt>
        <dd className={`${monoClass} select-text [overflow-wrap:anywhere]`}>
          {hostKeyText(newFingerprint)}
        </dd>
      </dl>
      <div className="flex min-h-7 items-start gap-2 pointer-coarse:min-h-10 pointer-coarse:items-center">
        <Checkbox
          id={`${id}-ack`}
          checked={checked}
          aria-invalid={showError || undefined}
          aria-describedby={showError ? errorId : undefined}
          onCheckedChange={(c) => setChecked(c === true)}
          className="mt-0.5 pointer-coarse:mt-0"
        />
        <label htmlFor={`${id}-ack`} className={smallClass}>
          <NoBreakHyphens>{COPY.hostKeyCheckbox(runnerLabel)}</NoBreakHyphens>
        </label>
      </div>
      <div className="grid gap-1">
        <Button
          className="w-fit"
          aria-busy={pending || undefined}
          aria-describedby={showError ? errorId : undefined}
          onClick={() => void trust()}
        >
          {pending && <Spinner />}
          {COPY.hostKeyTrust}
        </Button>
        {showError && (
          <p id={errorId} className={`${smallClass} flex items-start gap-1.5 text-destructive`}>
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {sandboxRiskCopy(runnerLabel).error}
          </p>
        )}
      </div>
    </div>
  );
}
