import type { ReactNode } from "react";
import { FieldNote, noteDescribedBy } from "@/components/field-note";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

type Props = {
  name: string;
  /** A string for a single input; a legend may carry a marker beside the name. */
  label: ReactNode;
  error?: ReactNode;
  /** Muted hint under the field. An error or warning replaces it in the same reserved line. */
  help?: ReactNode;
  /** A transient problem: described but not invalid (the value may be fine). */
  warning?: string;
  /** Group of controls: a fieldset with a legend instead of a label for one input. */
  legend?: boolean;
  /** A control at the end of the label row (a ghost "Add credential"); single-input fields only. */
  action?: ReactNode;
  /** A control right after the error or warning on the note line (New session's "Restore it"). */
  noteAction?: ReactNode;
  /**
   * A control at the end of a group's legend row (profile mode's "Add skill"). Takes the same wiring as `children`;
   * the group is still named by the label alone.
   */
  legendAction?: (a: { id: string; describedBy?: string; invalid: boolean }) => ReactNode;
  /** Rendered after the note line (a summary under a group). */
  below?: ReactNode;
  /**
   * No note line: a control inside the group has the field's note slot for now (a list's open editor shows its own
   * help or error there), so two notes never stack. Pass no help, error or warning with it.
   */
  noNote?: boolean;
  /** Extra persistent ids, appended to the visible note's id. */
  describedBy?: string;
  /**
   * The label is for assistive tech only (a heading nearby already names the field). A group's legend too, when it
   * has no legend action.
   */
  hideLabel?: boolean;
  /** The control isn't labelable (an empty state's text in its place): the label is plain text, not a `<label for>`. */
  plainLabel?: boolean;
  /**
   * Side by side with other fields (an env row's Name and Value): the field spans three rows of its parent grid and
   * shares them (label row, control, note) through subgrid, so a label row with an action (Insert secret, taller than a
   * plain label) can't push this field's control out of line with its neighbours'. Exactly three rows: a single-input
   * field with a visible `<label>`, so not with `legend`, `below`, `hideLabel` (an sr-only label leaves the grid flow)
   * or `plainLabel` (it doesn't centre in the shared label row).
   */
  subgrid?: boolean;
  /** Placement in the parent grid (a column span); for a `subgrid` field. */
  className?: string;
  children: (a: { id: string; describedBy?: string; invalid: boolean }) => ReactNode;
};

export function FieldShell({
  name,
  label,
  error,
  help,
  warning,
  legend,
  action,
  noteAction,
  legendAction,
  below,
  noNote,
  describedBy: extra,
  hideLabel,
  plainLabel,
  subgrid,
  className,
  children,
}: Props) {
  const id = `field-${name}`;
  const describedBy =
    [noteDescribedBy(id, { help, error, warning }), extra].filter(Boolean).join(" ") || undefined;
  const body = children({ id, describedBy, invalid: Boolean(error) });
  const tail = (
    <>
      {noNote ? null : (
        <FieldNote id={id} help={help} error={error} warning={warning} errorAction={noteAction} />
      )}
      {below}
    </>
  );
  if (legend) {
    const legendEnd = legendAction?.({ id, describedBy, invalid: Boolean(error) });
    return (
      <fieldset
        data-field=""
        className="grid min-w-0 gap-1.5"
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        aria-labelledby={legendEnd ? `${id}-legend` : undefined}
      >
        {legendEnd ? (
          <legend className="w-full">
            <span className="flex min-h-7 items-center justify-between gap-2 max-[16rem]:flex-wrap">
              <span id={`${id}-legend`} className="text-[0.8125rem] font-medium">
                {label}
              </span>
              {legendEnd}
            </span>
          </legend>
        ) : (
          <legend
            id={`${id}-legend`}
            className={hideLabel ? "sr-only" : "text-[0.8125rem] font-medium"}
          >
            {label}
          </legend>
        )}
        {body}
        {tail}
      </fieldset>
    );
  }
  const labelEl = plainLabel ? (
    <span className={hideLabel ? "sr-only" : "text-[0.8125rem] leading-none font-medium"}>
      {label}
    </span>
  ) : (
    <Label htmlFor={id} className={hideLabel ? "sr-only" : "text-[0.8125rem]"}>
      {label}
    </Label>
  );
  return (
    <div
      data-field=""
      className={cn("grid min-w-0 gap-1.5", subgrid && "row-span-3 grid-rows-subgrid", className)}
    >
      {action ? (
        <div className="flex min-h-7 items-center justify-between gap-2 max-[16rem]:flex-wrap">
          {labelEl}
          {action}
        </div>
      ) : (
        labelEl
      )}
      {body}
      {tail}
    </div>
  );
}
