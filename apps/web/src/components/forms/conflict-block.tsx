import { type ReactNode, useEffect, useRef } from "react";

/** The save-conflict block: the message and what each action does, announced as an alert. Focus lands on
 *  the container on mount, never on a button, so a keyboard user hears it before choosing.
 *  `children` are the actions (Reload / Overwrite / Recreate file) as ghost Buttons; `detailId` lets them
 *  point `aria-describedby` at the detail. */
export function ConflictBlock({
  message,
  detail,
  detailId,
  children,
}: {
  message: string;
  detail?: string;
  /** The id of the detail line, so the actions can point `aria-describedby` at it. */
  detailId?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="grid justify-items-start gap-2 text-sm outline-none" // ui-contract:allow programmatic focus target, not interactive
    >
      <p>{message}</p>
      {detail !== undefined && (
        <p id={detailId} className="text-[0.8125rem] text-muted-foreground">
          {detail}
        </p>
      )}
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}
