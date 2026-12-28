import { History } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { useHistoryView } from "@/features/files/history-view";

const SAVE_FIRST = "Save or discard your changes to see earlier versions.";

/** The file strip's History: on while the versions show, and pressing it then goes back to the file. With unsaved
 *  changes it is held, and pressing it says why. */
export function HistoryButton({
  path,
  unsaved,
  onBack,
}: {
  path: string;
  unsaved: boolean;
  /** Given while the versions show. */
  onBack?: (() => void) | undefined;
}) {
  const { go } = useHistoryView();
  const why = useId();
  const [asked, setAsked] = useState(false);
  if (asked && !unsaved) setAsked(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        data-history
        aria-pressed={onBack !== undefined}
        // As the Inbox's Show read.
        className="aria-pressed:bg-selected aria-pressed:hover:bg-selected"
        aria-disabled={unsaved || undefined}
        aria-describedby={unsaved ? why : undefined}
        onClick={() => {
          if (onBack) onBack();
          else if (unsaved) setAsked(true);
          else go(path, { view: "versions" });
        }}
      >
        <History aria-hidden="true" data-icon="inline-start" />
        <span className="max-md:sr-only">History</span>
      </Button>
      {unsaved && (
        <>
          <span id={why} hidden>
            {SAVE_FIRST}
          </span>
          {/* On the page before the press: a live region says only what changes in it. */}
          <p
            role="status"
            className={
              asked
                ? "order-last basis-full text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
                : "sr-only"
            }
          >
            {asked && SAVE_FIRST}
          </p>
        </>
      )}
    </>
  );
}
