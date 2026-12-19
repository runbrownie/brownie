import { useQuery } from "@tanstack/react-query";
import { ErrorLine } from "@/components/error-line";
import { runnersQueryOptions } from "@/features/runners/api";
import { SettingsList, SettingsSection, smallClass } from "@/features/settings/shared";

/** Settings → Runners until the full page lands: every runner `GET /api/runners` lists, and why one isn't ready. */
export function RunnersSection() {
  const query = useQuery({ ...runnersQueryOptions, refetchOnMount: false }); // the settings loader just fetched it
  const data = query.data;
  return (
    <SettingsSection id="runners" title="Runners">
      {!data && query.isError && (
        <ErrorLine text="Couldn't load runners." onRetry={() => void query.refetch()} />
      )}
      {data && (
        <SettingsList>
          {data.runners.map((r) => (
            <li
              key={r.name}
              data-name={r.name}
              className="grid grid-cols-[minmax(0,1fr)] gap-1 px-2 py-1.5"
            >
              <span className="flex min-h-9 items-center text-sm">{r.label}</span>
              {r.reason && (
                <span className={`${smallClass} text-muted-foreground`}>{r.reason}</span>
              )}
            </li>
          ))}
        </SettingsList>
      )}
    </SettingsSection>
  );
}
