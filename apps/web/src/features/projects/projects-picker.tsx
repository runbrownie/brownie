import type { Project } from "@brownie/shared";
import { Plus } from "lucide-react";
import { type ReactElement, useCallback, useMemo } from "react";
import { Button } from "@/components/ui/button";
import type { ComboOption } from "@/components/ui/combobox";
import { PopoverClose } from "@/components/ui/popover";
import { visibleControls } from "@/components/untrusted-text";
import type { AddSlot } from "@/features/config/config-list";
import { PickAddMany } from "@/features/config/pick-add";

/** Picks live projects for an agent, one after another: its popover stays open. */
export function ProjectsPicker({
  projects,
  picked,
  onPick,
  onNewProject,
  addId,
  trigger,
}: {
  projects: readonly Project[];
  picked: readonly string[];
  onPick(id: string): void;
  /** With it, the picker ends in New project…. */
  onNewProject?: (() => void) | undefined;
  /** The trigger's id. */
  addId: string;
  trigger: ReactElement;
}) {
  const options = useMemo(
    () =>
      projects.map(
        (p): ComboOption => ({
          value: p.id,
          label: visibleControls(p.name),
          keywords: [`shared/${p.folder}`],
        }),
      ),
    [projects],
  );
  const folders = useMemo(() => new Map(projects.map((p) => [p.id, p.folder])), [projects]);
  const renderOption = useCallback(
    (o: ComboOption) => (
      <span className="grid min-w-0 gap-0.5 whitespace-normal [overflow-wrap:anywhere]">
        <span dir="auto" className="whitespace-normal [overflow-wrap:anywhere]">
          {o.label}
        </span>
        <span className="font-mono text-xs text-muted-foreground">
          {`shared/${visibleControls(folders.get(o.value) ?? "")}`}
        </span>
      </span>
    ),
    [folders],
  );
  const slot: AddSlot = {
    id: "",
    invalid: false,
    add: onPick,
    reveal: () => {},
    remove: () => {},
  };
  const allPicked = projects.every((p) => picked.includes(p.id));
  return (
    <PickAddMany
      slot={slot}
      label="Add projects"
      options={options}
      emptyText={allPicked ? "No projects to add." : "No project matches."}
      noMatchesText="No project matches."
      renderOption={renderOption}
      picked={picked}
      trigger={trigger}
      footer={
        onNewProject && (
          <div className="border-t border-border p-1">
            <PopoverClose asChild>
              <Button
                type="button"
                variant="ghost"
                inForm
                className="w-full justify-start"
                // Or the list above takes the Enter, and picks its highlighted option.
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.stopPropagation();
                }}
                onClick={() => {
                  // The row leaves with the popover: whatever opens next returns the focus to Add.
                  document.getElementById(addId)?.focus();
                  onNewProject();
                }}
              >
                <Plus aria-hidden="true" data-icon="inline-start" />
                New project…
              </Button>
            </PopoverClose>
          </div>
        )
      }
    />
  );
}
