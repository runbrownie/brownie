import type { AgentSummary } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { agentsListQueryOptions } from "@/features/session/api";
import { useLatchedMobile } from "@/hooks/use-latched-mobile";
import { inUseCarriers, type KitCarriers } from "./api";

/** Carriers listed before "Show all" (spec §13.0, refused deletes). */
const CAP = 8;

export const DELETE_KIT_COPY = {
  title: (name: string) => `Delete kit ${name}?`,
  confirm: (name: string) => `Delete kit ${name}`,
  pending: "Deleting…",
  refusedTitle: (name: string) => `Delete kit ${name}`,
  showAll: "Show all",
  close: "Close",
  archived: "(archived)",
} as const;

/** "a, b and c": the files a delete takes with it. */
const listOf = (items: readonly string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * Delete for a kit (spec §13.6). Two variants, never a disabled button:
 * - refused, while an agent (archived included) or a profile carries it: the carriers as links (8, then Show all),
 *   archived ones marked, with Close only. Shown at once when the page knows the carriers, or when the delete comes
 *   back 409 `kit_in_use`.
 * - otherwise a destructive confirm, `Delete kit <name>`, naming the folder's files.
 * `default` never gets here: its page has no Delete.
 */
export function KitDeleteDialog({
  open,
  onOpenChange,
  name,
  files,
  carriers,
  onDelete,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  /** The kit's files on disk (and `skills/` when it bundles any), named in the confirm. */
  files: readonly string[];
  /** The carriers the page knew when Delete was pressed. */
  carriers: KitCarriers;
  /** Deletes it; a 409 `kit_in_use` turns the dialog into the refusal. */
  onDelete(): Promise<void>;
}) {
  // The 409's carriers: newer than `carriers`, for this opening only.
  const [refused, setRefused] = useState<KitCarriers | null>(null);
  const change = (next: boolean) => {
    if (!next) setRefused(null);
    onOpenChange(next);
  };
  const known = carriers.agents.length + carriers.profiles.length > 0 ? carriers : null;
  const shown = refused ?? known;
  if (shown)
    return <RefusalDialog open={open} onOpenChange={change} name={name} carriers={shown} />;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={change}
      title={DELETE_KIT_COPY.title(name)}
      body={
        <>
          This deletes the folder{" "}
          <span className="font-mono [overflow-wrap:anywhere]">{`/kits/${name}`}</span>
          {files.length > 0 ? (
            <>
              {" "}
              with <span className="font-mono">{listOf(files)}</span>
            </>
          ) : null}
          , and everything else in it.
        </>
      }
      confirmLabel={DELETE_KIT_COPY.confirm(name)}
      pendingLabel={DELETE_KIT_COPY.pending}
      onConfirm={async () => {
        try {
          await onDelete();
        } catch (e) {
          const c = inUseCarriers(e);
          // The refusal replaces the confirm (this one unmounts, its error line with it).
          if (c) setRefused(c);
          throw e;
        }
      }}
    />
  );
}

type Carrier =
  | { kind: "agent"; handle: string; archived: boolean }
  | { kind: "profile"; name: string }
  /** A Chief of Staff the viewer can't see: its owner label, plain text (vis §8). */
  | { kind: "label"; label: string };

const carrierKey = (c: Carrier) =>
  c.kind === "agent" ? `a:${c.handle}` : c.kind === "profile" ? `p:${c.name}` : `l:${c.label}`;

/** Agents' refs by handle, from the live and ended lists (an archived agent is in the ended one). Only while open. */
function useRefsByHandle(open: boolean) {
  const live = useQuery({ ...agentsListQueryOptions("exclude"), enabled: open });
  const ended = useQuery({ ...agentsListQueryOptions("only"), enabled: open });
  return useMemo(() => {
    const m = new Map<string, string>();
    const add = (l: AgentSummary[] | undefined) => {
      for (const a of l ?? []) if (!m.has(a.handle)) m.set(a.handle, a.ref);
    };
    add(live.data);
    add(ended.data);
    return m;
  }, [live.data, ended.data]);
}

const LINK = "text-foreground underline underline-offset-4";

/** The refusal: `Can't delete <name>: @a, @b (archived), designer.`, with Close only. */
function RefusalDialog({
  open,
  onOpenChange,
  name,
  carriers,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  carriers: KitCarriers;
}) {
  const mobile = useLatchedMobile(open);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [all, setAll] = useState(false);
  const refs = useRefsByHandle(open);
  const everyone: Carrier[] = [
    ...carriers.agents.map((a) => ({ kind: "agent" as const, ...a })),
    ...carriers.profiles.map((p) => ({ kind: "profile" as const, name: p })),
    ...(carriers.chiefsOfStaff ?? []).map((label) => ({ kind: "label" as const, label })),
  ];
  const listed = all ? everyone : everyone.slice(0, CAP);
  const hidden = everyone.length - listed.length;
  const close = () => onOpenChange(false);
  const sentence = (
    <>
      Can't delete {name}:{" "}
      {listed.map((c, i) => {
        const ref = c.kind === "agent" ? refs.get(c.handle) : undefined;
        return (
          <Fragment key={carrierKey(c)}>
            {i > 0 ? ", " : null}
            {c.kind === "label" ? (
              c.label
            ) : c.kind === "profile" ? (
              <Link to="/profiles/$name" params={{ name: c.name }} onClick={close} className={LINK}>
                {c.name}
              </Link>
            ) : ref ? (
              <Link
                to="/agents/$ref/config"
                params={{ ref }}
                onClick={close}
                className={`font-mono ${LINK}`}
              >
                @{c.handle}
              </Link>
            ) : (
              // Not in the lists (yet): the handle, unlinked.
              <span className="font-mono">@{c.handle}</span>
            )}
            {c.kind === "agent" && c.archived ? ` ${DELETE_KIT_COPY.archived}` : null}
          </Fragment>
        );
      })}
      {hidden > 0 ? ` and ${hidden} more` : null}.
    </>
  );
  const showAll =
    hidden > 0 ? (
      <div>
        <Button type="button" variant="ghost" size="xs" onClick={() => setAll(true)}>
          {DELETE_KIT_COPY.showAll}
        </Button>
      </div>
    ) : null;

  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent
          role="alertdialog"
          aria-modal="true"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            closeRef.current?.focus();
          }}
        >
          <DrawerHeader>
            <DrawerTitle className="line-clamp-none">
              {DELETE_KIT_COPY.refusedTitle(name)}
            </DrawerTitle>
          </DrawerHeader>
          <DrawerBody className="flex flex-col gap-3">
            <DrawerDescription className="[overflow-wrap:anywhere]">{sentence}</DrawerDescription>
            {showAll}
          </DrawerBody>
          <DrawerFooter className="pt-2">
            <Button ref={closeRef} variant="outline" onClick={close}>
              {DELETE_KIT_COPY.close}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="sm:max-w-md max-h-[calc(100svh-2rem)] grid-rows-[auto_minmax(0,1fr)_auto]">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {DELETE_KIT_COPY.refusedTitle(name)}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {sentence}
          </AlertDialogDescription>
          {showAll}
        </div>
        <AlertDialogFooter className="pt-2">
          <AlertDialogCancel autoFocus>{DELETE_KIT_COPY.close}</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
