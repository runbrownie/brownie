import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

/** A standing fact about who can open a project's files, above or below its agents: not an error, so in ink. */
export function AccessWarning({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="flex items-start gap-1.5 text-[0.8125rem] leading-[1.125rem]">
      <TriangleAlert
        role="img"
        aria-label="Warning"
        className="mt-0.5 size-3.5 shrink-0 text-warning"
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}
