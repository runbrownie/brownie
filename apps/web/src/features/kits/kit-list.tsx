import type { KitSummary } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { CircleAlert, MoreHorizontal, TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { useExport } from "@/components/export-import";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toaster";
import { ProfileName } from "@/features/profiles/profile-name";
import { preloadSheet } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { exportKit, useDeleteKit } from "./api";
import { KitDeleteDialog } from "./kit-delete-dialog";

const DEFAULT_KIT = "default";
const NEW_KIT = { kind: "new-kit" } as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "2 issues" in words plus an icon (never colour alone); an invalid kit (an error) sets the icon. */
function IssueCount({ issues, valid }: { issues: number; valid: boolean }) {
  if (issues === 0) return null;
  const Icon = valid ? TriangleAlert : CircleAlert;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[0.8125rem]">
      <Icon
        aria-hidden="true"
        className={valid ? "size-3.5 text-warning" : "size-3.5 text-destructive"}
      />
      {plural(issues, "issue")}
    </span>
  );
}

/** "4 agents · 2 profiles"; a zero part is left out, and nothing at all when nobody carries it. */
function carriedByText({ agents, profiles }: KitSummary["carriedBy"]) {
  return [agents && plural(agents, "agent"), profiles && plural(profiles, "profile")]
    .filter(Boolean)
    .join(" · ");
}

/** The row's carried-by cell: a counted kit, or `default`, which every agent carries. */
function CarriedBy({ kit }: { kit: KitSummary }) {
  if (kit.name === DEFAULT_KIT) return <span>Always included</span>;
  const text = carriedByText(kit.carriedBy);
  return text ? <span className="text-muted-foreground">{text}</span> : null;
}

/** One muted line plus the primary action, under the `default` row (spec §13.0, §13.6). */
function EmptyKits() {
  return (
    <div className="grid justify-items-start gap-3">
      <p className="text-sm text-muted-foreground">
        No other kits yet. A kit is a set of tools, secrets and skills that agents share.
      </p>
      <Button
        onClick={() => openSheet(NEW_KIT)}
        onPointerEnter={() => preloadSheet(NEW_KIT.kind)}
        onFocus={() => preloadSheet(NEW_KIT.kind)}
      >
        New kit
      </Button>
    </div>
  );
}

/** A row (spec §13.6): the display name (the row's link to the editor) over the permanent name, the description clamped to two lines, carried by and
 *  the issue count. From md (of the list's width) they are columns; below, the row stacks. */
function KitRow({ kit: k }: { kit: KitSummary }) {
  return (
    <div className="grid min-h-11 gap-x-4 pr-10 gap-y-1 px-2 py-2 text-sm @min-[48rem]:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_9rem_6rem] @min-[48rem]:items-baseline">
      <ProfileName
        name={k.name}
        label={
          <Link
            to="/kits/$name"
            params={{ name: k.name }}
            data-slot="kit-display-name"
            className="after:absolute after:inset-0 focus-visible:outline-transparent focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
          >
            {k.displayName}
          </Link>
        }
      />
      {k.description ? (
        <p className="line-clamp-2 min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
          {k.description}
        </p>
      ) : (
        // Holds the column from md; nothing to read.
        <span aria-hidden="true" className="hidden @min-[48rem]:block" />
      )}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 @min-[48rem]:contents">
        <span className="@min-[48rem]:justify-self-start">
          <CarriedBy kit={k} />
        </span>
        <span className="@min-[48rem]:justify-self-end">
          <IssueCount issues={k.issues} valid={k.valid} />
        </span>
      </div>
      {k.name === DEFAULT_KIT ? null : <KitMenu kit={k} />}
    </div>
  );
}

/** The row's ⋯ (above the row's link): Export and Delete, as on the kit's page. `default` has neither. A kit that is
 *  carried is refused by the server, and the dialog then names who carries it. */
function KitMenu({ kit: k }: { kit: KitSummary }) {
  const exporting = useExport("kit", k.name, exportKit);
  const del = useDeleteKit();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // The dialog opens once the menu has gone and focus is back on ⋯, so the dialog returns it there when it closes.
  const handoff = useRef(false);
  return (
    <div className="absolute top-1 right-1 z-10">
      <AdaptiveMenu title={k.displayName}>
        <AdaptiveMenuTrigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            aria-label={`Actions for ${k.displayName}`}
          >
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent
          align="end"
          onCloseAutoFocus={(e) => {
            if (!handoff.current) return;
            handoff.current = false;
            e.preventDefault();
            trigger.current?.focus();
            setDeleteOpen(true);
          }}
        >
          <AdaptiveMenuItem onSelect={() => void exporting.run()}>Export</AdaptiveMenuItem>
          <AdaptiveMenuItem
            variant="destructive"
            opensOverlay
            onSelect={() => {
              handoff.current = true;
            }}
          >
            Delete…
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
      <KitDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        name={k.name}
        carriers={{ agents: [], profiles: [] }}
        onDelete={async () => {
          await del.mutateAsync(k.name);
          notify({ text: `Deleted ${k.name}.` });
        }}
      />
    </div>
  );
}

/** `default` is pinned first (the server sends it first too); the rest keep the server's order. */
const pinDefault = (kits: KitSummary[]) => [
  ...kits.filter((k) => k.name === DEFAULT_KIT),
  ...kits.filter((k) => k.name !== DEFAULT_KIT),
];

export function KitList({ kits }: { kits: KitSummary[] }) {
  const rows = pinDefault(kits);
  const onlyDefault = rows.every((k) => k.name === DEFAULT_KIT);
  return (
    <>
      {rows.length > 0 && (
        <ul className="@container divide-y divide-border border-y border-border">
          {rows.map((k) => (
            <li key={k.name} className="bwn-row relative">
              <KitRow kit={k} />
            </li>
          ))}
        </ul>
      )}
      {onlyDefault && <EmptyKits />}
    </>
  );
}
