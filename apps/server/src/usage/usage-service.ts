/**
 * Usage rollups over `turns` (S10 spec §6, §7). Each method is ONE SQL statement with `now` and the team timezone
 * passed as parameters (never Postgres `now()`), and nothing is cached. A turn counts when it has `ended_at`, by
 * `started_at`; NULL tokens count as 0. A turn with no usage event (closed by a crash or a restart: NULL tokens) counts
 * as a cost of 0 and keeps the total complete; a turn with usage but NULL cost is left out of the sum and marks the
 * total incomplete.
 *
 * - Calendar window: the last `days` local days including today,
 *   `started_at >= ((($now AT TIME ZONE $tz)::date - (days-1))::timestamp AT TIME ZONE $tz)` and before local midnight
 *   tonight, so a turn stamped later (clock skew) is in no total and no bar: totals always equal the bars (F4).
 * - Rolling window (the tree): `started_at >= $now - interval '7 days'`.
 * - Spawner scope of a persistent agent X: X plus every agent with `kind = 'ephemeral' AND reports_to = X` (one level,
 *   S7), terminated ones included; never the reporting line.
 * - Viewer (vis §4.4, §8): the per-agent rows are the agents the viewer may see. A Chief of Staff it can't see has no
 *   row and no name anywhere; its spend is in one anonymous "Chiefs of Staff" line, so the totals stay complete.
 */
import { type Db, schema } from "@brownie/db";
import {
  type AgentsUsage,
  type AgentUsage,
  type AgentUsageRow,
  CHIEFS_OF_STAFF_LABEL,
  type CredentialsUsage,
  credentialKindSchema,
  type DailyUsage,
  type DayUsage,
  harnessIdSchema,
  type Totals,
  type UsageDays,
} from "@brownie/shared";
import { type SQL, sql } from "drizzle-orm";
import { toRateLimitState } from "../credentials/rate-limit-state.ts";
import { type Viewer, visibleAgents } from "../principals/viewer.ts";

export type UsageWindow = { kind: "rolling"; days: 7 } | { kind: "calendar"; days: UsageDays };
type Params = { now: string; tz: string };
type Raw = Record<string, unknown>;

/**
 * The totals as aliased aggregates over `turns` rows (or a CTE of them). `costUsd` is the sum of the known costs (NULL
 * when turns with usage were summed and none has a cost; 0 for no usage at all), `costComplete` is false when any
 * summed turn with usage has no cost.
 */
const SUMS = sql`coalesce(sum(cost_usd), case when count(input_tokens) = 0 then 0 end) as "costUsd",
  coalesce(bool_and(cost_usd is not null or input_tokens is null), true) as "costComplete",
  coalesce(sum(coalesce(input_tokens, 0)), 0) as "inputTokens",
  coalesce(sum(coalesce(output_tokens, 0)), 0) as "outputTokens",
  coalesce(sum(coalesce(cache_write_tokens, 0)), 0) as "cacheWriteTokens",
  coalesce(sum(coalesce(cached_input_tokens, 0)), 0) as "cachedInputTokens",
  count(*) as "turns"`;

/** Re-sums rows that already carry the `SUMS` columns. */
const RESUM = sql`case when coalesce(sum("turns"), 0) = 0 then 0
    when bool_or("costUsd" is null) and coalesce(sum("costUsd"), 0) = 0 then null
    else sum("costUsd") end as "costUsd",
  coalesce(bool_and("costComplete"), true) as "costComplete",
  coalesce(sum("inputTokens"), 0) as "inputTokens",
  coalesce(sum("outputTokens"), 0) as "outputTokens",
  coalesce(sum("cacheWriteTokens"), 0) as "cacheWriteTokens",
  coalesce(sum("cachedInputTokens"), 0) as "cachedInputTokens",
  coalesce(sum("turns"), 0) as "turns"`;

const FIELDS = [
  "costUsd",
  "costComplete",
  "inputTokens",
  "outputTokens",
  "cacheWriteTokens",
  "cachedInputTokens",
  "turns",
] as const;

/** The `SUMS` columns renamed with a prefix (`own` → `ownCostUsd`, …). */
const prefixed = (p: string) =>
  sql.raw(FIELDS.map((f) => `"${f}" as "${p}${f[0]?.toUpperCase()}${f.slice(1)}"`).join(", "));

/** A timestamptz as `toISOString()` writes it. */
const iso = (col: string) =>
  sql.raw(`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

/** `a, b, c` as bound parameters (drizzle expands a JS array into a tuple, not a Postgres array). */
const list = (xs: string[]) =>
  sql.join(
    xs.map((x) => sql`${x}`),
    sql`, `,
  );

/** Numerics and bigints arrive as strings (or JSON numbers): every field goes through `Number()`. */
function totals(r: Raw | null | undefined, prefix = ""): Totals {
  const key = (k: (typeof FIELDS)[number]) =>
    prefix ? `${prefix}${k[0]?.toUpperCase()}${k.slice(1)}` : k;
  const f = (k: (typeof FIELDS)[number]) => Number(r?.[key(k)] ?? 0);
  const turns = f("turns");
  const cost = r?.[key("costUsd")];
  return {
    // NULL with turns means none of them reported a cost; no turns at all is a plain zero.
    costUsd: cost == null ? (turns === 0 ? 0 : null) : Number(cost),
    costComplete: r?.[key("costComplete")] !== false,
    inputTokens: f("inputTokens"),
    outputTokens: f("outputTokens"),
    cacheWriteTokens: f("cacheWriteTokens"),
    cachedInputTokens: f("cachedInputTokens"),
    turns,
  };
}

const day = (r: Raw): DayUsage => ({ date: String(r.date), ...totals(r) });

/** Adds two totals; cost in whole micro-dollars (`numeric(12,6)`) so the sum matches Postgres's. */
function add(a: Totals, b: Totals): Totals {
  if (a.turns === 0) return b;
  if (b.turns === 0) return a;
  return {
    costUsd:
      a.costUsd === null && b.costUsd === null
        ? null
        : (Math.round((a.costUsd ?? 0) * 1e6) + Math.round((b.costUsd ?? 0) * 1e6)) / 1e6,
    costComplete: a.costComplete && b.costComplete,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    turns: a.turns + b.turns,
  };
}

/**
 * `c` (an `agents` row) counts in persistent agent `parent`'s spawned usage: a spawned agent or session of it, or one a
 * session of it spawned (I2), so every turn rolls up to exactly one top-level row.
 */
const spawnedBy = (parent: SQL) =>
  sql`c.kind in ('ephemeral','session') and (c.reports_to = ${parent} or c.reports_to in (
    select b.id from agents b where b.kind = 'session' and b.reports_to = ${parent}))`;
const arr = (v: unknown) => (v as Raw[] | null) ?? [];

/**
 * "Agent `col` is visible to `viewer`", over any alias: the one predicate (`visibleAgents`) as a subquery on `agents`,
 * never re-typed. Always true for the system.
 */
/**
 * `plainHandle` for raw SQL (B4 Q117): a deleted session's `~<ref>` handle reads as its stored display name, bare; the
 * row says `deleted` (`gone`) and the web marks it.
 */
function plainName(id: SQL, handle: SQL): SQL {
  return sql`case when left(${handle}, 1) = '~' then coalesce((select d.display_name from agents d where d.id = ${id} and d.deleted_at is not null), ${handle}) else ${handle} end`;
}
/** Whether the handle is a deleted session's tombstone (`isDeleted` for raw SQL); false for a null one. */
function gone(handle: SQL): SQL {
  return sql`coalesce(left(${handle}, 1) = '~', false)`;
}
/** `{ deleted: true }` for a row `gone` marked, nothing otherwise. */
const flag = (v: unknown): { deleted?: true } => (v === true ? { deleted: true } : {});

function seen(col: SQL, viewer: Viewer): SQL {
  const shown = visibleAgents(viewer);
  return shown
    ? sql`${col} in (select ${schema.agents.id} from ${schema.agents} where ${shown})`
    : sql`true`;
}

export class UsageService {
  constructor(private readonly d: { db: Db; now: () => Date; timezone: () => string }) {}

  private params(): Params {
    return { now: this.d.now().toISOString(), tz: this.d.timezone() };
  }

  /** An ISO timestamp column from a raw row, as a Date. */
  private static date(v: unknown): Date | null {
    return v == null ? null : new Date(String(v));
  }

  private async rows(q: SQL): Promise<Raw[]> {
    return (await this.d.db.execute(q)) as unknown as Raw[];
  }

  /** Today's local date. */
  private today(p: Params) {
    return sql`((${p.now}::timestamptz at time zone ${p.tz}::text)::date)`;
  }

  /** The first instant of a window. */
  private start(p: Params, w: UsageWindow) {
    if (w.kind === "rolling") return sql`(${p.now}::timestamptz - interval '7 days')`;
    return sql`((${this.today(p)} - ${w.days - 1}::int)::timestamp at time zone ${p.tz}::text)`;
  }

  /** The predicate of the turns a window counts; a calendar window ends at local midnight tonight. */
  private counted(p: Params, w: UsageWindow) {
    const end =
      w.kind === "calendar"
        ? sql` and started_at < ((${this.today(p)} + 1)::timestamp at time zone ${p.tz}::text)`
        : sql``;
    return sql`ended_at is not null and started_at >= ${this.start(p, w)}${end}`;
  }

  /** One row per local day from the window's first day to today (zero-filled), over the turns in CTE `t`. */
  private dailySeries(p: Params, days: UsageDays) {
    return sql`select to_char(s.d, 'YYYY-MM-DD') as "date",
        case when b.d is null then 0 else b."costUsd" end as "costUsd", coalesce(b."costComplete", true) as "costComplete",
        coalesce(b."inputTokens", 0) as "inputTokens",
        coalesce(b."outputTokens", 0) as "outputTokens", coalesce(b."cacheWriteTokens", 0) as "cacheWriteTokens",
        coalesce(b."cachedInputTokens", 0) as "cachedInputTokens", coalesce(b."turns", 0) as "turns"
      from (select generate_series((${this.today(p)} - ${days - 1}::int)::timestamp, ${this.today(p)}::timestamp,
                                   interval '1 day')::date as d) s
      left join (select (started_at at time zone ${p.tz}::text)::date as d, ${SUMS} from t group by 1) b
        on b.d = s.d
      order by s.d`;
  }

  async daily(days: UsageDays, scope?: { agentIds: string[] }): Promise<DailyUsage> {
    const p = this.params();
    const inScope = !scope
      ? sql``
      : scope.agentIds.length
        ? sql`and agent_id in (${list(scope.agentIds)})`
        : sql`and false`;
    const r = await this.rows(
      sql`with t as (select * from turns where ${this.counted(p, { kind: "calendar", days })} ${inScope})
          ${this.dailySeries(p, days)}`,
    );
    return { timezone: p.tz, days: r.map(day) };
  }

  /** Every agent with turns in the window (own or spawned) plus every live persistent agent, by total cost. */
  async agents(window: UsageWindow, viewer: Viewer): Promise<AgentsUsage> {
    const p = this.params();
    const where = this.counted(p, window);
    const [r, hidden] = await Promise.all([
      this.rows(
        sql`with w as (select agent_id, ${SUMS} from turns where ${where} group by agent_id)
        select ap.ref, ${plainName(sql`ap.id`, sql`ap.handle`)} as handle, ${gone(sql`ap.handle`)} as deleted, a.display_name, a.kind, spp.ref as spawner_ref, ${plainName(sql`spp.id`, sql`spp.handle`)} as spawner_handle, ${gone(sql`spp.handle`)} as spawner_deleted,
               a.archived_at is not null as archived, a.terminated_at is not null as terminated,
               ${prefixed("own")}, s.*
        from agents a
        join principals ap on ap.id = a.id
        left join agents sp on a.kind in ('ephemeral','session') and sp.id = a.reports_to and ${seen(sql`sp.id`, viewer)}
        left join principals spp on spp.id = sp.id
        left join w on w.agent_id = a.id
        left join lateral (
          select ${prefixed("spawned")} from (
            select ${RESUM} from w join agents c on c.id = w.agent_id
            where a.kind = 'persistent' and ${spawnedBy(sql`a.id`)}) q
        ) s on true
        where (w.agent_id is not null or s."spawnedTurns" > 0 or (a.kind = 'persistent' and a.archived_at is null))
          and ${seen(sql`a.id`, viewer)}
        order by coalesce(w."costUsd", 0) + coalesce(s."spawnedCostUsd", 0) desc, ap.handle`,
      ),
      // Each hidden agent's own turns: its spawned agents are visible and have their own rows.
      this.rows(
        sql`select ${SUMS} from turns where ${where} and not ${seen(sql`agent_id`, viewer)}`,
      ),
    ]);
    const chiefs = totals(hidden[0]);
    return {
      ...(chiefs.turns > 0
        ? { chiefsOfStaff: { label: CHIEFS_OF_STAFF_LABEL, total: chiefs } }
        : {}),
      agents: r.map((a): AgentUsageRow => {
        const own = totals(a, "own");
        const spawned = a.kind === "persistent" ? totals(a, "spawned") : undefined;
        return {
          ref: String(a.ref),
          handle: String(a.handle),
          displayName: String(a.display_name),
          kind: a.kind === "session" ? "session" : spawned ? "persistent" : "ephemeral",
          ...flag(a.deleted),
          ...(a.spawner_ref
            ? {
                spawner: {
                  ref: String(a.spawner_ref),
                  handle: String(a.spawner_handle),
                  ...flag(a.spawner_deleted),
                },
              }
            : {}),
          archived: Boolean(a.archived),
          terminated: Boolean(a.terminated),
          own,
          ...(spawned ? { spawned } : {}),
          total: spawned ? add(own, spawned) : own,
        };
      }),
    };
  }

  /** Every credential by name (top 5 agents by cost, rate-limit state, a live pause) and the NULL-credential turns. */
  async credentials(days: UsageDays, viewer: Viewer): Promise<CredentialsUsage> {
    const p = this.params();
    // One row per credential plus a final row with a NULL id: the unattributed turns.
    const r = await this.rows(
      sql`with w as (select credential_id, agent_id, ${SUMS} from turns
                     where ${this.counted(p, { kind: "calendar", days })} group by credential_id, agent_id),
        cr as (
          select id, name, harness, kind, rl_status, rl_type, rl_utilization, ${iso("rl_resets_at")} as rl_resets_at,
                 ${iso("rl_observed_at")} as rl_observed_at, ${iso("rate_limited_until")} as rate_limited_until,
                 rate_limit_exact, false as unattributed
          from credentials
          union all
          select null, null, null, null, null, null, null, null, null, null, null, true
        )
        select cr.*, tot.*, top.agents, hid."hiddenCostUsd", hid."hiddenTurns"
        from cr
        left join lateral (select ${RESUM} from w where w.credential_id is not distinct from cr.id) tot on true
        left join lateral (
          select ${prefixed("hidden")} from (
            select ${RESUM} from w where w.credential_id = cr.id and not ${seen(sql`w.agent_id`, viewer)}) q
        ) hid on true
        left join lateral (
          select coalesce(json_agg(json_build_object('ref', q.ref, 'handle', q.handle, 'deleted', q.deleted, 'costUsd', q.cost)
                                   order by q.cost desc nulls last, q.handle), '[]'::json) as agents
          from (select p.ref, ${plainName(sql`p.id`, sql`p.handle`)} as handle, ${gone(sql`p.handle`)} as deleted, w."costUsd" as cost from w join principals p on p.id = w.agent_id
                where w.credential_id = cr.id and ${seen(sql`w.agent_id`, viewer)}
                order by w."costUsd" desc nulls last, p.handle limit 5) q
        ) top on true
        order by cr.unattributed, cr.name`,
    );
    const unattributed = r.find((c) => c.unattributed === true);
    return {
      credentials: r
        .filter((c) => c !== unattributed)
        .map((c) => ({
          name: String(c.name),
          harness: harnessIdSchema.parse(c.harness),
          kind: credentialKindSchema.parse(c.kind),
          totals: totals(c),
          agents: arr(c.agents).map((a) => ({
            ref: String(a.ref),
            handle: String(a.handle),
            ...flag(a.deleted),
            costUsd: a.costUsd == null ? null : Number(a.costUsd),
          })),
          ...(Number(c.hiddenTurns ?? 0) > 0
            ? {
                chiefsOfStaff: {
                  label: CHIEFS_OF_STAFF_LABEL,
                  costUsd: totals(c, "hidden").costUsd,
                },
              }
            : {}),
          ...toRateLimitState(
            {
              rlStatus: (c.rl_status ?? null) as "allowed" | "allowed_warning" | "rejected" | null,
              rlType: c.rl_type == null ? null : String(c.rl_type),
              rlUtilization: c.rl_utilization == null ? null : Number(c.rl_utilization),
              rlResetsAt: UsageService.date(c.rl_resets_at),
              rlObservedAt: UsageService.date(c.rl_observed_at),
              rateLimitedUntil: UsageService.date(c.rate_limited_until),
              rateLimitExact: Boolean(c.rate_limit_exact),
            },
            new Date(p.now),
          ),
        })),
      unattributed: totals(unattributed),
    };
  }

  /** One agent's page: spawner scope for a persistent agent, its own turns for a spawned one. */
  async agent(ref: string, days: UsageDays): Promise<AgentUsage | undefined> {
    const p = this.params();
    const totalsJson = (from: SQL) =>
      sql`(select row_to_json(z) from (select ${SUMS} from ${from}) z)`;
    const [r] = await this.rows(
      sql`with a as (select a.id, p.ref, ${plainName(sql`p.id`, sql`p.handle`)} as handle, ${gone(sql`p.handle`)} as deleted, a.display_name, a.kind
                     from agents a join principals p on p.id = a.id where p.ref = ${ref}),
        scope as (
          select id from a
          union all
          select c.id from agents c join a on a.kind = 'persistent' and ${spawnedBy(sql`a.id`)}
        ),
        t as (select * from turns
              where agent_id in (select id from scope) and ${this.counted(p, { kind: "calendar", days })})
        select a.ref, a.handle, a.deleted, a.display_name, a.kind,
          ${totalsJson(sql`t`)} as total,
          ${totalsJson(sql`t where t.agent_id = (select id from a)`)} as own,
          (select coalesce(json_agg(row_to_json(dd)), '[]'::json) from (${this.dailySeries(p, days)}) dd) as daily,
          (select coalesce(json_agg(row_to_json(m) order by m."costUsd" desc nulls last, m.model), '[]'::json) from (
             select model, ${SUMS} from t group by 1) m) as by_model,
          (select coalesce(json_agg(row_to_json(k) order by k."costUsd" desc nulls last, k.number), '[]'::json) from (
             select 'T-' || tk.number as key, tk.title, tk.number, ${SUMS}
             from t join tasks tk on tk.id = t.task_id
             group by tk.id, tk.number, tk.title
             order by "costUsd" desc nulls last, tk.number limit 20) k) as by_task,
          (select coalesce(json_agg(row_to_json(c) order by c."costUsd" desc nulls last, c.handle), '[]'::json) from (
             select ap.ref, ${plainName(sql`ap.id`, sql`ap.handle`)} as handle, ${gone(sql`ap.handle`)} as deleted, ag.display_name as "displayName", ag.terminated_at is not null as terminated, ${SUMS}
             from t join agents ag on ag.id = t.agent_id join principals ap on ap.id = ag.id
             where ag.id <> (select id from a)
             group by ag.id, ap.ref, ap.id, ap.handle, ag.display_name, ag.terminated_at) c) as spawned
        from a`,
    );
    if (!r) return undefined;
    return {
      agent: {
        ref: String(r.ref),
        handle: String(r.handle),
        ...flag(r.deleted),
        displayName: String(r.display_name),
        kind: r.kind === "ephemeral" || r.kind === "session" ? r.kind : "persistent",
      },
      timezone: p.tz,
      total: totals(r.total as Raw),
      own: totals(r.own as Raw),
      daily: arr(r.daily).map(day),
      // A turn without a model stays null: the UI owns its label.
      byModel: arr(r.by_model).map((m) => ({
        model: m.model == null ? null : String(m.model),
        ...totals(m),
      })),
      byTask: arr(r.by_task).map((k) => ({
        key: String(k.key),
        title: String(k.title),
        ...totals(k),
      })),
      spawned: arr(r.spawned).map((c) => ({
        ref: String(c.ref),
        handle: String(c.handle),
        ...flag(c.deleted),
        displayName: String(c.displayName),
        terminated: Boolean(c.terminated),
        ...totals(c),
      })),
    };
  }

  /** Every closed turn attributed to the task, in any window; null when there is none. */
  async task(
    taskId: string,
  ): Promise<{ costUsd: number | null; costComplete: boolean; turns: number } | null> {
    const [r] = await this.rows(
      sql`select ${SUMS} from turns where task_id = ${taskId} and ended_at is not null`,
    );
    const t = totals(r);
    return t.turns ? { costUsd: t.costUsd, costComplete: t.costComplete, turns: t.turns } : null;
  }
}
