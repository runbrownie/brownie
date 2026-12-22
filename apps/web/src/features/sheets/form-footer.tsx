import { type ReactNode, useId } from "react";
import { FormOutcome, type Outcome, showsNotice } from "@/components/forms/form-outcome";
import { Button } from "@/components/ui/button";
import { SheetClose, SheetFooter, useSheetMobile } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";

/** Submit only sets `aria-disabled` while pending (it stays focusable), so the body's submit handler must itself
 *  ignore a second submit while `pending`. Close keeps the draft (never "Cancel"). A restored draft is announced quietly, with Discard beside it. */
export function SheetFormFooter({
  submitLabel,
  pendingLabel,
  pending,
  restored,
  onDiscard,
  left,
  submitClassName,
  outcome,
  hideSubmit,
  primary,
  submitDisabled,
  restoredLabel = "Draft restored",
}: {
  submitLabel: string;
  pendingLabel: string;
  pending: boolean;
  restored: boolean;
  onDiscard(): void;
  left?: ReactNode;
  /** e.g. a min width that fits the pending label, so the button doesn't change width while pending. */
  submitClassName?: string;
  /** The reserved line above the buttons: errors, success and a muted notice that describes the submit button. */
  outcome: Outcome;
  /** No primary at all, for a step the user can't take (DESIGN.md: never a dead primary). */
  hideSubmit?: boolean;
  /** Another primary in the submit's place, for a step that needs something else first (a link to set it up). */
  primary?: ReactNode;
  /** The step can't be taken yet and the form says why (an inline prerequisite is open): a real `disabled`. */
  submitDisabled?: boolean;
  /** What the quiet note says of a draft the sheet reopened with. */
  restoredLabel?: string;
}) {
  const noticeId = useId();
  const mobile = useSheetMobile();
  const aside = (left || restored) && (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-[0.8125rem] text-muted-foreground sm:mr-auto">
      {left}
      {restored && (
        <span className="inline-flex items-center gap-2">
          {restoredLabel} <span>·</span>{" "}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            inForm
            className="-ml-1 px-1"
            data-skip-validate
            onClick={onDiscard}
          >
            Discard
          </Button>
        </span>
      )}
    </div>
  );
  const line = (
    <FormOutcome
      outcome={outcome}
      pending={pending ? pendingLabel : undefined}
      noticeId={noticeId}
      className="basis-full -mb-1"
    />
  );
  const close = (
    <SheetClose asChild>
      {/* Closing doesn't count as leaving a field (DESIGN.md Validation). */}
      <Button type="button" variant="ghost" data-skip-validate>
        Close
      </Button>
    </SheetClose>
  );
  const submit =
    primary ??
    (hideSubmit ? null : (
      <Button
        type="submit"
        disabled={submitDisabled}
        aria-disabled={pending || undefined}
        aria-describedby={showsNotice(outcome) ? noticeId : undefined}
        className={submitClassName}
      >
        {pending && <Spinner />}
        {pending ? pendingLabel : submitLabel}
      </Button>
    ));
  // A phone drawer stacks full width: the action first, Close last at the bottom (DESIGN.md Overlays). DOM order
  // follows, so Tab order matches what is seen.
  // With an aside (a kept draft), the aside and Close share one row so the footer is not three tall rows.
  return mobile ? (
    <SheetFooter className="pt-2">
      {line}
      {submit}
      {aside ? (
        <div
          data-slot="footer-secondary-row"
          className="grid grid-cols-[1fr_auto] items-center gap-2"
        >
          {aside}
          {close}
        </div>
      ) : (
        close
      )}
    </SheetFooter>
  ) : (
    <SheetFooter className="pt-2">
      {line}
      {aside}
      {close}
      {submit}
    </SheetFooter>
  );
}
