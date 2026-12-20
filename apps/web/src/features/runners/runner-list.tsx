import type { RunnerListItem } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { monoClass, SettingsList, smallClass } from "@/features/settings/shared";
import { agentCount } from "./messages";
import { NoBreakHyphens } from "./runner-notice";
import { RunnerStatusLine } from "./runner-status";

/** Line 2 of a row (design B2): "SSH · Docker · ubuntu@gpu-box.lan", or "This machine · Host". */
export function RunnerKindLine({ runner }: { runner: RunnerListItem }) {
  const isolation = runner.isolation === "docker" ? "Docker" : "Host";
  if (runner.kind === "this_machine") return <>This machine · {isolation}</>;
  const port = runner.port && runner.port !== 22 ? `:${runner.port}` : "";
  return (
    <>
      SSH · {isolation} ·{" "}
      <span className={monoClass}>
        {runner.user}@{runner.host}
        {port}
      </span>
    </>
  );
}

/**
 * The runner list (design B2): the server's order (this machine's two, then SSH rows A to Z), each row a link to its
 * runner page with the status, what it is and how many agents name it.
 */
export function RunnerList({ runners }: { runners: readonly RunnerListItem[] }) {
  return (
    <div>
      <SettingsList>
        {runners.map((r) => (
          <li key={r.name} data-name={r.name}>
            <Link
              to="/settings/runners/$name"
              params={{ name: r.name }}
              className="grid min-h-10 grid-cols-[minmax(0,1fr)] items-center gap-x-4 gap-y-0.5 px-2 py-1.5 hover:bg-accent min-[40rem]:grid-cols-[minmax(0,1fr)_auto]"
            >
              <span className="flex min-w-0 items-baseline gap-x-3">
                <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
                  <NoBreakHyphens>{r.label}</NoBreakHyphens>
                </span>
                <span className="shrink-0">
                  <RunnerStatusLine
                    status={r.status}
                    reason={r.reason}
                    failed={r.failed}
                    warnings={r.warnings}
                  />
                </span>
              </span>
              <span
                className={`${smallClass} min-w-0 text-muted-foreground min-[40rem]:col-start-1 min-[40rem]:row-start-2`}
              >
                <RunnerKindLine runner={r} />
              </span>
              <span
                className={`${smallClass} tabular-nums text-muted-foreground min-[40rem]:col-start-2 min-[40rem]:row-span-2 min-[40rem]:row-start-1 min-[40rem]:self-center`}
              >
                {agentCount(r.agents)}
              </span>
            </Link>
          </li>
        ))}
      </SettingsList>
    </div>
  );
}
