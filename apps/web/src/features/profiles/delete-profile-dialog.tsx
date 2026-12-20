import { ApiError } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { Fragment, useRef, useState } from "react";
import { z } from "zod";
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
import { chiefsOfStaffOf } from "@/features/principals/hidden-carriers";
import { useLatchedMobile } from "@/hooks/use-latched-mobile";

const blockerSchema = z.object({ ref: z.string(), handle: z.string(), archived: z.boolean() });
/** An agent whose `may_spawn` names the profile (archived ones too). */
export type Blocker = z.infer<typeof blockerSchema>;
const blockersSchema = z.array(blockerSchema);

/** Blockers listed before "Show all" (spec §13.0, refused deletes). */
const CAP = 8;

export const DELETE_PROFILE_COPY = {
  title: (name: string) => `Delete profile ${name}?`,
  confirm: (name: string) => `Delete profile ${name}`,
  pending: "Deleting…",
  refusedTitle: (name: string) => `Delete profile ${name}`,
  unaffected: "Agents already created from it are unaffected.",
  showAll: "Show all",
  close: "Close",
  archived: "(archived)",
} as const;

type Refusal = {
  agents: readonly Blocker[];
  /** Agents the viewer can't see (another human's Chief of Staff), by their owners' labels (vis §8). */
  chiefsOfStaff: readonly string[];
};

/** The agents of a 409 `profile_in_use` (the server lists them at `error.agents`, hidden ones at
 *  `error.chiefsOfStaff`); null for any other failure. */
export function inUseAgents(e: unknown): Refusal | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.code !== "profile_in_use") return null;
  const r = blockersSchema.safeParse(e.body.agents);
  return r.success ? { agents: r.data, chiefsOfStaff: chiefsOfStaffOf(e.body) } : null;
}

/** "a, b and c": the names a delete takes with it. */
const listOf = (items: readonly string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * Delete for a profile (spec §13.5). Two variants, never a disabled button:
 * - refused, while an agent's `may_spawn` names it: the agents as links (8, then Show all), archived ones marked,
 *   with Close only. Shown at once when the page already knows the agents, or when the delete comes back 409.
 * - otherwise a destructive confirm, `Delete profile <name>`, naming the folder's files and saying agents already
 *   created from it are unaffected.
 */
export function DeleteProfileDialog({
  open,
  onOpenChange,
  name,
  files,
  blockers,
  onDelete,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  /** The profile's files on disk, named in the confirm. */
  files: readonly string[];
  /** The agents known to may-spawn it when Delete was pressed. */
  blockers: readonly Blocker[];
  /** Deletes it; a 409 `profile_in_use` turns the dialog into the refusal. */
  onDelete(): Promise<void>;
}) {
  // The 409's agents: newer than `blockers`, for this opening only.
  const [refused, setRefused] = useState<Refusal | null>(null);
  const change = (next: boolean) => {
    if (!next) setRefused(null);
    onOpenChange(next);
  };
  const shown = refused ?? (blockers.length > 0 ? { agents: blockers, chiefsOfStaff: [] } : null);
  if (shown) return <RefusalDialog open={open} onOpenChange={change} name={name} refusal={shown} />;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={change}
      title={DELETE_PROFILE_COPY.title(name)}
      body={
        <>
          This deletes the folder{" "}
          <span className="font-mono [overflow-wrap:anywhere]">{`/profiles/${name}`}</span>
          {files.length > 0 ? (
            <>
              {" "}
              with <span className="font-mono">{listOf(files)}</span>
            </>
          ) : null}
          , and everything else in it. {DELETE_PROFILE_COPY.unaffected}
        </>
      }
      confirmLabel={DELETE_PROFILE_COPY.confirm(name)}
      pendingLabel={DELETE_PROFILE_COPY.pending}
      onConfirm={async () => {
        try {
          await onDelete();
        } catch (e) {
          const r = inUseAgents(e);
          // The refusal replaces the confirm (this one unmounts, its error line with it).
          if (r) setRefused(r);
          throw e;
        }
      }}
    />
  );
}

/** The refusal: `Can't delete <name>: @a, @b may spawn it. Remove it from their Spawning first.`, with Close only. */
function RefusalDialog({
  open,
  onOpenChange,
  name,
  refusal,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  refusal: Refusal;
}) {
  const mobile = useLatchedMobile(open);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [all, setAll] = useState(false);
  // A Chief of Staff the viewer can't see is its owner label, plain text, after the agents they can open.
  const everyone: (Blocker | { label: string })[] = [
    ...refusal.agents,
    ...refusal.chiefsOfStaff.map((label) => ({ label })),
  ];
  const listed = all ? everyone : everyone.slice(0, CAP);
  const hidden = everyone.length - listed.length;
  const close = () => onOpenChange(false);
  const sentence = (
    <>
      Can't delete {name}:{" "}
      {listed.map((a, i) =>
        "label" in a ? (
          <Fragment key={`l:${a.label}`}>
            {i > 0 ? ", " : null}
            {a.label}
          </Fragment>
        ) : (
          <Fragment key={a.ref}>
            {i > 0 ? ", " : null}
            <Link
              to="/agents/$ref/config"
              params={{ ref: a.ref }}
              onClick={close}
              className="font-mono text-foreground underline underline-offset-4"
            >
              @{a.handle}
            </Link>
            {a.archived ? ` ${DELETE_PROFILE_COPY.archived}` : null}
          </Fragment>
        ),
      )}
      {hidden > 0 ? ` and ${hidden} more` : null} may spawn it. Remove it from their Spawning first.
    </>
  );
  const showAll =
    hidden > 0 ? (
      <div>
        <Button type="button" variant="ghost" size="xs" onClick={() => setAll(true)}>
          {DELETE_PROFILE_COPY.showAll}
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
              {DELETE_PROFILE_COPY.refusedTitle(name)}
            </DrawerTitle>
          </DrawerHeader>
          <DrawerBody className="flex flex-col gap-3">
            <DrawerDescription className="[overflow-wrap:anywhere]">{sentence}</DrawerDescription>
            {showAll}
          </DrawerBody>
          <DrawerFooter className="pt-2">
            <Button ref={closeRef} variant="outline" onClick={close}>
              {DELETE_PROFILE_COPY.close}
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
            {DELETE_PROFILE_COPY.refusedTitle(name)}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {sentence}
          </AlertDialogDescription>
          {showAll}
        </div>
        <AlertDialogFooter className="pt-2">
          <AlertDialogCancel autoFocus>{DELETE_PROFILE_COPY.close}</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
