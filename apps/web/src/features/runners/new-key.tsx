import type { RunnerDetail } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InlineOutcome } from "@/components/inline-outcome";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { rekeyRunner, runnerQueryKey, runnersQueryOptions } from "./api";
import { REKEY_COPY as COPY } from "./messages";
import { NoBreakHyphens } from "./runner-notice";
import { failureText } from "./setup-section";

/**
 * New key (CPO clarifications 50 and 51), beside Copy public key (Setup's, or Connection's once Setup is gone): a fresh SSH key replaces the old one;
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
    // Beside Copy public key: its outcome line wraps under the pair.
    <div className="contents">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="w-fit pointer-coarse:min-h-10"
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
        title={<NoBreakHyphens>{COPY.title(runner.label)}</NoBreakHyphens>}
        body={<NoBreakHyphens>{COPY.body(runner.label)}</NoBreakHyphens>}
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
