import { useQuery } from "@tanstack/react-query";
import { ErrorLine } from "@/components/error-line";
import { runnersQueryOptions } from "@/features/runners/api";
import { SettingsSection } from "@/features/settings/shared";
import { DefaultRunnerField } from "./default-runner-field";
import { RUNNER_COPY } from "./messages";
import { RunnerList } from "./runner-list";

/** Settings → Runners (design B2): the default runner, then every runner `GET /api/runners` lists. */
export function RunnersSection() {
  const query = useQuery({ ...runnersQueryOptions, refetchOnMount: false }); // the settings loader just fetched it
  const data = query.data;
  return (
    <SettingsSection id="runners" title={RUNNER_COPY.listLabel}>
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
