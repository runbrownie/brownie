import type {
  AgentUsageRow,
  ChiefsOfStaffUsage,
  CredentialsUsage,
  Totals,
  UsageDays,
} from "@brownie/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { Fragment, type ReactNode, useId, useMemo, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { deletedName } from "@/features/sessions/copy";
import { DeletedName } from "@/features/sessions/deleted-name";
import { agentsUsageQuery, credentialsUsageQuery, dailyUsageQuery } from "@/features/usage/api";
import { EstimateLine } from "@/features/usage/estimate-line";
import { formatCostTotal } from "@/features/usage/format";
import { RangeFilter } from "@/features/usage/range-filter";
import { UsageChart } from "@/features/usage/usage-chart";
import { linkClass, td, tdNum, th, thNum } from "@/features/usage/usage-tables";
import {
  RATE_LIMIT_REFETCH_MS,
  RateLimitLine,
  RateLimitNotReported,
  reportsRateLimit,
} from "./rate-limit-line";
import { KIND_LABEL, smallClass } from "./shared";

/** Below `md` the Agents table keeps only the agent and total columns, Credentials only name and cost. */
const wide = "hidden md:table-cell";
/** An empty figure, as `formatCostTotal` shows a cost with no turns behind it. */
const NONE = "—";
/** The anonymous line's label (vis §8): a Chief of Staff the viewer can't see is by definition someone else's. */
const CHIEFS_LABEL = "Other people's Chiefs of Staff";
const cost = (t: Totals | undefined) => (t ? formatCostTotal(t) : "");
const byTotal = (a: AgentUsageRow, b: AgentUsageRow) =>
  (b.total.costUsd ?? 0) - (a.total.costUsd ?? 0) ||
  b.total.turns - a.total.turns ||
  a.handle.localeCompare(b.handle);

/** An h3 and its real `<table>`, named by the heading. Wide tables scroll inside themselves. */
function Table({
  title,
  regionLabel,
  head,
  children,
}: {
  title: string;
  /** Names the scroll region when the heading alone would repeat another landmark's name. */
  regionLabel?: string;
  head: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-2">
      <h3 id={id} className="text-[0.8125rem] font-medium">
        {title}
      </h3>
      {/* A named region with a tab stop, so a keyboard can scroll a table wider than the screen. */}
      <section
        {...(regionLabel ? { "aria-label": regionLabel } : { "aria-labelledby": id })}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll container needs a tab stop.
        tabIndex={0}
        className="overflow-x-auto rounded-sm"
      >
        <table aria-labelledby={id} className="w-full border-collapse text-sm">
          <thead className="border-b">
            <tr>{head}</tr>
          </thead>
          <tbody className="[&>tr]:border-b [&>tr:last-child]:border-0">{children}</tbody>
        </table>
      </section>
    </div>
  );
}

/** An agent's usage page as a link; a deleted session (B4 Q117) its marked name, with no "@" and no link. */
function AgentLink({
  agentRef,
  handle,
  deleted,
}: {
  agentRef: string;
  handle: string;
  deleted?: true | undefined;
}) {
  if (deleted) return <DeletedName name={handle} className="text-[0.8125rem]" />;
  return (
    <Link
      to="/agents/$ref/usage"
      params={{ ref: agentRef }}
      search={{}}
      className={`${linkClass} font-mono text-[0.8125rem]`}
    >
      @{handle}
    </Link>
  );
}

function AgentRow({ a, nested }: { a: AgentUsageRow; nested?: boolean }) {
  const label = a.archived ? "Archived" : a.terminated ? "Ended" : undefined;
  return (
    <tr data-ref={a.ref}>
      <td className={`${td} ${nested ? "pl-5" : ""}`}>
        <AgentLink agentRef={a.ref} handle={a.handle} deleted={a.deleted} />
        {label && <span className="ml-2 text-[0.8125rem] text-muted-foreground">{label}</span>}
      </td>
      <td className={`${tdNum} ${wide}`}>{a.total.turns.toLocaleString("en-US")}</td>
      <td className={`${tdNum} ${wide}`}>{cost(a.own)}</td>
      {/* Spawned rows leave "spawned" blank: they can't spawn (S7). */}
      <td className={`${tdNum} ${wide}`}>{a.kind === "persistent" ? cost(a.spawned) : ""}</td>
      <td className={tdNum}>{cost(a.total)}</td>
    </tr>
  );
}

/** A full-width row holding a disclosure button (spawned children, or the no-usage fold). */
function DisclosureRow({ children, nested }: { children: ReactNode; nested?: boolean }) {
  return (
    <tr>
      <td colSpan={5} className={`py-1 ${nested ? "pl-3" : ""}`}>
        <div className="flex items-center gap-2">{children}</div>
      </td>
    </tr>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronRight
      aria-hidden="true"
      data-icon="inline-start"
      className={`transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
    />
  );
}

/** Spawned agents and sessions sit under their spawner (one level, S7; a session's is its parent, Q77); one a session
 *  spawned sits under the session's parent, whose total holds it (I2); one whose spawner isn't listed stands alone.
 *  Children keep only those with usage, sorted like the top level. */
export function groupAgents(agents: AgentUsageRow[]) {
  const byRef = new Map(agents.map((a) => [a.ref, a]));
  /** The listed row `a` sits under: its spawner, or for a session's spawned agent the session's own spawner. */
  const topOf = (a: AgentUsageRow): string | undefined => {
    const spawner = a.spawner && byRef.get(a.spawner.ref);
    if (!spawner) return undefined;
    if (spawner.kind !== "session") return spawner.ref;
    return spawner.spawner && byRef.has(spawner.spawner.ref) ? spawner.spawner.ref : spawner.ref;
  };
  const children = new Map<string, AgentUsageRow[]>();
  const tops: AgentUsageRow[] = [];
  for (const a of agents) {
    const top = a.kind !== "persistent" ? topOf(a) : undefined;
    if (top) {
      if (a.total.turns === 0) continue;
      const kids = children.get(top);
      if (kids) kids.push(a);
      else children.set(top, [a]);
    } else tops.push(a);
  }
  for (const kids of children.values()) kids.sort(byTotal);
  const used = tops.filter((a) => a.total.turns > 0).sort(byTotal);
  const idle = tops
    .filter((a) => a.total.turns === 0)
    .sort((a, b) => a.handle.localeCompare(b.handle));
  return { used, idle, children };
}

/** The Chiefs of Staff the viewer can't see, as one anonymous line (vis §8): its label, never a link or a handle. */
function ChiefsRow({ chiefs }: { chiefs: ChiefsOfStaffUsage }) {
  return (
    <tr>
      <td className={`${td} text-muted-foreground`}>{CHIEFS_LABEL}</td>
      <td className={`${tdNum} ${wide}`}>{chiefs.total.turns.toLocaleString("en-US")}</td>
      {/* Its own and spawned split isn't given for an anonymous line. */}
      <td className={`${tdNum} ${wide}`}>{NONE}</td>
      <td className={`${tdNum} ${wide}`}>{NONE}</td>
      <td className={tdNum}>{cost(chiefs.total)}</td>
    </tr>
  );
}

function AgentsTable({
  agents,
  chiefs,
}: {
  agents: AgentUsageRow[];
  /** Present when hidden Chiefs of Staff spent in the range: the rows plus this line make the team's total. */
  chiefs?: ChiefsOfStaffUsage | undefined;
}) {
  const [openSpawners, setOpenSpawners] = useState<ReadonlySet<string>>(new Set());
  const [showIdle, setShowIdle] = useState(false);

  const { used, idle, children } = useMemo(() => groupAgents(agents), [agents]);
  const toggle = (agentRef: string) =>
    setOpenSpawners((s) => {
      const next = new Set(s);
      if (next.has(agentRef)) next.delete(agentRef);
      else next.add(agentRef);
      return next;
    });

  return (
    <Table
      title="Agents"
      head={
        <>
          <th className={th}>Agent</th>
          <th className={`${thNum} ${wide}`}>Turns</th>
          <th className={`${thNum} ${wide}`}>Own (est.)</th>
          <th className={`${thNum} ${wide}`}>Spawned (est.)</th>
          <th className={thNum}>Total (est.)</th>
        </>
      }
    >
      {used.map((a) => {
        const kids = children.get(a.ref) ?? [];
        const open = openSpawners.has(a.ref);
        const noun = kids.length === 1 ? "spawned agent" : "spawned agents";
        return (
          <Fragment key={a.ref}>
            <AgentRow a={a} />
            {kids.length > 0 && (
              <DisclosureRow nested>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={open}
                  onClick={() => toggle(a.ref)}
                >
                  <Chevron open={open} />
                  {/* The name stays constant; aria-expanded and the chevron carry the state. */}
                  {`Show ${kids.length} ${noun} of ${a.deleted ? deletedName(a.handle) : `@${a.handle}`}`}
                </Button>
              </DisclosureRow>
            )}
            {open && kids.map((k) => <AgentRow key={k.ref} a={k} nested />)}
          </Fragment>
        );
      })}
      {chiefs && <ChiefsRow chiefs={chiefs} />}
      {idle.length > 0 && (
        <DisclosureRow>
          <span className={`${smallClass} text-muted-foreground`}>
            {`${idle.length} ${idle.length === 1 ? "agent" : "agents"} with no usage`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={showIdle}
            onClick={() => setShowIdle((v) => !v)}
          >
            <Chevron open={showIdle} />
            Show
          </Button>
        </DisclosureRow>
      )}
      {showIdle && idle.map((a) => <AgentRow key={a.ref} a={a} />)}
    </Table>
  );
}

function CredentialsTable({ data }: { data: CredentialsUsage }) {
  const { credentials, unattributed } = data;
  return (
    <Table
      title="By credential"
      regionLabel="Credential usage"
      head={
        <>
          <th className={th}>Name</th>
          <th className={`${th} ${wide}`}>Kind</th>
          <th className={thNum}>Cost (est.)</th>
          <th className={`${th} ${wide}`}>Top agents</th>
          <th className={`${th} ${wide}`}>Rate limit</th>
        </>
      }
    >
      {credentials.map((c) => {
        // A harness with no limit signal reads "Not reported", unless a refusal paused it (T-23 §16 M8).
        const reports = reportsRateLimit(c.harness, c);
        const rateLimit = reports ? (
          <RateLimitLine
            rateLimit={c.rateLimit}
            pausedUntil={c.pausedUntil}
            pauseExact={c.pauseExact}
          />
        ) : (
          <RateLimitNotReported />
        );
        return (
          <tr key={c.name}>
            <td className={td}>
              <span className="font-mono text-[0.8125rem]">{c.name}</span>
              {/* Below md the rate-limit column is hidden; its line stacks under the name. */}
              <div className="mt-0.5 md:hidden">
                {reports ? rateLimit : <RateLimitNotReported stacked />}
              </div>
            </td>
            <td className={`${td} ${wide} whitespace-nowrap text-[0.8125rem]`}>
              {KIND_LABEL[c.kind]}
            </td>
            <td className={tdNum}>{cost(c.totals)}</td>
            <td className={`${td} ${wide}`}>
              {c.agents.map((a, i) => (
                <Fragment key={a.ref}>
                  {i > 0 && ", "}
                  <AgentLink agentRef={a.ref} handle={a.handle} deleted={a.deleted} />
                </Fragment>
              ))}
              {/* The hidden Chiefs of Staff's spend on it: one plain label, never an agent (vis §8). */}
              {c.chiefsOfStaff && (
                <>
                  {c.agents.length > 0 && ", "}
                  {CHIEFS_LABEL}
                </>
              )}
            </td>
            <td className={`${td} ${wide}`}>{rateLimit}</td>
          </tr>
        );
      })}
      {/* Pre-S10 turns and turns of deleted credentials. */}
      {unattributed.turns > 0 && (
        <tr>
          <td className={`${td} text-muted-foreground`}>Unattributed</td>
          <td className={`${td} ${wide}`} />
          <td className={tdNum}>{cost(unattributed)}</td>
          <td className={`${td} ${wide}`} />
          <td className={`${td} ${wide}`} />
        </tr>
      )}
    </Table>
  );
}

/** The Usage page (spec §9): the team's chart, agents and credentials for one range. */
export function UsageSection({
  days,
  onDaysChange,
}: {
  days: UsageDays;
  onDaysChange(days: UsageDays): void;
}) {
  // The previous range stays on screen while a switch loads.
  const daily = useQuery({ ...dailyUsageQuery(days), placeholderData: keepPreviousData });
  const agents = useQuery({ ...agentsUsageQuery(days), placeholderData: keepPreviousData });
  const credentials = useQuery({
    ...credentialsUsageQuery(days),
    placeholderData: keepPreviousData,
    // No frame announces a rate-limit reset, so the lines poll while shown.
    refetchInterval: RATE_LIMIT_REFETCH_MS,
  });
  const failed = [daily, agents, credentials].filter((q) => q.isError && !q.data);
  const d = daily.data;
  // The range the data on screen covers: the previous one while a switch loads.
  const shownDays = (d?.days.length ?? days) as UsageDays;
  const empty = d ? d.days.every((x) => x.turns === 0) : false;

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <RangeFilter value={days} onChange={onDaysChange} />
      {failed.length > 0 ? (
        <ErrorLine
          text="Couldn't load usage."
          onRetry={() => {
            for (const q of failed) void q.refetch();
          }}
        />
      ) : !d || !agents.data || !credentials.data ? (
        // Loading keeps the chart's height so the page doesn't jump when it arrives.
        <Skeleton className="h-40" />
      ) : (
        <>
          {empty ? (
            <p className="text-sm text-muted-foreground">No usage in the last {shownDays} days.</p>
          ) : (
            <>
              <div className="grid min-w-0 gap-2">
                <h3 className="text-[0.8125rem] font-medium">Daily</h3>
                <UsageChart
                  days={d.days}
                  rangeDays={shownDays}
                  timezone={d.timezone}
                  today={d.days.at(-1)?.date ?? ""}
                />
              </div>
              <EstimateLine />
              <AgentsTable agents={agents.data.agents} chiefs={agents.data.chiefsOfStaff} />
            </>
          )}
          {credentials.data.credentials.length > 0 || credentials.data.unattributed.turns > 0 ? (
            <CredentialsTable data={credentials.data} />
          ) : null}
        </>
      )}
    </div>
  );
}
