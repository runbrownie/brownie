import type { Project } from "@brownie/shared";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { closeInstantly, Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ProjectAbout } from "@/features/projects/project-about";
import { ProjectAgents } from "@/features/projects/project-agents";
import type { ProjectEdit } from "@/features/projects/use-project-edit";
import {
  PROJECT_DETAILS_ID,
  type ProjectPanel,
  projectDetailsPanel,
} from "@/features/projects/use-project-panel";
import { useShortcut } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";

const TITLE = "Project details";
const TITLE_CLASS =
  "min-w-0 flex-1 font-sans text-sm leading-5 font-medium tracking-normal [overflow-wrap:anywhere]";

const ownsPanel = (modal: Element) => modal.id === PROJECT_DETAILS_ID;

/**
 * Whether what the person does now is meant for the panel. With the focus nowhere, the last focus or pointer press on
 * the page says.
 */
function useInPanel() {
  const last = useRef(false);
  useEffect(() => {
    const note = (e: Event) => {
      last.current = projectDetailsPanel()?.contains(e.target as Node) ?? false;
    };
    const events = ["focusin", "pointerdown"];
    for (const type of events) document.addEventListener(type, note, true);
    return () => {
      for (const type of events) document.removeEventListener(type, note, true);
    };
  }, []);
  return () => {
    const at = document.activeElement;
    if (at === null || at === document.body) return last.current;
    return projectDetailsPanel()?.contains(at) ?? false;
  };
}

/** The focus is on something outside the panel. */
const focusIsElsewhere = () => {
  const at = document.activeElement;
  return at !== null && at !== document.body && !projectDetailsPanel()?.contains(at);
};

/** The Project details panel, wherever `panel` puts it. `]` toggles it. */
export function ProjectDetails({
  project,
  panel,
  edit,
}: {
  project: Project;
  panel: ProjectPanel;
  edit: ProjectEdit;
}) {
  const inPanel = useInPanel();
  const column = panel.mode === "column";
  useShortcut(
    "]",
    () => {
      // A key that closes an overlay closes it at once, however it opened.
      if (panel.open && !column) closeInstantly(projectDetailsPanel(), panel.close);
      else panel.toggle(null);
    },
    // The drawer is modal, and `]` still closes it.
    { allowInModal: ownsPanel },
  );
  /** The first Esc is the form's: whether it was. One pressed elsewhere on the page never drops what was typed. */
  const escapeForm = () => {
    if (!edit.editing || !inPanel()) return false;
    if (!edit.saving) edit.end();
    return true;
  };
  const sections = (
    <>
      <ProjectAbout project={project} edit={edit} drawer={panel.mode === "drawer"} />
      <ProjectAgents project={project} shown={panel.open} />
    </>
  );
  return (
    <>
      {panel.open && column && (
        <aside
          id={PROJECT_DETAILS_ID}
          aria-label={TITLE}
          // A click on its text keeps the focus in it, so Esc still reaches the form.
          tabIndex={-1}
          className="-mr-6 ml-6 flex min-h-0 w-80 shrink-0 flex-col border-l bg-card outline-none" // ui-contract:allow it only holds a click's focus; the ring belongs on controls
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
            if (escapeForm()) e.preventDefault();
          }}
        >
          <PanelBody
            title={
              <h2 tabIndex={-1} className={TITLE_CLASS}>
                {TITLE}
              </h2>
            }
          >
            {sections}
          </PanelBody>
        </aside>
      )}
      <Sheet
        open={panel.open && !column}
        onOpenChange={(open) => !open && panel.close()}
        modal={false}
      >
        <SheetContent
          id={PROJECT_DETAILS_ID}
          width="panel"
          inset="below-header"
          aria-describedby={undefined}
          className={panel.mode === "drawer" ? "h-[90svh] bg-card" : "bg-card"}
          // The panel focuses its heading itself, when it was asked to open. A column that only lost its room leaves the
          // focus where it is.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            const lost = document.activeElement === document.body;
            if (lost || panel.mode === "drawer") panel.focusHeading();
          }}
          onEscapeKeyDown={(e) => {
            // One that only cancels a composition is the input method's.
            if (e.isComposing) return e.preventDefault();
            if (escapeForm()) e.preventDefault();
          }}
          returnFocus={panel.returnFocus}
          // Closed while the focus is elsewhere on the page, the focus stays there.
          onCloseAutoFocus={(e) => {
            if (focusIsElsewhere()) e.preventDefault();
          }}
        >
          <PanelBody
            title={
              <SheetTitle tabIndex={-1} className={TITLE_CLASS}>
                {TITLE}
              </SheetTitle>
            }
            onClose={panel.close}
            formInDrawer={edit.editing && panel.mode === "drawer"}
          >
            {sections}
          </PanelBody>
        </SheetContent>
      </Sheet>
    </>
  );
}

function PanelBody({
  title,
  onClose,
  formInDrawer = false,
  children,
}: {
  title: ReactNode;
  onClose?: () => void;
  formInDrawer?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b px-4">
        {title}
        {onClose && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            aria-label="Close project details"
            // Closing doesn't count as leaving a field (DESIGN.md Validation).
            data-skip-validate
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
      <div
        data-panel-scroll
        // In the drawer, a focused field scrolls clear of the form's buttons, where they stay at its bottom.
        className={cn(
          "relative min-h-0 flex-1 overflow-y-auto",
          formInDrawer && "[@media(min-height:30rem)]:scroll-pb-40",
        )}
      >
        {children}
      </div>
    </div>
  );
}
