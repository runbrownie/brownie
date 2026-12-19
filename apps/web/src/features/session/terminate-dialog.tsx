import type { RunnerView } from "@brownie/shared";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { terminateDeletes } from "../runners/messages";

export const terminateBody = (runner: RunnerView | null | undefined) =>
  `It stops now, ending any work in progress, and its session can't continue. Messages waiting for it are dropped. ${terminateDeletes(runner)}`;

/** S7 UI design §5.2: names what is lost; the button names the action. A failure keeps it open
 *  with the error in ConfirmDialog's own alert line. */
export function TerminateDialog({
  handle,
  runner,
  open,
  onOpenChange,
  onConfirm,
  onCloseAutoFocus,
}: {
  handle: string;
  runner: RunnerView | null | undefined;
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
      body={terminateBody(runner)}
      confirmLabel={`Terminate @${handle}`}
      pendingLabel="Terminating…"
      onConfirm={onConfirm}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
