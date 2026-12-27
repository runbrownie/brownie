import { HARNESSES, isReservedProfileName, type profileSummarySchema } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { CircleAlert, MoreHorizontal, TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
import type { z } from "zod";
import { useExport } from "@/components/export-import";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toaster";
import { FullAccessBadge, useFullAccess } from "@/features/agents/sandbox-risk";
import { preloadSheet, sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { exportProfile, useDeleteProfile } from "./api";
import { DeleteProfileDialog } from "./delete-profile-dialog";
import { ProfileName } from "./profile-name";
import { SpawnableByPeek } from "./spawnable-by-peek";

type Summary = z.infer<typeof profileSummarySchema>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "2 issues" in words plus an icon (never colour alone); an error, if any, sets the icon. */
function IssueCount({ errors, warnings }: { errors: number; warnings: number }) {
  const n = errors + warnings;
  if (n === 0) return null;
  const Icon = errors > 0 ? CircleAlert : TriangleAlert;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[0.8125rem]">
      <Icon
        aria-hidden="true"
        className={errors > 0 ? "size-3.5 text-destructive" : "size-3.5 text-warning"}
      />
      {plural(n, "issue")}
    </span>
  );
}

/** A folder made on disk with a name the web's static routes take (`new`): `/profiles/<name>` opens
 *  that page instead, so the row isn't a link and says what to do. */
function ReservedRow({ name }: { name: string }) {
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-0.5 px-2 py-2 text-sm">
      <span className="min-w-0 font-mono text-[0.8125rem]">{name}</span>
      <span className="flex items-center gap-1.5 text-[0.8125rem]">
        <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        Rename this folder: its name is reserved.
      </span>
    </div>
  );
}

const NEW_PROFILE = { kind: "new-profile" } as const;

/** One muted line plus the primary action (spec §13.0). */
function EmptyProfiles() {
  return (
    <div className="grid justify-items-start gap-3">
      <p className="text-sm text-muted-foreground">
        No profiles yet. A profile is a saved starting point for new agents.
      </p>
      <Button
        onClick={() => openSheet(NEW_PROFILE)}
        onPointerEnter={() => preloadSheet(NEW_PROFILE.kind)}
        onFocus={() => preloadSheet(NEW_PROFILE.kind)}
      >
        New profile
      </Button>
    </div>
  );
}

/** A row (spec §13.5): the display name (the row's link) over the folder name, the description clamped to two lines,
 *  the issue count and "may spawn it". From md (of the list's width) they are columns; below, the row stacks. */
function ProfileRow({ profile: p }: { profile: Summary }) {
  const fullAccess = useFullAccess();
  return (
    <div className="grid pr-10 gap-x-4 gap-y-1 px-2 py-2 text-sm @min-[48rem]:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_6rem_6rem] @min-[48rem]:items-baseline">
      <ProfileName
        name={p.name}
        label={
          <Link
            to="/profiles/$name"
            params={{ name: p.name }}
            className="after:absolute after:inset-0 focus-visible:outline-transparent focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring"
          >
            {p.displayName}
          </Link>
        }
      />
      <div className="grid min-w-0 gap-0.5">
        <p className="line-clamp-2 min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
          {p.description}
        </p>
        {/* The harness (spec §17.4), then a run on a runner that isn't sandboxed and widens access, a standing fact of the profile (§17.1a). */}
        {p.harness || fullAccess(p) ? (
          <p className="min-w-0 text-[0.8125rem] text-muted-foreground">
            {p.harness ? HARNESSES[p.harness].label : null}
            {p.harness && fullAccess(p) ? " · " : null}
            {fullAccess(p) ? <FullAccessBadge /> : null}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 @min-[48rem]:contents">
        <span className="@min-[48rem]:justify-self-start">
          <IssueCount errors={p.errors} warnings={p.warnings} />
        </span>
        <span className="@min-[48rem]:justify-self-end">
          {p.spawnableBy > 0 && <SpawnableByPeek name={p.name} count={p.spawnableBy} />}
        </span>
      </div>
      {p.errors === 0 && <ProfileMenu profile={p} />}
    </div>
  );
}

/** The row's ⋯ (above the row's link): one agent from this profile, Export and Delete, as on the profile's page. A
 *  profile with errors has none (it can't be picked). A profile an agent may spawn is refused by the server, and the
 *  dialog then names the agents. */
function ProfileMenu({ profile: p }: { profile: Summary }) {
  const intent = sheetIntent("new-agent", { kind: "new-agent", profile: p.name });
  const trigger = useRef<HTMLButtonElement>(null);
  // The sheet opens once the menu has gone and focus is back on ⋯, so the sheet returns it there when it closes.
  const handoff = useRef<"agent" | "delete" | null>(null);
  const exporting = useExport("profile", p.name, exportProfile);
  const del = useDeleteProfile();
  const [deleteOpen, setDeleteOpen] = useState(false);
  return (
    <div className="absolute top-1 right-1 z-10">
      <AdaptiveMenu title={p.displayName}>
        <AdaptiveMenuTrigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            aria-label={`Actions for ${p.displayName}`}
            {...intent}
          >
            <MoreHorizontal aria-hidden="true" />
          </Button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent
          align="end"
          onCloseAutoFocus={(e) => {
            const next = handoff.current;
            if (!next) return;
            handoff.current = null;
            e.preventDefault();
            trigger.current?.focus();
            if (next === "delete") setDeleteOpen(true);
            else openSheet({ kind: "new-agent", profile: p.name });
          }}
        >
          <AdaptiveMenuItem
            opensOverlay
            {...intent}
            onSelect={() => {
              handoff.current = "agent";
            }}
          >
            Create agent from this profile
          </AdaptiveMenuItem>
          <AdaptiveMenuItem onSelect={() => void exporting.run()}>Export</AdaptiveMenuItem>
          <AdaptiveMenuItem
            variant="destructive"
            opensOverlay
            onSelect={() => {
              handoff.current = "delete";
            }}
          >
            Delete…
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
      <DeleteProfileDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        name={p.name}
        blockers={[]}
        onDelete={async () => {
          await del.mutateAsync(p.name);
          notify({ text: `Deleted ${p.name}.` });
        }}
      />
    </div>
  );
}

export function ProfileList({ profiles }: { profiles: Summary[] }) {
  if (profiles.length === 0) return <EmptyProfiles />;
  return (
    <ul className="@container divide-y divide-border border-b border-border">
      {profiles.map((p) => (
        <li key={p.name} className={isReservedProfileName(p.name) ? undefined : "bwn-row relative"}>
          {isReservedProfileName(p.name) ? (
            <ReservedRow name={p.name} />
          ) : (
            <ProfileRow profile={p} />
          )}
        </li>
      ))}
    </ul>
  );
}
