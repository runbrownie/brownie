import type { RunnerDetail } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineOutcome } from "@/components/inline-outcome";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { rekeyRunner, runnerQueryKey, runnersQueryOptions } from "./api";
import { REKEY_COPY as COPY } from "./messages";
import { failureText } from "./setup-section";

/**
 * New key (CPO clarifications 50 and 51), in the runner page's Connection section: a fresh SSH key replaces the old one;
 * the runner, its agents and its pinned host key stay, and the runner reads Not connected until the new key is added on
 * its machine and Connect runs. It asks first only while the runner is connected, because that drops the connection
 * and stops what runs on it. `onRekeyed` is told once the page has the new key (Setup comes back from step 1).
 */
export function NewKey({
  runner,
  connected,
  disabled = false,
  onRekeyed,
}: {
  runner: Pick<RunnerDetail, "name" | "label">;
  connected: boolean;
  /** Held while a connect is in flight: a new key would drop it. */
  disabled?: boolean;
  onRekeyed(): void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string>();
  // After a new key, focus belongs to Setup: the dialog must not give it back to this button.
  const rekeyed = useRef(false);

  async function make() {
    rekeyed.current = false;
    await rekeyRunner(runner.name);
    await qc.invalidateQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
    await qc.invalidateQueries({ queryKey: runnersQueryOptions.queryKey, exact: true });
    rekeyed.current = true;
    onRekeyed();
  }

  async function act() {
    if (pending) return;
    setPending(true);
    setFailed(undefined);
    try {
      await make();
    } catch (e) {
      setFailed(failureText(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-1">
      <Button
        variant="outline"
        className="w-fit"
        aria-disabled={pending || disabled || undefined}
        aria-busy={pending || undefined}
        onClick={() => {
          if (disabled) return;
          if (connected) setOpen(true);
          else void act();
        }}
      >
        {pending && <Spinner />}
        {COPY.action}
      </Button>
      <InlineOutcome tone={failed ? "error" : undefined}>{failed}</InlineOutcome>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={COPY.title(runner.label)}
        body={COPY.body(runner.label)}
        confirmLabel={COPY.confirm}
        pendingLabel={COPY.pending}
        onConfirm={make}
        onCloseAutoFocus={(e) => {
          if (rekeyed.current) e.preventDefault();
        }}
      />
    </div>
  );
}
