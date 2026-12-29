import { X } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import type { Arrival } from "@/lib/use-arrival";

/**
 * What a form's field has picked, as chips. Removing one moves the focus to the next chip's ✕, else the previous one's,
 * else to Add, the element with `addId`. Draws nothing with nothing picked.
 */
export function PickedChips({
  label,
  picked,
  addId,
  onChange,
  children,
}: {
  label: string;
  picked: readonly string[];
  addId: string;
  onChange(picked: string[]): void;
  /** One `PickedChip`, keyed by its value. */
  children(value: string, remove: () => void): ReactNode;
}) {
  const list = useRef<HTMLUListElement>(null);
  if (picked.length === 0) return null;
  const remove = (value: string) => {
    const at = picked.indexOf(value);
    // The last chip takes this list with it.
    const ul = list.current;
    flushSync(() => onChange(picked.filter((p) => p !== value)));
    const left = ul?.isConnected ? ul.querySelectorAll("button") : undefined;
    const next = left?.[Math.min(at, left.length - 1)] ?? document.getElementById(addId);
    next?.focus();
  };
  return (
    <ul ref={list} aria-label={label} className="flex min-w-0 flex-wrap gap-1.5">
      {picked.map((value) => children(value, () => remove(value)))}
    </ul>
  );
}

export function PickedChip({
  value,
  removeLabel,
  onRemove,
  disabled,
  arrival,
  onArrivedEnd,
  children,
}: {
  /** Marks the chip (`data-picked`), so that a caller can move the focus to it. */
  value: string;
  removeLabel: string;
  onRemove(): void;
  disabled?: boolean | undefined;
  /** The arrival tint, while the chip holds it. */
  arrival?: Arrival | undefined;
  onArrivedEnd?: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <li
      data-picked={value}
      data-arrived={arrival}
      onTransitionEnd={arrival === "fading" ? onArrivedEnd : undefined}
      className="inline-flex max-w-full min-w-0 items-center rounded-md border border-input pl-1.5 text-sm"
    >
      {children}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        inForm
        aria-label={removeLabel}
        // Square at 40px on touch; the ring is inset so that it stays off the name beside it.
        className="shrink-0 text-muted-foreground focus-visible:outline-offset-[-2px] pointer-coarse:min-w-10"
        disabled={disabled}
        onClick={onRemove}
      >
        <X aria-hidden="true" />
      </Button>
    </li>
  );
}
