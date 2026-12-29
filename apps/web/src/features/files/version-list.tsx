import { type FileVersion, HISTORY_DAYS } from "@brownie/shared";
import { type KeyboardEvent, type Ref, useId } from "react";
import { ChangedBy } from "@/features/files/changed-by";
import { formatModified, formatSize } from "@/features/files/format";
import { cn } from "@/lib/utils";

/** A file's versions, newest first: the first is the file as it is. Up and Down move the selection. */
export function VersionList({
  versions,
  selected,
  selectedRef,
  onSelect,
  onOpen,
}: {
  versions: FileVersion[];
  selected: number;
  /** The selected row, for the page to give it the focus. */
  selectedRef: Ref<HTMLDivElement>;
  onSelect(id: number): void;
  onOpen(id: number): void;
}) {
  const heading = useId();
  const now = new Date();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>, at: number) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onOpen((versions[at] as FileVersion).id);
      return;
    }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const next = versions[at + step];
    if (!next) return;
    onSelect(next.id);
    (e.currentTarget.parentElement?.children[at + step] as HTMLElement | undefined)?.focus();
  };
  return (
    <>
      <h3 id={heading} className="shrink-0 py-2 text-[0.8125rem] font-medium">
        Earlier versions
      </h3>
      <div
        role="listbox"
        aria-labelledby={heading}
        // `relative`: each agent row's sr-only handle (ChangedBy) is held here, never stretching the page (#210).
        className="relative min-h-0 flex-1 overflow-y-auto"
      >
        {versions.map((v, i) => (
          <div
            key={v.id}
            ref={v.id === selected ? selectedRef : undefined}
            role="option"
            aria-selected={v.id === selected}
            tabIndex={v.id === selected ? 0 : -1}
            onClick={() => onOpen(v.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              "flex min-h-14 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[0.8125rem] leading-[1.125rem] outline-offset-[-2px]",
              v.id === selected ? "bg-accent" : "hover:bg-muted",
            )}
          >
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="tabular-nums">
                {i === 0 ? "Now · current" : formatModified(v.at, now)}
              </span>
              <span className="flex min-w-0 [overflow-wrap:anywhere]">
                <ChangedBy by={v.by} />
              </span>
              {v.restoredFrom !== null && (
                <span className="text-muted-foreground">
                  Restored from {formatModified(v.restoredFrom, now)}
                </span>
              )}
            </span>
            {v.size !== null && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {formatSize(v.size)}
              </span>
            )}
          </div>
        ))}
      </div>
      <p className="shrink-0 pt-2 text-[0.8125rem] text-muted-foreground">
        Earlier versions are kept for {HISTORY_DAYS} days.
      </p>
    </>
  );
}
