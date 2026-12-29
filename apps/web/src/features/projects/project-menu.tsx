import { Copy, FolderPlus, MoreHorizontal, PanelRight, Pencil, Upload } from "lucide-react";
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

/** The header's ⋯ on a project's page and on Everyone's. */
export function ProjectMenu({
  name,
  folder,
  narrow,
  refresh,
  onToggleDetails,
  onEditDetails,
}: {
  /** As shown. */
  name: string;
  /** The folder's path, as people and agents know it. */
  folder: string;
  /** The header has no room for Upload and New folder: they are here. */
  narrow: boolean;
  /** Given while the header has no room for Refresh: it is here. */
  refresh: Refresh | undefined;
  /** Given while the header has no room for the Project details toggle: it is here. */
  onToggleDetails: ((from: HTMLElement | null) => void) | undefined;
  onEditDetails?: ((from: HTMLElement | null) => void) | undefined;
}) {
  const changes = useChanges();
  const { state, instant, copy } = useCopy();
  // What takes the focus itself runs once the menu has closed, in place of the focus going back to ⋯.
  const trigger = useRef<HTMLButtonElement>(null);
  const face = refresh && refreshFace(refresh.refreshing);
  const handoff = useRef<(() => void) | null>(null);
  return (
    <>
      {state === "failed" && <CopyFailed />}
      <AdaptiveMenu title={name}>
        <AdaptiveMenuTrigger asChild>
          <Button
            ref={trigger}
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
          {narrow && changes?.state.canAdd && (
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
          <AdaptiveMenuItem onSelect={() => void copy(folder, false)}>
            <Copy aria-hidden="true" />
            Copy folder path
          </AdaptiveMenuItem>
        </AdaptiveMenuContent>
      </AdaptiveMenu>
    </>
  );
}
