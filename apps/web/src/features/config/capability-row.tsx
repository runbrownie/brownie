import type { LayerSource } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { Ellipsis } from "lucide-react";
import { type ReactNode, useRef } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { linkClass } from "@/features/settings/shared";
import { CAPABILITY_COPY } from "./messages";
import { sourceName } from "./override-disclosure";

/** Which kit-editor row a link names (`/kits/acme?env=GH_TOKEN`): the section's search key. */
export type RowParam = "env" | "mcp" | "skill";

/**
 * A row's source as words (spec §13.0): "default kit", "kit acme" with the name in mono linked to that kit's row, or the
 * form's own group ("this agent").
 */
export function SourceLabel({
  source,
  param,
  subject,
  ownGroup,
}: {
  source: LayerSource;
  param: RowParam;
  subject: string;
  ownGroup: string;
}) {
  if (source.kind !== "kit") return <>{sourceName(source, ownGroup)}</>;
  return (
    <>
      kit{" "}
      <Link
        to="/kits/$name"
        params={{ name: source.name }}
        search={{ [param]: subject }}
        className={`font-mono ${linkClass}`}
      >
        {source.name}
      </Link>
    </>
  );
}

/**
 * A read-only row from a kit (spec §13.0 row anatomy): line 1 is the key and value, line 2 the muted source. At ≥md line
 * 2 moves to a right-hand column; below md (and at 200% text) it stays under the value. `min-h-8`, 40px on touch;
 * values wrap and never truncate. The row's ⋯ menu ends it.
 */
export function CapabilityRow({
  rowKey,
  line1,
  line2,
  menu,
}: {
  rowKey: string;
  line1: ReactNode;
  line2: ReactNode;
  menu: ReactNode;
}) {
  return (
    <li
      data-kit-row={rowKey}
      className="grid min-h-8 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 rounded-md px-2 pointer-coarse:min-h-10 md:grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto]"
    >
      <div className="col-start-1 row-start-1 min-w-0 py-1.5 text-sm [overflow-wrap:anywhere]">
        {line1}
      </div>
      <div className="col-start-1 row-start-2 min-w-0 pb-1.5 md:col-start-2 md:row-start-1 md:max-w-80 md:py-1.5 md:text-right">
        {line2}
      </div>
      <div className="col-start-2 row-start-1 md:col-start-3">{menu}</div>
    </li>
  );
}

/**
 * A kit row's ⋯ menu (spec §13.3): "Override in this agent" adds a prefilled own row (absent in a read-only form), and
 * "Edit kit" goes to the kit editor's row. A bottom drawer below md (AdaptiveMenu). The web's viewers are people, so
 * Edit kit is always offered; the server decides what saves.
 */
export function KitRowMenu({
  subject,
  source,
  param,
  ownGroup,
  onOverride,
}: {
  subject: string;
  source: LayerSource;
  param: RowParam;
  ownGroup: string;
  /** Adds the own row; returns where focus goes once the menu has closed. Absent: no Override item. */
  onOverride?: () => HTMLElement | null | undefined;
}) {
  // The row that takes focus after an override: the kit row (and this menu) are gone by then.
  const handoff = useRef<HTMLElement | null>(null);
  const kit = source.kind === "kit" ? source.name : "default";
  return (
    <AdaptiveMenu title={subject}>
      <AdaptiveMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="pointer-coarse:size-10"
          aria-label={`Actions for ${subject}`}
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent
        align="end"
        onCloseAutoFocus={(e) => {
          const to = handoff.current;
          if (!to) return;
          handoff.current = null;
          e.preventDefault();
          to.focus();
        }}
      >
        {onOverride ? (
          <AdaptiveMenuItem
            onSelect={() => {
              const to = onOverride() ?? null;
              handoff.current = to;
              to?.focus();
            }}
          >
            {CAPABILITY_COPY.overrideIn(ownGroup)}
          </AdaptiveMenuItem>
        ) : null}
        <AdaptiveMenuItem asChild>
          <Link to="/kits/$name" params={{ name: kit }} search={{ [param]: subject }}>
            {CAPABILITY_COPY.editKit}
          </Link>
        </AdaptiveMenuItem>
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
}
