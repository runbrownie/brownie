import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { DelayedSpinner } from "@/components/delayed-spinner";
import { Elapsed } from "@/components/elapsed";

/** A request shows the time that has passed from this long on. */
const SHOW_TIME_MS = 10_000;

const WORDS = { archive: "Archiving…", restore: "Restoring…", delete: "Deleting…" };

/** What a project's row and page say of a delete that stopped. */
export function DeleteStopped({ children }: { children: ReactNode }) {
  return (
    <span className="text-destructive">
      <CircleAlert aria-hidden="true" className="mr-1.5 inline-block size-3.5 align-[-2px]" />
      {children}
    </span>
  );
}

/** What a project's row and page say while the server is asked to archive, restore or delete it. */
export function archiveWait(kind: keyof typeof WORDS | undefined, since: string | undefined) {
  if (!kind || !since) return undefined;
  return (
    <span>
      {/* It keeps its room from the start, so the word doesn't move. */}
      <span aria-hidden="true" className="mr-1.5 inline-block size-3.5 align-[-2px]">
        <DelayedSpinner />
      </span>
      {WORDS[kind]}
      {/* Its ticks aren't read out. */}
      <span aria-hidden="true">
        <Elapsed since={since} hideUnderMs={SHOW_TIME_MS} before={"\u00a0"} />
      </span>
    </span>
  );
}
