import {
  Archive,
  ArchiveRestore,
  Copy,
  FileClock,
  FolderPlus,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Trash2,
  Upload,
} from "lucide-react";
import { useRef } from "react";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useChanges } from "@/features/files/changes";
import { type Refresh, refreshFace } from "@/features/files/refresh-button";
import { OPENS_DETAILS, PROJECT_DETAILS_ID } from "@/features/projects/use-project-panel";

/** The header's toggle for the Project details panel. */
export function ProjectDetailsToggle({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle(from: HTMLElement): void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          {...OPENS_DETAILS}
          variant="ghost"
          size="icon"
          aria-label="Project details"
          aria-expanded={open}
          aria-controls={PROJECT_DETAILS_ID}
          onClick={(e) => onToggle(e.currentTarget)}
        >
          <PanelRight aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Project details</TooltipContent>
    </Tooltip>
  );
}

/** The ⋯ item that archives a live project, or restores an archived one. */
export type ArchiveItem = {
  archived: boolean;
  /** The server is being asked. */
  held: boolean;
  run(): void;
};

/** The ⋯ item that opens the delete dialog of an archived project. */
export type DeleteItem = Omit<ArchiveItem, "archived">;

/** The header's ⋯ on a project's page and on Everyone's. Nothing while there is nothing to offer. */
export function ProjectMenu({
  name,
  folder,
  narrow,
  refresh,
  onToggleDetails,
  onEditDetails,
  onDeletedFiles,
  archive,
  remove,
}: {
  /** As shown. */
  name: string;
  /** The folder's path, as people and agents know it. */
  folder: string | undefined;
  /** The header has no room for Upload and New folder: they are here. */
  narrow: boolean;
  /** Given while the header has no room for Refresh: it is here. */
  refresh: Refresh | undefined;
  /** Given while the header has no room for the Project details toggle: it is here. */
  onToggleDetails: ((from: HTMLElement | null) => void) | undefined;
  onEditDetails?: ((from: HTMLElement | null) => void) | undefined;
  onDeletedFiles?: (() => void) | undefined;
  /** Everyone has none, nor has a project whose delete has been sent. */
  archive?: ArchiveItem | undefined;
  remove?: DeleteItem | undefined;
}) {
  const changes = useChanges();
  const { state, instant, copy } = useCopy();
  // What takes the focus itself runs once the menu has closed, in place of the focus going back to ⋯.
  const trigger = useRef<HTMLButtonElement>(null);
  const face = refresh && refreshFace(refresh.refreshing);
  const handoff = useRef<(() => void) | null>(null);
  const adds = narrow && changes?.state.canAdd === true;
  if (
    !adds &&
    !refresh &&
    !onToggleDetails &&
    !onEditDetails &&
    !onDeletedFiles &&
    !archive &&
    !remove &&
    !folder
  )
    return null;
  return (
    <>
      {state === "failed" && <CopyFailed />}
      <AdaptiveMenu title={name}>
        <AdaptiveMenuTrigger asChild>
          <Button
            ref={trigger}
            data-project-menu
            {...(onToggleDetails && OPENS_DETAILS)}
            variant="ghost"
            size="icon"
            aria-label={state === "copied" ? "Copied" : `Actions for ${name}`}
          >
            <CopyIcon
              state={state}
              instant={instant}
              idle={<MoreHorizontal aria-hidden="true" className="size-4" />}
            />
          </Button>
        </AdaptiveMenuTrigger>
        <AdaptiveMenuContent
          align="end"
          onCloseAutoFocus={(e) => {
            const next = handoff.current;
            if (!next) return;
            e.preventDefault();
            handoff.current = null;
            next();
          }}
        >
          {refresh && face && (
            <AdaptiveMenuItem disabled={refresh.refreshing} onSelect={refresh.refresh}>
              {face.icon}
              {face.label}
            </AdaptiveMenuItem>
          )}
          {adds && (
            <>
              <AdaptiveMenuItem onSelect={changes.actions.pick}>
                <Upload aria-hidden="true" />
                Upload
              </AdaptiveMenuItem>
              <AdaptiveMenuItem
                disabled={changes.state.naming !== null}
                onSelect={() => {
                  handoff.current = changes.actions.startNaming;
                }}
              >
                <FolderPlus aria-hidden="true" />
                New folder
              </AdaptiveMenuItem>
            </>
          )}
          {onToggleDetails && (
            <AdaptiveMenuItem
              opensOverlay
              onSelect={() => {
                handoff.current = () => onToggleDetails(trigger.current);
              }}
            >
              <PanelRight aria-hidden="true" />
              Project details
            </AdaptiveMenuItem>
          )}
          {onEditDetails && (
            <AdaptiveMenuItem
              opensOverlay
              onSelect={() => {
                handoff.current = () => onEditDetails(trigger.current);
              }}
            >
              <Pencil aria-hidden="true" />
              Edit details…
            </AdaptiveMenuItem>
          )}
          {folder && (
            <AdaptiveMenuItem onSelect={() => void copy(folder, false)}>
              <Copy aria-hidden="true" />
              Copy folder path
            </AdaptiveMenuItem>
          )}
          {onDeletedFiles && (
            <AdaptiveMenuItem
              onSelect={() => {
                handoff.current = () => {
                  trigger.current?.focus();
                  onDeletedFiles();
                };
              }}
            >
              <FileClock aria-hidden="true" />
              Deleted files…
            </AdaptiveMenuItem>
          )}
          {archive && (
            <AdaptiveMenuItem
              disabled={archive.held}
              onSelect={() => {
                handoff.current = () => {
                  trigger.current?.focus();
                  archive.run();
                };
              }}
            >
              {archive.archived ? (
                <ArchiveRestore aria-hidden="true" />
              ) : (
                <Archive aria-hidden="true" />
              )}
              {archive.archived ? "Restore" : "Archive project"}
            </AdaptiveMenuItem>
          )}
          {remove && (
            <AdaptiveMenuItem
              variant="destructive"
              opensOverlay
              disabled={remove.held}
              onSelect={() => {
                handoff.current = () => {
                  trigger.current?.focus();
                  remove.run();
                };
              }}
            >
              <Trash2 aria-hidden="true" />
              Delete project…
            </AdaptiveMenuItem>
          )}
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </>
  );
}
