import type { RunnerListItem } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { FieldShell } from "@/components/field-shell";
import { InlineOutcome } from "@/components/inline-outcome";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { patchTeamSettings, teamSettingsQueryOptions } from "@/features/settings/api";
import { FORM_MSG } from "@/lib/form-messages";
import { runnersQueryOptions } from "./api";
import { RUNNER_COPY } from "./messages";
import { runnerItemLabel, runnerOptions } from "./runner-field";

/**
 * Settings → Runners' default runner (design B2, A1): a Select that saves on change, with an inline Saved. Only
 * new agents take it, so its note says existing agents stay.
 */
export function DefaultRunnerField({
  runners,
  value,
}: {
  runners: readonly RunnerListItem[];
  value: string;
}) {
  const qc = useQueryClient();
  const [outcome, setOutcome] = useState<{
    tone: "success" | "error";
    text: string;
    key: number;
  }>();

  // Held while a save is on its way: a second pick could be answered first and leave the older choice saved.
  const [saving, setSaving] = useState(false);

  async function change(name: string) {
    if (name === value || saving) return;
    setSaving(true);
    try {
      const saved = await patchTeamSettings({ defaultRunner: name });
      qc.setQueryData(teamSettingsQueryOptions.queryKey, saved);
      await qc.invalidateQueries({ queryKey: runnersQueryOptions.queryKey });
      setOutcome((o) => ({ tone: "success", text: RUNNER_COPY.saved, key: (o?.key ?? 0) + 1 }));
    } catch {
      setOutcome((o) => ({ tone: "error", text: FORM_MSG.saveFailed, key: (o?.key ?? 0) + 1 }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <FieldShell
      name="default-runner"
      label={RUNNER_COPY.defaultLabel}
      help={RUNNER_COPY.defaultNote}
    >
      {(a) => (
        <div className="grid gap-1.5">
          <Select value={value} onValueChange={(n) => void change(n)}>
            {/* Held, not disabled, while it saves: focus stays on it (design J). */}
            <SelectTrigger
              id={a.id}
              aria-describedby={a.describedBy}
              aria-disabled={saving || undefined}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {runnerOptions(runners, value).map((r) => (
                <SelectItem
                  key={r.name}
                  value={r.name}
                  textValue={runnerItemLabel(r)}
                  {...(r.reason && r.status !== "ready" ? { description: r.reason } : {})}
                >
                  {runnerItemLabel(r)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* The outcome's line is reserved, so Saved appearing moves nothing (DESIGN Validation). */}
          <div className="min-h-[1.125rem]">
            <InlineOutcome tone={outcome?.tone}>{outcome?.text}</InlineOutcome>
          </div>
        </div>
      )}
    </FieldShell>
  );
}
