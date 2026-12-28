import { ApiError } from "@brownie/shared";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { FormOutcome, NO_OUTCOME, useOutcome } from "@/components/forms/form-outcome";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Spinner } from "@/components/ui/spinner";
import { useLatchedMobile } from "@/hooks/use-latched-mobile";
import { cn } from "@/lib/utils";

/** A button that carries a name wraps to two lines; it is never truncated (DESIGN.md → Overlays).
 *  `shrink min-w-0 max-w-full` undo Button's `shrink-0`, which held the max-content width in the flex footer;
 *  the touch-height override keeps `pointer-coarse:h-10` from pinning a wrapped label to one line. */
const ACTION_CLASS =
  "shrink min-w-0 max-w-full whitespace-normal h-auto min-h-8 pointer-coarse:h-auto pointer-coarse:min-h-10 py-1.5 text-center [overflow-wrap:anywhere]";
/** Body and detail stacked; the outcome line lives in the footer band. */
const MIDDLE_CLASS = "flex flex-col gap-3";

export type ConfirmDialogProps = {
  open: boolean;
  onOpenChange(o: boolean): void;
  title: ReactNode;
  body: ReactNode;
  /** A muted line under the body, outside the description (e.g. the error that led here). */
  detail?: ReactNode;
  confirmLabel: string;
  /** The action button's text while the request is out ("Terminating…"), next to a spinner. */
  pendingLabel: ReactNode;
  onConfirm(): Promise<void> | void;
  /** Where focus goes on close, when there is no trigger to return to (opened from a menu). */
  onCloseAutoFocus?: (e: Event) => void;
  /** "destructive" (the default) is the crimson button; "default" is the primary one, for an action that can be undone. */
  tone?: "default" | "destructive";
};

/** For destructive, irreversible actions only. The action is named in the title and on the button.
 *  A centered dialog on desktop, a bottom drawer on phones (decided per opening). */
export function ConfirmDialog(props: ConfirmDialogProps) {
  return <ConfirmFrame {...props} />;
}

/** What `ConfirmDialog` and `TypedConfirm` share. */
export function ConfirmFrame({
  open,
  onOpenChange,
  title,
  body,
  detail,
  confirmLabel,
  pendingLabel,
  onConfirm,
  onCloseAutoFocus,
  tone = "destructive",
  field,
  focusRef,
  heldBy,
  blocked,
  over,
  closable = false,
  actionClassName,
}: ConfirmDialogProps & {
  /** Under the body. `submit` does what the action button does. */
  field?: (s: { pending: boolean; submit(e: { preventDefault(): void }): void }) => ReactNode;
  /** What has the focus on open, in place of Cancel. The body isn't scrolled to it: it opens at its top. */
  focusRef?: RefObject<HTMLElement | null>;
  /** The action is held, and the element with this id says why. */
  heldBy?: string | undefined;
  /** Why the action can't run now, above the buttons. It is held. */
  blocked?: string | undefined;
  /** Why it can't run any more: this takes the place of the body, and only Close is left. */
  over?: string | undefined;
  /** It can be closed while the request is out, which goes on. */
  closable?: boolean;
  actionClassName?: string;
}) {
  const mobile = useLatchedMobile(open);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const o = useOutcome();
  // The error belongs to one opening of the dialog, and to what could be done then.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on every change of these
  useEffect(() => o.clear(), [open, blocked, over]);
  // What had the focus may have gone.
  useEffect(() => {
    if (open && over) cancelRef.current?.focus();
  }, [open, over]);
  const held = heldBy !== undefined || blocked !== undefined;
  const stuck = pending && !closable;
  async function confirm(e: { preventDefault(): void }) {
    // Radix closes on Action click; hold it open until the work resolves.
    e.preventDefault();
    if (pending || held) return;
    setPending(true);
    o.clear();
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (err) {
      o.fail(err instanceof ApiError ? err.message : "Something went wrong. Try again.");
    } finally {
      setPending(false);
    }
  }
  // While stuck, Escape, outside click, drag and Cancel are ignored: the request cannot be
  // abandoned, so the dialog says so by staying put and showing the action's pending label.
  // The action uses aria-disabled (not disabled) so focus stays on it instead of falling to <body>.
  const action = (
    <Button
      variant={tone}
      className={cn(ACTION_CLASS, actionClassName)}
      aria-busy={pending || undefined}
      aria-disabled={pending || held || undefined}
      aria-describedby={heldBy}
      onClick={confirm}
    >
      {pending && <Spinner />}
      {pending ? pendingLabel : confirmLabel}
    </Button>
  );
  const outcome = over ? NO_OUTCOME : blocked ? { error: blocked, outcomeKey: 0 } : o.outcome;
  const outcomeLine = <FormOutcome outcome={outcome} className="basis-full" />;
  const dismissLabel = over || (pending && closable) ? "Close" : "Cancel";
  const description = over ? <span role="alert">{over}</span> : body;
  const middle = !over && (
    <>
      {detail}
      {field?.({ pending, submit: confirm })}
    </>
  );

  if (mobile) {
    return (
      <Drawer
        open={open}
        onOpenChange={(next) => !stuck && onOpenChange(next)}
        dismissible={!stuck}
      >
        <DrawerContent
          role="alertdialog"
          aria-modal="true"
          onPointerDownOutside={(e) => stuck && e.preventDefault()}
          onEscapeKeyDown={(e) => stuck && e.preventDefault()}
          onCloseAutoFocus={onCloseAutoFocus}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            (focusRef?.current ?? cancelRef.current)?.focus({ preventScroll: true });
          }}
        >
          <DrawerHeader>
            <DrawerTitle className="line-clamp-none">{title}</DrawerTitle>
          </DrawerHeader>
          <DrawerBody className={MIDDLE_CLASS}>
            <DrawerDescription className="[overflow-wrap:anywhere]">
              {description}
            </DrawerDescription>
            {middle}
          </DrawerBody>
          <DrawerFooter className="pt-2">
            {outcomeLine}
            {!over && action}
            <Button
              ref={cancelRef}
              variant="outline"
              aria-disabled={stuck || undefined}
              onClick={() => !stuck && onOpenChange(false)}
            >
              {dismissLabel}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !stuck && onOpenChange(next)}>
      <AlertDialogContent
        className="sm:max-w-md max-h-[calc(100svh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]"
        onCloseAutoFocus={onCloseAutoFocus}
        onOpenAutoFocus={(e) => {
          // Without one, Radix gives it to Cancel.
          if (!focusRef?.current) return;
          e.preventDefault();
          focusRef.current.focus({ preventScroll: true });
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{title}</AlertDialogTitle>
        </AlertDialogHeader>
        {/* The room at the sides keeps a field's focus ring whole. */}
        <div className={`-mx-1 min-h-0 overflow-y-auto px-1 ${MIDDLE_CLASS}`}>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {description}
          </AlertDialogDescription>
          {middle}
        </div>
        <AlertDialogFooter className="flex-wrap pt-2">
          {outcomeLine}
          <AlertDialogCancel
            ref={cancelRef}
            autoFocus={!focusRef}
            aria-disabled={stuck || undefined}
            onClick={(e) => stuck && e.preventDefault()}
          >
            {dismissLabel}
          </AlertDialogCancel>
          {!over && <AlertDialogAction asChild>{action}</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
