import type { RunnerView } from "@brownie/shared";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { terminateDeletes } from "../runners/messages";

export const terminateBody = (runner: RunnerView | null | undefined, browserOn = false) =>
  `It stops now, ending any work in progress, and its session can't continue. Messages waiting for it are dropped. ${terminateDeletes(runner, browserOn)}`;

/** S7 UI design §5.2: names what is lost; the button names the action. A failure keeps it open
 *  with the error in ConfirmDialog's own alert line. */
export function TerminateDialog({
  handle,
  runner,
  browserOn,
  open,
  onOpenChange,
  onConfirm,
  onCloseAutoFocus,
}: {
  handle: string;
  runner: RunnerView | null | undefined;
  /** The agent's Browser setting is on, so it has a profile with sign-ins. */
  browserOn: boolean;
  open: boolean;
  onOpenChange(o: boolean): void;
  onConfirm(): Promise<void>;
  onCloseAutoFocus(e: Event): void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Terminate @${handle}?`}
      body={terminateBody(runner, browserOn)}
      confirmLabel={`Terminate @${handle}`}
      pendingLabel="Terminating…"
      onConfirm={onConfirm}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
