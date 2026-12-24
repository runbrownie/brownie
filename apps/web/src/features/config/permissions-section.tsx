import type { HarnessId } from "@brownie/shared";
import { type ComponentType, useId } from "react";
import { Button } from "@/components/ui/button";
import { CodexPermissionsForm, CodexPermissionsNote } from "./codex-permissions-form";
import { CONFIG_COPY } from "./messages";
import { PermissionModeField } from "./permission-mode-field";
import { useConfigScope } from "./scope";
import { Section } from "./section";

/**
 * Claude Code's permissions: the permission mode lives in agent.yaml (`permission_mode`, default auto; not a run
 * setting, §7.1); rules, hooks and the rest are settings.json, edited in its file tab. Bypass needs a sandboxed
 * runner: on one that isn't, it is `aria-disabled` and described.
 */
function ClaudePermissionsForm() {
  const noteId = useId();
  const { onShowRaw } = useConfigScope().meta;
  return (
    <>
      <PermissionModeField />
      <div className="grid gap-1">
        <p id={noteId} className="text-[0.8125rem] text-muted-foreground">
          {CONFIG_COPY.settingsFileNote}
        </p>
        {onShowRaw ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="justify-self-start"
            aria-describedby={noteId}
            onClick={() => onShowRaw({ file: "settings.json" })}
          >
            {CONFIG_COPY.showInRaw}
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** Antigravity's permissions until its form lands: the file note and the raw tab. */
function AntigravityRawPermissions() {
  const noteId = useId();
  const { onShowRaw } = useConfigScope().meta;
  return (
    <div className="grid gap-1">
      <p id={noteId} className="text-[0.8125rem] text-muted-foreground">
        {CONFIG_COPY.settingsFileNote}
      </p>
      {onShowRaw ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="justify-self-start"
          aria-describedby={noteId}
          onClick={() => onShowRaw({ file: "antigravity.json" })}
        >
          {CONFIG_COPY.showInRaw}
        </Button>
      ) : null}
    </div>
  );
}

/** Each harness's own permissions form (spec §17.2): a harness is a key here, never a branch in the section. */
const PERMISSIONS_FORMS: Record<HarnessId, ComponentType> = {
  antigravity: AntigravityRawPermissions,
  claude: ClaudePermissionsForm,
  codex: CodexPermissionsForm,
};

/** What a harness says about its permissions, first under the heading. */
const PERMISSIONS_NOTES: Partial<Record<HarnessId, ComponentType>> = {
  codex: CodexPermissionsNote,
};

/**
 * Spec §7.3, §13.3, §13.3a "Permissions and harness settings": the agent's own, never inherited. An agent's form is the
 * harness's own form; a harness that can't be known
 * (an unreadable agent.yaml) has none, and is never guessed.
 */
export function PermissionsSection({ harness }: { harness: HarnessId | null }) {
  const HarnessForm = harness ? PERMISSIONS_FORMS[harness] : null;
  const HarnessNote = harness ? PERMISSIONS_NOTES[harness] : null;

  return (
    <Section id="permissions" title={CONFIG_COPY.permissionsTitle}>
      {HarnessNote ? <HarnessNote /> : null}
      {HarnessForm ? <HarnessForm /> : null}
    </Section>
  );
}
