import { useId } from "react";
import { FieldShell } from "@/components/field-shell";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { StaticValue } from "@/features/agents/identity";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { FIELD_PATHS } from "./fields";
import { PERMISSION_COPY } from "./messages";
import { useRunnerNamed } from "./sandbox-risk-state";
import { useConfigScope, useFieldNote } from "./scope";
import { WrongType } from "./section";
import { readAt, readString } from "./tolerant";

const MODE_LABEL: Record<string, string> = { auto: "Auto", bypass: "Bypass" };

/**
 * agent.yaml's `permission_mode` (Auto or Bypass). Bypass needs a sandboxed runner, so on a runner that isn't one it
 * is `aria-disabled` and described. `help` is the note shown on a sandboxed runner (on one that isn't, it reads
 * PERMISSION_COPY.bypassNeedsSandbox, or `localHelp` when a caller has its own note for that case).
 */
export function PermissionModeField({
  help,
  localHelp = PERMISSION_COPY.bypassNeedsSandbox,
}: {
  help?: string;
  localHelp?: string;
}) {
  const s = useConfigScope();
  const note = useFieldNote("permissionMode");
  const name = useId();
  const { doc } = s.state;
  const { readOnly } = s.meta;
  const { update } = s.actions;
  const modeRead = readString(readAt(doc, FIELD_PATHS.permissionMode));
  const runnerNamed = useRunnerNamed();
  const runnerRead = readString(readAt(doc, FIELD_PATHS.runner));
  const local = unsandboxed(
    runnerNamed(runnerRead.ok ? runnerRead.value : undefined, s.state.effective?.values.runner),
  );
  const mode = (modeRead.ok && modeRead.value) || "auto";
  if (!modeRead.ok) return <WrongType field="permissionMode" label="Permission mode" />;
  if (s.meta.asText)
    return (
      <StaticValue
        label="Permission mode"
        name="permissionMode"
        error={note.error}
        warning={note.warning}
      >
        {MODE_LABEL[mode] ?? mode}
      </StaticValue>
    );
  return (
    <FieldShell
      name="permissionMode"
      label="Permission mode"
      plainLabel
      help={local ? localHelp : help}
      error={note.error}
      warning={note.warning}
    >
      {({ describedBy }) => (
        <SegmentedControl
          legend="Permission mode"
          name={name}
          value={mode}
          describedBy={describedBy}
          options={[
            { value: "auto", label: "Auto" },
            {
              value: "bypass",
              label: "Bypass",
              ...(local ? { unavailable: true, describedBy } : {}),
            },
          ]}
          onChange={(v) => {
            if (readOnly) return;
            update(FIELD_PATHS.permissionMode, () => v);
          }}
        />
      )}
    </FieldShell>
  );
}
