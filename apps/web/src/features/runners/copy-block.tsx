import { Copy } from "lucide-react";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
import { Button } from "@/components/ui/button";

/** A ghost button that copies `text` and says so (the 1.5 s check), a 40px hit on coarse pointers (design C7, J). */
export function CopyAction({ text, label }: { text: string; label: string }) {
  const { state, instant, copy } = useCopy();
  return (
    <span className="flex items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="w-fit pointer-coarse:min-h-10"
        // A keyboard-triggered click (Enter/Space) has detail 0: its feedback is instant.
        onClick={(e) => void copy(text, e.detail === 0)}
      >
        <CopyIcon
          state={state}
          instant={instant}
          idle={<Copy aria-hidden="true" className="size-3.5" />}
        />
        {label}
      </Button>
      {state === "failed" && <CopyFailed />}
    </span>
  );
}

/** A key as selectable text on a code plate, with a named Copy button on its own row under it (design C1, C7). */
export function KeyBlock({ value, copyLabel }: { value: string; copyLabel: string }) {
  return (
    <div className="grid min-w-0 gap-1">
      <pre className="rounded-md border border-code-border bg-code px-2.5 py-1.5 font-mono text-[0.8125rem] whitespace-pre-wrap select-text [overflow-wrap:anywhere]">
        {value}
      </pre>
      <CopyAction text={value} label={copyLabel} />
    </div>
  );
}
