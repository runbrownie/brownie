import { useQuery } from "@tanstack/react-query";
import { ErrorLine } from "@/components/error-line";
import { Button } from "@/components/ui/button";
import { runnersQueryOptions } from "@/features/runners/api";
import { SettingsSection } from "@/features/settings/shared";
import { sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { DefaultRunnerField } from "./default-runner-field";
import { ADD_RUNNER_COPY, RUNNER_COPY } from "./messages";
import { RunnerList } from "./runner-list";

const ADD_RUNNER = { kind: "add-runner" } as const;
const ADD_RUNNER_INTENT = sheetIntent("add-runner");

/** Settings → Runners (design B2): the default runner, then every runner `GET /api/runners` lists. */
export function RunnersSection() {
  const query = useQuery({ ...runnersQueryOptions, refetchOnMount: false }); // the settings loader just fetched it
  const data = query.data;
  return (
    <SettingsSection
      id="runners"
      title={RUNNER_COPY.listLabel}
      action={
        <Button
          variant="ghost"
          size="sm"
          // Beside the title, pulled to the column's edge by its padding.
          className="-mr-2.5"
          onClick={() => openSheet(ADD_RUNNER)}
          {...ADD_RUNNER_INTENT}
        >
          {ADD_RUNNER_COPY.triggerLabel}
        </Button>
      }
    >
      {!data && query.isError && (
        <ErrorLine text={RUNNER_COPY.listFailed} onRetry={() => void query.refetch()} />
      )}
      {data && (
        <div className="grid max-w-xl gap-6">
          <DefaultRunnerField runners={data.runners} value={data.defaultRunner} />
          <RunnerList runners={data.runners} />
        </div>
      )}
    </SettingsSection>
  );
}
