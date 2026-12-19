import { ConfirmDialog } from "@/components/confirm-dialog";

/** S7 UI design §5.3: Unpin after the grace deletes the drive folder within minutes, so it confirms. */
export function UnpinDialog({
  handle,
  open,
  onOpenChange,
  onConfirm,
}: {
  handle: string;
  open: boolean;
  onOpenChange(o: boolean): void;
  onConfirm(): Promise<void>;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Unpin and delete @${handle}'s drive folder?`}
      body="Its files and agent config are removed within 10 minutes; its session history stays."
      confirmLabel="Delete drive folder"
      pendingLabel="Unpinning…"
      onConfirm={onConfirm}
    />
  );
}
