import {
  type AgentSummary,
  type AgentUsageRow,
  BROWSER_TURNED_OFF,
  BROWSER_TURNED_ON,
  DOCKER_TURNED_OFF,
  DOCKER_TURNED_ON,
  taskListQuerySchema,
} from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { runnersQueryOptions } from "@/features/runners/api";
import { AgentDetails } from "@/features/session/agent-details";
import { formatTime } from "@/features/session/format";
import { type StopCrons, useStopCrons } from "@/features/session/stop-crons";
import { harnessesQueryOptions } from "@/features/settings/api";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import { sessionQueryOptions } from "@/lib/session";
import { harnessesBothBody } from "@/test/agent-screens-fixtures";
import { json, mockApi, validQuery } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import {
  agentSummary,
  dockerRunner,
  hostRunner,
  runnerRow,
  runnersBody,
  wholeText,
} from "@/test/session-fixtures";

const NOW = new Date(2026, 11, 15, 12, 0);
beforeEach(() => {
  // Only the clock: the dates below are this year's ("10 Dec"), whatever year the suite runs in.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000).toISOString();

const totals = {
  costUsd: 4.12,
  costComplete: true,
  turns: 3,
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cachedInputTokens: 0,
};
const usageRow = (over: Partial<AgentUsageRow> = {}): AgentUsageRow => ({
  ref: refFor("dev"),
  handle: "dev",
  displayName: "Dev agent",
  kind: "persistent",
  archived: false,
  terminated: false,
  own: totals,
  total: totals,
  ...over,
});

const taskRow = (n: number) => ({
  key: `T-${n}`,
  title: `Task number ${n}`,
  status: "open",
  assignee: null,
  blockedBy: [],
  createdBy: { kind: "human", ref: refFor("or"), handle: "or" },
  updatedAt: "2026-11-20T10:00:00.000Z",
});
const scheduleRow = (n: number) => ({
  key: `S-${n}`,
  target: {
    ref: refFor("dev"),
    handle: "dev",
    displayName: "Dev agent",
    archived: false,
    terminated: false,
  },
  cron: "0 9 * * *",
  timezone: "UTC",
  body: "x",
  nextRunAt: "2026-12-01T09:00:00.000Z",
  lastFiredAt: null,
  paused: false,
  done: false,
  createdBy: { kind: "human", ref: refFor("or"), handle: "or" },
  bodyAuthor: { kind: "human", ref: refFor("or"), handle: "or" },
  pendingFiring: false,
  state: "active",
});

type Props = {
  agent?: AgentSummary;
  usage?: AgentUsageRow | null | undefined;
  onClose?: () => void;
  seed?: (qc: QueryClient) => void;
};

function Harness({ agent, onClose }: Omit<Props, "seed" | "usage">) {
  const a = agent ?? agentSummary();
  const stop: StopCrons = useStopCrons(a);
  return <AgentDetails agent={a} stop={stop} onClose={onClose} />;
}

function setup(props: Props = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  props.seed?.(qc);
  // The Usage section reads the 7-day rows itself; undefined leaves it loading.
  if (props.usage !== undefined)
    qc.setQueryData(["usage", "agents", "rolling7"], {
      agents: props.usage ? [props.usage] : [],
    });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <Harness agent={props.agent} onClose={props.onClose} />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const stub = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([
      stub("/tasks"),
      stub("/tasks/$key"),
      stub("/schedules"),
      stub("/profiles/$name"),
      stub("/agents/"),
      stub("/agents/$ref"),
      stub("/agents/$ref/usage"),
      stub("/agents/$ref/config"),
      stub("/agents/$ref/sessions"),
      stub("/agents/$ref/browser"),
      stub("/settings/runners/$name"),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return { ...render(<RouterProvider router={router} />), router };
}

const section = async (name: string) => {
  const h = await screen.findByRole("heading", { name });
  return h.parentElement as HTMLElement;
};

test("a 48px strip titled Agent details, with the agent's @handle and description", async () => {
  setup({ agent: agentSummary({ handle: "lead", description: "Keeps the roadmap moving." }) });
  expect(await screen.findByRole("heading", { name: "Agent details" })).toBeInTheDocument();
  expect(screen.getByText("@lead")).toBeInTheDocument();
  expect(screen.getByText("Keeps the roadmap moving.")).toBeInTheDocument();
});

test("Close shows only when onClose is given, and calls it", async () => {
  const onClose = vi.fn();
  const first = setup({ onClose });
  await userEvent.click(await screen.findByRole("button", { name: "Close agent details" }));
  expect(onClose).toHaveBeenCalledOnce();
  first.unmount();
  setup();
  await screen.findByRole("heading", { name: "Agent details" });
  expect(screen.queryByRole("button", { name: "Close agent details" })).toBeNull();
});

test("a long description is clamped and More reveals it all", async () => {
  const long = "word ".repeat(80).trim();
  setup({ agent: agentSummary({ description: long }) });
  const more = await screen.findByRole("button", { name: "More" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(more);
  expect(screen.getByRole("button", { name: "Less" })).toHaveAttribute("aria-expanded", "true");
});

test("no Now section when nothing applies", async () => {
  setup();
  await screen.findByRole("heading", { name: "Agent details" });
  expect(screen.queryByRole("heading", { name: "Now" })).toBeNull();
});

test("Now lists every waiting task with its start, and the crons with Stop crons", async () => {
  setup({
    agent: agentSummary({
      background: {
        tasks: ["pnpm test", "pnpm build", "vite"].map((d, i) => ({
          taskId: `t${i}`,
          kind: "shell",
          description: d,
          startedAt: minutesAgo(3),
        })),
        crons: 2,
      },
      crons: [
        { cronId: "c1", humanSchedule: "every 5 minutes", recurring: true, durable: false },
        { cronId: "c2", humanSchedule: "hourly", recurring: true, durable: false },
      ],
    }),
  });
  const now = within(await section("Now"));
  for (const d of ["pnpm test", "pnpm build", "vite"])
    expect(now.getByText(new RegExp(d))).toBeInTheDocument();
  expect(now.getAllByText(/since/)).toHaveLength(3);
  await userEvent.click(now.getByRole("button", { name: /2 crons/ }));
  expect(await screen.findByRole("button", { name: "Stop 2 crons" })).toBeInTheDocument();
});

test("Now: background tasks use the shared row, then the crons row follows", async () => {
  setup({
    agent: agentSummary({
      background: {
        tasks: [
          {
            taskId: "t1",
            kind: "shell",
            description: "pnpm test",
            command: "pnpm test",
            startedAt: minutesAgo(3),
            eventSeq: 5,
          },
          {
            taskId: "t2",
            kind: "agent",
            description: "Review the diff",
            startedAt: minutesAgo(3),
            eventSeq: 9,
            progress: { toolUses: 12, tokens: 41_000 },
          },
        ],
        crons: 1,
      },
      crons: [{ cronId: "c1", humanSchedule: "hourly", recurring: true, durable: false }],
    }),
  });
  const now = within(await section("Now"));
  expect(now.getByText("Shell")).toBeInTheDocument();
  expect(now.getByText("pnpm test")).toBeInTheDocument();
  expect(now.getByText("Review the diff")).toBeInTheDocument();
  expect(now.getByText("12 tool calls · 41.0k tokens")).toBeInTheDocument();
  expect(now.queryByText(/\(background\)/)).toBeNull();
  const crons = now.getByText(/Kept awake by/);
  const subagent = now.getByText("Review the diff");
  expect(subagent.compareDocumentPosition(crons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await userEvent.click(now.getAllByRole("button", { name: "Task actions" })[1] as HTMLElement);
  expect(await screen.findByRole("menuitem", { name: "View in session" })).toBeInTheDocument();
});

test("Now lists a matched and an uncertain subagent together, the bare one with its own count and start", async () => {
  const startedAt = minutesAgo(3);
  const uncertainAt = minutesAgo(1);
  setup({
    agent: agentSummary({
      background: {
        tasks: [
          {
            taskId: "s1",
            kind: "agent",
            description: "tester",
            callId: "c1",
            startedAt,
            progress: { toolUses: 4 },
          },
          {
            taskId: "s2",
            kind: "agent",
            description: "",
            callId: "c2",
            startedAt: uncertainAt,
            progress: { toolUses: 1 },
          },
        ],
        crons: 0,
      },
    }),
  });
  const now = within(await section("Now"));
  expect(now.getByText("tester")).toBeInTheDocument();
  expect(now.getByText("4 tool calls")).toBeInTheDocument();
  const bare = now.getByText("Subagent").closest("[data-task-row]") as HTMLElement;
  expect(bare).toHaveTextContent(`Subagentsince ${formatTime(uncertainAt)}1 tool call`);
  expect(now.getAllByText(/^since /)).toHaveLength(2);
});

test("Now: a pending restart names what it applies, with the full list below", async () => {
  const restartChanges = [
    "model: sonnet → opus",
    "added skill release",
    "added secret GH_TOKEN",
    "env LOG_LEVEL changed",
    "MCP server github added",
  ];
  setup({ agent: agentSummary({ restartPending: true, restartChanges }) });
  const now = within(await section("Now"));
  expect(now.getByText(/Restarts when idle to apply:/, { exact: false }).textContent).toContain(
    "model, 1 skill, 1 secret and 2 more",
  );
  for (const c of restartChanges) expect(now.getByText(c)).toBeInTheDocument();
});

test('Now: a credential-only pending restart reads "Restart pending: credential changed", waits on tasks, and offers Restart now', async () => {
  setup({
    agent: agentSummary({
      restartPending: true,
      restartWaitingOn: 1,
      restartChanges: ["credential changed"],
    }),
  });
  const now = within(await section("Now"));
  expect(now.getByText(/Restart pending:/).textContent).toContain(
    "Restart pending: credential changed (waiting on 1 background task)",
  );
  expect(now.getByRole("button", { name: /Restart now/ })).toBeInTheDocument();
  expect(now.queryByText("credential changed")).toBeNull(); // no duplicate detail line
});

test("Now: restart pending explains itself with Why", async () => {
  const plural = setup({ agent: agentSummary({ restartPending: true, restartWaitingOn: 2 }) });
  expect(within(await section("Now")).getByText(/Restarts when idle/).textContent).toContain(
    "Restarts when idle to apply changes (waiting on 2 background tasks)",
  );
  plural.unmount();
  setup({ agent: agentSummary({ restartPending: true, restartWaitingOn: 1 }) });
  const now = within(await section("Now"));
  expect(now.getByText(/Restarts when idle/).textContent).toContain(
    "(waiting on 1 background task)",
  );
  await userEvent.click(now.getByRole("button", { name: "Why does it restart?" }));
  expect(await screen.findByText(/finishes its current turn/)).toBeInTheDocument();
});

test("Now: an agent pulling its image says so", async () => {
  setup({ agent: agentSummary({ pulling: true }) });
  expect(within(await section("Now")).getByText("Pulling the image…")).toBeInTheDocument();
});

test("Now: the rate-limited detail names the credential and its reset time", async () => {
  const until = new Date(NOW.getTime() + 3_600_000);
  setup({
    agent: agentSummary({
      status: "rate_limited",
      credential: "work",
      rateLimitedUntil: until.toISOString(),
      rateLimitExact: false,
    }),
  });
  const paused = within(await section("Now")).getByText(/^Paused:/);
  expect(paused.textContent).toMatch(
    /^Paused: credential work is rate-limited, retrying at .+\. Messages wait until then\.$/,
  );
});

test("Now: an errored agent shows its last error in full", async () => {
  setup({ agent: agentSummary({ status: "errored", lastError: "It broke\nat line 2" }) });
  const now = within(await section("Now"));
  expect(now.getByText(/It broke/).textContent).toBe("It broke\nat line 2");
});

test("Now: a terminated agent shows no queued, paused or restart row (an end state)", async () => {
  mockApi({});
  setup({
    agent: agentSummary({
      status: "terminated",
      kind: "ephemeral",
      terminatedAt: minutesAgo(10),
      restartPending: true,
      rateLimitedUntil: minutesAgo(-30),
      pulling: true,
    }),
  });
  const now = await section("Now");
  expect(now.textContent).not.toMatch(/Queued|Paused|Restarts when idle|Pulling/);
});

test("Org: the manager, up to 8 reports, and All N reports to the Agents page", async () => {
  const reports = Array.from({ length: 10 }, (_, i) =>
    agentSummary({
      handle: `r${i}`,
      displayName: `Report ${i}`,
      reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
    }),
  );
  const lead = agentSummary({
    handle: "lead",
    displayName: "Lead",
    reportsTo: { kind: "agent", ref: refFor("boss"), handle: "boss" },
    reports: 10,
  });
  setup({
    agent: lead,
    seed: (qc) =>
      qc.setQueryData(
        ["agents", "exclude"],
        [lead, agentSummary({ handle: "boss", displayName: "Big Boss" }), ...reports],
      ),
  });
  const org = within(await section("Org"));
  expect(org.getByText("Reports to")).toBeInTheDocument();
  expect(org.getByRole("link", { name: /Big Boss/ })).toHaveAttribute(
    "href",
    `/agents/${refFor("boss")}/chat`,
  );
  expect(org.getAllByRole("link", { name: /^Report \d$/ })).toHaveLength(8);
  expect(org.getByRole("link", { name: "All 10 reports" })).toHaveAttribute(
    "href",
    `/agents?focus=${refFor("lead")}`,
  );
});

test("Org: no link to all reports when they all fit", async () => {
  const r = agentSummary({
    handle: "r",
    displayName: "Report",
    reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
  });
  const lead = agentSummary({ handle: "lead", reports: 1 });
  setup({ agent: lead, seed: (qc) => qc.setQueryData(["agents", "exclude"], [lead, r]) });
  const org = within(await section("Org"));
  expect(org.getByRole("link", { name: /^Report(?!s to)/ })).toBeInTheDocument();
  expect(org.queryByRole("link", { name: /All \d+ reports/ })).toBeNull();
});

test("Org leaves a session out of its list even beside a report the count says it has", async () => {
  // reports: 1 so the list is drawn: the session must be filtered out, not hidden by an empty count.
  const lead = agentSummary({ handle: "lead", reports: 1, sessionCount: 1 });
  const session = agentSummary({
    handle: "lead-pricing",
    displayName: "Lead pricing",
    kind: "session",
    reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
  });
  setup({ agent: lead, seed: (qc) => qc.setQueryData(["agents", "exclude"], [lead, session]) });
  const org = within(await section("Org"));
  expect(org.getByRole("list")).toBeInTheDocument();
  expect(org.queryAllByRole("listitem")).toHaveLength(0);
  expect(org.queryByRole("link", { name: /Lead pricing/ })).toBeNull();
});

test("a parent's Sessions section sits between Now and Org", async () => {
  mockApi({});
  // A waiting background task gives it a Now section.
  const lead = agentSummary({
    handle: "lead",
    reports: 0,
    sessionCount: 1,
    background: {
      tasks: [{ taskId: "t0", kind: "shell", description: "vite", startedAt: minutesAgo(3) }],
      crons: 0,
    },
  });
  setup({ agent: lead });
  await screen.findByRole("heading", { name: /^Sessions/ });
  const order = screen
    .getAllByRole("heading")
    .map((h) => h.textContent ?? "")
    .filter((t) => ["Now", "Org"].includes(t) || t.startsWith("Sessions"));
  expect(order).toEqual(["Now", "Sessions", "Org"]);
});

test("Org lists a report but not the session beside it", async () => {
  const lead = agentSummary({ handle: "lead", reports: 1, sessionCount: 1 });
  const r = agentSummary({
    handle: "r",
    displayName: "Report",
    reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
  });
  const session = agentSummary({
    handle: "lead-pricing",
    displayName: "Lead pricing",
    kind: "session",
    reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
  });
  setup({ agent: lead, seed: (qc) => qc.setQueryData(["agents", "exclude"], [lead, r, session]) });
  const org = within(await section("Org"));
  expect(org.getByRole("link", { name: /^Report(?!s to)/ })).toBeInTheDocument();
  expect(org.queryByRole("link", { name: /Lead pricing/ })).toBeNull();
});

test("Work: at most 5 tasks and 5 schedules, with the counts that link to the full lists", async () => {
  const api = mockApi({
    // The server's own query schema: a parameter it refuses is a 400 here too.
    "GET /api/tasks?": validQuery(taskListQuerySchema, () =>
      json({ tasks: [1, 2, 3, 4, 5].map(taskRow), nextCursor: null }),
    ),
    "GET /api/schedules?": () => json({ schedules: [1, 2, 3, 4, 5].map(scheduleRow), more: false }),
  });
  setup({ agent: agentSummary({ openTasks: 9, scheduleCount: 7 }) });
  const work = within(await section("Work"));
  expect(await work.findByText("Task number 5")).toBeInTheDocument();
  expect(work.getAllByRole("link", { name: /^T-\d/ })).toHaveLength(5);
  expect(await work.findAllByRole("button", { name: /^S-\d/ })).toHaveLength(5);
  expect(work.getByRole("link", { name: "All 9 tasks" })).toHaveAttribute(
    "href",
    `/tasks?assignee=${refFor("dev")}`,
  );
  expect(work.getByRole("link", { name: "All 7 schedules" })).toHaveAttribute(
    "href",
    `/schedules?target=${refFor("dev")}`,
  );
  await userEvent.click(work.getByRole("button", { name: "S-2" }));
  expect(getSheetState().parent).toMatchObject({ kind: "edit-schedule", key: "S-2" });
  const taskCall = api.calls.find((c) => c.url.startsWith("/api/tasks"));
  const q = new URL(taskCall?.url ?? "", "http://x").searchParams;
  expect(q.get("assignee")).toBe(refFor("dev"));
  expect(q.get("limit")).toBe("5");
  // Open and in progress is the server's default: no status parameter.
  expect(q.has("status")).toBe(false);
});

test("Work: on phones a schedule key closes the Agent details drawer at once before the sheet opens", async () => {
  mockApi({
    "GET /api/schedules?": () => json({ schedules: [1, 2].map(scheduleRow), more: false }),
  });
  act(() => closeSheet());
  let parentAtClose: unknown = "not called";
  const onClose = vi.fn(() => {
    parentAtClose = getSheetState().parent;
  });
  const { container } = setup({ agent: agentSummary({ scheduleCount: 2 }), onClose });
  const work = within(await section("Work"));
  // The phone drawer: Agent details' content carries this id and the drawer slot.
  const drawer = container.firstElementChild as HTMLElement;
  drawer.id = "agent-details";
  drawer.setAttribute("data-slot", "drawer-content");
  await userEvent.click(await work.findByRole("button", { name: "S-2" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(parentAtClose).toBeUndefined();
  expect(drawer).toHaveAttribute("data-instant");
  expect(getSheetState().parent).toMatchObject({ kind: "edit-schedule", key: "S-2" });
  act(() => closeSheet());
});

test("Work: wider than phones, a schedule key leaves Agent details open", async () => {
  mockApi({
    "GET /api/schedules?": () => json({ schedules: [1].map(scheduleRow), more: false }),
  });
  const onClose = vi.fn();
  setup({ agent: agentSummary({ scheduleCount: 1 }), onClose });
  const work = within(await section("Work"));
  await userEvent.click(await work.findByRole("button", { name: "S-1" }));
  expect(onClose).not.toHaveBeenCalled();
  expect(getSheetState().parent).toMatchObject({ kind: "edit-schedule", key: "S-1" });
  act(() => closeSheet());
});

test("Work: nothing is fetched, and no section shows, for an agent with no tasks or schedules", async () => {
  const api = mockApi({});
  setup({ agent: agentSummary({ openTasks: 0, scheduleCount: 0 }) });
  await screen.findByRole("heading", { name: "Agent details" });
  expect(screen.queryByRole("heading", { name: "Work" })).toBeNull();
  expect(
    api.calls.filter((c) => c.url.startsWith("/api/tasks") || c.url.startsWith("/api/schedules")),
  ).toEqual([]);
});

test("Usage: the 7-day estimate with a link to the usage page", async () => {
  setup({ usage: usageRow() });
  const usage = within(await section("Usage"));
  expect(usage.getByText(/\$4\.12 est\./)).toBeInTheDocument();
  expect(usage.getByRole("link", { name: /Usage/ })).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/usage`,
  );
});

test('Usage: an incomplete dollar total reads "$ est. (partial) · 7d", the qualifier after est.', async () => {
  const mixed = { ...totals, costUsd: 0.004, costComplete: false, turns: 3 };
  setup({ usage: usageRow({ own: mixed, total: mixed }) });
  const usage = within(await section("Usage"));
  expect(usage.getByText("<$0.01 est. (partial) · 7d")).toBeInTheDocument();
});

test("Usage: unknown cost shows tokens, not a dash", async () => {
  const codex = {
    ...totals,
    costUsd: null,
    costComplete: false,
    turns: 3,
    inputTokens: 1000,
    outputTokens: 200,
  };
  setup({ usage: usageRow({ own: codex, total: codex }) });
  const usage = within(await section("Usage"));
  expect(usage.getByText("1.2k tokens · 7d")).toBeInTheDocument();
  expect(usage.queryByText(/—/)).toBeNull();
});

test("Usage: still links while loading or with no turns, and shows no estimate", async () => {
  const loading = setup({ usage: undefined });
  const whileLoading = within(await section("Usage"));
  expect(whileLoading.getByRole("link", { name: /Usage/ })).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/usage`,
  );
  expect(whileLoading.queryByText(/est\./)).toBeNull();
  loading.unmount();
  const idleTotals = { ...totals, costUsd: 0, turns: 0 };
  setup({ usage: usageRow({ own: idleTotals, total: idleTotals }) });
  const noTurns = within(await section("Usage"));
  expect(noTurns.getByText("No turns in the last 7 days")).toBeInTheDocument();
  expect(noTurns.queryByText(/est\./)).toBeNull();
  expect(noTurns.getByRole("link", { name: /Usage/ })).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/usage`,
  );
});

test("Runner: credential; Unsandboxed only for a Host agent", async () => {
  const first = setup({
    agent: agentSummary({
      runner: hostRunner,
      credential: "work",
    }),
  });
  const rt = within(await section("Runner"));
  expect(rt.getByText("work")).toBeInTheDocument();
  expect(rt.getByText("Unsandboxed")).toBeInTheDocument();
  first.unmount();
  setup({
    agent: agentSummary({ runner: dockerRunner, image: { running: "node:22", next: "node:22" } }),
  });
  const docker = within(await section("Runner"));
  expect(docker.getByText("node:22")).toBeInTheDocument();
  expect(docker.queryByText("Unsandboxed")).toBeNull();
});

test("Runner: the runner row names the agent's runner, with its status and reason when it isn't ready", async () => {
  const first = setup({ agent: agentSummary({ runner: dockerRunner }) });
  const ok = within(await section("Runner"));
  expect(ok.getByText("Runner", { selector: "dt" }).nextElementSibling).toHaveTextContent(
    /^This machine \(Docker\)$/,
  );
  first.unmount();
  setup({
    agent: agentSummary({
      runner: {
        ...hostRunner,
        status: "unavailable",
        reason: "Host runners are turned off on this server.",
      },
    }),
  });
  const off = within(await section("Runner"));
  expect(off.getByText("Runner", { selector: "dt" }).nextElementSibling).toHaveTextContent(
    /^This machine \(Host\) · Unavailable$/,
  );
  expect(off.queryByText("Host runners are turned off on this server.")).toBeNull();
});

test("Runner: an agent on an unavailable runner reads the label with Unavailable, as a link to the runner", async () => {
  const reason = "Host runners are turned off on this server.";
  // The agent's own view says ready; the runners list says the runner is turned off now.
  setup({
    agent: agentSummary({ runner: hostRunner }),
    seed: (qc) =>
      qc.setQueryData(
        runnersQueryOptions.queryKey,
        runnersBody({ host: { status: "unavailable", reason } }),
      ),
  });
  const row = within(await section("Runner"));
  expect(
    await row.findByRole("link", { name: "This machine (Host) · Unavailable" }),
  ).toHaveAttribute("href", "/settings/runners/this-machine-host");
});

test("Runner: a pending move keeps the current runner, with 'moves to <new> after this turn'", async () => {
  const gpuBox = { ...dockerRunner, name: "gpu-box", label: "gpu-box" };
  const moving = {
    // The summary names agent.yaml's runner: the one it moves to.
    runner: gpuBox,
    restartChanges: ["model: sonnet → opus", "runner: this-machine-docker → gpu-box"],
  };
  const first = setup({
    agent: agentSummary({ ...moving, restartPending: true }),
    seed: (qc) =>
      qc.setQueryData(runnersQueryOptions.queryKey, {
        ...runnersBody(),
        runners: [...runnersBody().runners, runnerRow(gpuBox, { kind: "ssh" })],
      }),
  });
  expect(rowValue(await section("Runner"), "Runner")).toBe(
    "This machine (Docker) · moves to gpu-box after this turn",
  );
  first.unmount();
  // Once the restart has run, the runner is the new one, with no hint.
  setup({ agent: agentSummary({ ...moving, restartPending: false }) });
  expect(rowValue(await section("Runner"), "Runner")).toBe("gpu-box");
});

test("Runner: a spawned agent's runner says it runs on its spawner's", async () => {
  setup({ agent: agentSummary({ kind: "ephemeral", runner: dockerRunner }) });
  const rt = within(await section("Runner"));
  expect(rt.getByText("Runs on its spawner's runner.")).toBeInTheDocument();
});

test("Runner: a Host agent's Unsandboxed line is labelled by a Sandbox row", async () => {
  setup({ agent: agentSummary({ runner: hostRunner, credential: null }) });
  const rt = within(await section("Runner"));
  const dt = rt.getByText("Sandbox", { selector: "dt" });
  expect(dt.nextElementSibling).toHaveTextContent("Unsandboxed");
});

test("Org: a human manager shows their initials avatar, name and handle, not a link", async () => {
  setup({
    agent: agentSummary({ reportsTo: { kind: "human", ref: refFor("or"), handle: "or" } }),
    seed: (qc) =>
      qc.setQueryData(
        ["users"],
        [
          {
            id: "u1",
            ref: refFor("or"),
            name: "Or Levi",
            handle: "or",
            email: "or@example.com",
            createdAt: "2026-11-01T00:00:00.000Z",
            disabledAt: null,
          },
        ],
      ),
  });
  const org = await section("Org");
  expect(within(org).getByText("Or Levi")).toBeInTheDocument();
  expect(within(org).getByText("@or")).toBeInTheDocument();
  expect(org.querySelector("[data-human-avatar]")).toHaveTextContent("OL");
  // Only the "Reports to" label links (to Configure's Identity); the human isn't a link.
  expect(
    within(org)
      .getAllByRole("link")
      .map((l) => l.textContent),
  ).toEqual(["Reports to"]);
});

/** The text of a Runner section row's value. */
const rowValue = (rt: HTMLElement, label: string) =>
  within(rt)
    .getByText(label, { selector: "dt" })
    .nextElementSibling?.textContent?.replace(/\s+/g, " ")
    .trim();

const seedHarnesses = (qc: QueryClient) =>
  qc.setQueryData(harnessesQueryOptions.queryKey, harnessesBothBody.harnesses as never);

test.each([
  ["opus", "opus"],
  [null, "Claude Code default"],
])("Runner: the Model row shows %j as %s", async (model, text) => {
  setup({ agent: agentSummary({ model }), seed: seedHarnesses });
  expect(rowValue(await section("Runner"), "Model")).toBe(text);
});

test("agent details read Claude Code default for an unset model and effort of a Claude agent", async () => {
  setup({ agent: agentSummary({ model: null, effort: null }), seed: seedHarnesses });
  const rt = await section("Runner");
  expect(rowValue(rt, "Model")).toBe("Claude Code default");
  expect(rowValue(rt, "Effort")).toBe("Claude Code default");
});

test("agent details name a Codex agent's harness for an unset model and effort", async () => {
  setup({
    agent: agentSummary({ harness: "codex", model: null, effort: null }),
    seed: seedHarnesses,
  });
  const rt = await section("Runner");
  expect(rowValue(rt, "Model")).toBe("Codex default");
  expect(rowValue(rt, "Effort")).toBe("Codex default");
});

test("agent details read Unknown, muted, when the harness is not in the list", async () => {
  setup({
    agent: agentSummary({ model: null, effort: "high" }),
    seed: (qc) => qc.setQueryData(harnessesQueryOptions.queryKey, []),
  });
  const rt = await section("Runner");
  expect(rowValue(rt, "Model")).toBe("Unknown");
  expect(rowValue(rt, "Effort")).toBe("high");
});

test("Runner: a pending restart marks only the row it changes with 'after this turn'", async () => {
  setup({
    agent: agentSummary({
      model: "opus",
      effort: "high",
      restartPending: true,
      restartChanges: ["model: sonnet → opus"],
    }),
  });
  const rt = await section("Runner");
  expect(rowValue(rt, "Model")).toBe("opus · after this turn");
  expect(rowValue(rt, "Effort")).toBe("high");
});

test("Runner: no restart pending, no 'after this turn'", async () => {
  setup({
    agent: agentSummary({
      model: "opus",
      restartPending: false,
      restartChanges: ["model: sonnet → opus"],
    }),
  });
  expect(rowValue(await section("Runner"), "Model")).toBe("opus");
});

test("Runner: a Docker agent's Image row is the running image, and 'Next start' only when the config resolves to another", async () => {
  const first = setup({
    agent: agentSummary({
      runner: dockerRunner,
      image: { running: "ghcr.io/acme/dev:1", next: "ghcr.io/acme/dev:1" },
    }),
  });
  expect(rowValue(await section("Runner"), "Image")).not.toContain("Next start");
  first.unmount();
  const second = setup({
    agent: agentSummary({
      runner: dockerRunner,
      image: { running: "ghcr.io/acme/dev:1", next: "ghcr.io/acme/dev:2" },
    }),
  });
  const rt = await section("Runner");
  expect(rowValue(rt, "Image")).toContain("ghcr.io/acme/dev:1");
  expect(rowValue(rt, "Image")).toMatch(/Next start:\s*ghcr\.io\/acme\/dev:2/);
  second.unmount();
  // Nothing running: the image the next start uses is the one shown.
  setup({
    agent: agentSummary({
      runner: dockerRunner,
      image: { running: null, next: "ghcr.io/acme/dev:2" },
    }),
  });
  const idle = await section("Runner");
  expect(rowValue(idle, "Image")).toContain("ghcr.io/acme/dev:2");
  expect(rowValue(idle, "Image")).not.toContain("Next start");
});

test("Runner: the image's Copy button copies the whole reference", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  setup({
    agent: agentSummary({
      runner: dockerRunner,
      image: { running: "registry.example.com/team/some/very/long/path/dev:2026-11-25", next: "x" },
    }),
  });
  const rt = within(await section("Runner"));
  await userEvent.click(rt.getByRole("button", { name: /^Copy image / }));
  expect(writeText).toHaveBeenCalledWith(
    "registry.example.com/team/some/very/long/path/dev:2026-11-25",
  );
  expect(await rt.findByRole("button", { name: "Copied" })).toBeInTheDocument();
});

test("Runner: a Configuration row opens the agent's Configuration page", async () => {
  setup({ agent: agentSummary({ handle: "ana" }) });
  const rt = within(await section("Runner"));
  expect(rt.getByText("Configuration")).toBeInTheDocument();
  expect(rt.getByRole("link", { name: "Configure" })).toHaveAttribute(
    "href",
    `/agents/${refFor("ana")}/config`,
  );
});

test("Runner: a terminated agent has no Configuration row", async () => {
  setup({
    agent: agentSummary({ status: "terminated", terminatedAt: "2026-11-19T10:00:00.000Z" }),
  });
  const rt = within(await section("Runner"));
  expect(rt.queryByText("Configuration")).toBeNull();
  expect(rt.queryByRole("link", { name: "Configure" })).toBeNull();
});

test("Runner: a deleted credential leaves no empty row; Host runners turned off say so", async () => {
  setup({
    agent: agentSummary({ runner: hostRunner, credential: null, runnerOff: "disabled" }),
  });
  const rt = await section("Runner");
  expect(rt.textContent).not.toContain("Credential");
  expect(rt.textContent).toContain("Unsandboxed · disabled on this server");
});

test("Runner: Host runners turned off explain itself in a Why popover (distinct label, one paragraph)", async () => {
  setup({
    agent: agentSummary({ runner: hostRunner, runnerOff: "disabled", restartPending: true }),
  });
  const rt = within(await section("Runner"));
  await userEvent.click(rt.getByRole("button", { name: "Why are Host runners turned off?" }));
  const pop = await screen.findByText(/An operator has to turn on Host runners/);
  expect(pop.textContent).toBe(
    "An operator has to turn on Host runners by setting BROWNIE_ALLOW_HOST_RUNNERS=true on the server. Until then this agent can't start.",
  );
  expect(pop.tagName).toBe("P");
  expect(pop.parentElement?.children).toHaveLength(1);
  // The restart Why has its own name.
  expect(screen.getByRole("button", { name: "Why does it restart?" })).toBeInTheDocument();
});

test("Org: a spawned agent says 'Spawned by'; a human-managed agent names the human", async () => {
  const first = setup({
    agent: agentSummary({
      kind: "ephemeral",
      reportsTo: { kind: "agent", ref: refFor("lead"), handle: "lead" },
    }),
  });
  expect(within(await section("Org")).getByText("Spawned by")).toBeInTheDocument();
  first.unmount();
  setup({ agent: agentSummary({ reportsTo: { kind: "human", ref: refFor("or"), handle: "or" } }) });
  expect(within(await section("Org")).getByText("@or")).toBeInTheDocument();
});

test("Configure is a ghost link in the strip that navigates to the Configuration page, with no sheet opened", async () => {
  const { router } = setup();
  const strip = (await screen.findByRole("heading", { name: "Agent details" })).parentElement;
  const configure = within(strip as HTMLElement).getByRole("link", { name: "Configure" });
  expect(configure).toHaveAttribute("data-variant", "ghost");
  expect(configure).toHaveAttribute("href", `/agents/${refFor("dev")}/config`);
  await userEvent.click(configure);
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/config`),
  );
  expect(getSheetState().parent).toBeUndefined();
  expect(screen.queryByRole("button", { name: /Edit/ })).toBeNull();
});

test.each([
  ["a spawned agent", agentSummary({ kind: "ephemeral" })],
  ["an archived agent", agentSummary({ archivedAt: "2026-11-01T00:00:00.000Z" })],
])("Configure shows for %s too (the page is read-only there)", async (_n, agent) => {
  setup({ agent });
  await screen.findByRole("heading", { name: "Agent details" });
  const strip = screen.getByRole("heading", { name: "Agent details" }).parentElement;
  expect(within(strip as HTMLElement).getByRole("link", { name: "Configure" })).toHaveAttribute(
    "data-variant",
    "ghost",
  );
});

test("a terminated agent has no Configure, and its handle and manager rows are plain text", async () => {
  setup({
    agent: agentSummary({ status: "terminated", terminatedAt: "2026-11-01T00:00:00.000Z" }),
  });
  await screen.findByRole("heading", { name: "Agent details" });
  expect(screen.queryByRole("link", { name: "Configure" })).toBeNull();
  expect(screen.queryByRole("link", { name: "@dev" })).toBeNull();
  expect(within(await section("Org")).queryByRole("link", { name: "Reports to" })).toBeNull();
});

test("the name and manager rows link to Configure at Identity", async () => {
  const { router } = setup({
    agent: agentSummary({ reportsTo: { kind: "human", ref: refFor("or"), handle: "or" } }),
  });
  const identity = `/agents/${refFor("dev")}/config?section=identity`;
  expect(await screen.findByRole("link", { name: "@dev" })).toHaveAttribute("href", identity);
  const manager = within(await section("Org")).getByRole("link", { name: "Reports to" });
  expect(manager).toHaveAttribute("href", identity);
  await userEvent.click(manager);
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/config`);
    expect(router.state.location.search).toEqual({ section: "identity" });
  });
  expect(getSheetState().parent).toBeUndefined();
});

test("Now: a pending restart carries Restart now", async () => {
  setup({ agent: agentSummary({ restartPending: true }) });
  expect(
    within(await section("Now")).getByRole("button", { name: "Restart now" }),
  ).toBeInTheDocument();
});

test("every sr-only text is held by its own scroll box: nothing escapes to stretch the page (#210)", async () => {
  mockApi({
    "GET /api/tasks?": validQuery(taskListQuerySchema, () =>
      json({ tasks: [1, 2, 3, 4, 5].map(taskRow), nextCursor: null }),
    ),
  });
  const { container } = setup({
    agent: agentSummary({
      runner: dockerRunner,
      openTasks: 5,
      image: { running: "ghcr.io/acme/dev:1", next: "ghcr.io/acme/dev:2" },
    }),
  });
  await screen.findByText("Task number 5");
  // jsdom has no layout, so this checks the cause: an sr-only span is absolutely positioned, so its containing block is
  // its nearest positioned ancestor. Unless that ancestor is the scroll box or inside it, the span escapes the scroll
  // box at its unscrolled place and makes the document taller than the window.
  // A variant (`md:overflow-y-auto`) counts too: strip its prefixes.
  const has = (el: Element, re: RegExp) =>
    el.className.split(/\s+/).some((c) => re.test(c.split(":").pop() ?? ""));
  const SCROLL = /^overflow(-[xy])?-(auto|scroll)$/;
  const POSITIONED = /^(relative|absolute|fixed|sticky)$/;
  const srOnly = [...container.querySelectorAll(".sr-only")];
  let inScrollBox = 0;
  for (const el of srOnly) {
    let positioned: Element | null = null;
    for (let a = el.parentElement; a && a !== container; a = a.parentElement) {
      if (!positioned && has(a, POSITIONED)) positioned = a;
      if (has(a, SCROLL)) {
        expect(positioned, `sr-only "${el.textContent}" escapes its scroll box`).not.toBeNull();
        inScrollBox++;
        break;
      }
    }
  }
  // Not vacuous: the task status labels and the image refs' full text, at least, were checked inside the scroll box.
  expect(inScrollBox).toBeGreaterThan(2);
});

test.each([
  ["awake", "Awake"],
  ["sleeping", "Sleeping"],
  ["starting", "Starting…"],
  ["unreachable", "Can't reach"],
  ["unsupported", "Unavailable"],
] as const)(
  "Runner: the Browser row reads %s as %s, as text linking to the Browser view",
  async (state, word) => {
    setup({ agent: agentSummary({ handle: "ana", browser: { state } }) });
    const rt = within(await section("Runner"));
    expect(rt.getByText("Browser").tagName).toBe("DT");
    const link = rt.getByRole("link", { name: word });
    expect(link).toHaveAttribute("href", `/agents/${refFor("ana")}/browser`);
    // Text only: no dot, no colour.
    expect(link.closest("dd")?.children).toHaveLength(1);
    expect(link.childElementCount).toBe(0);
  },
);

test("Runner: the Browser setting off reads Off, linking a person to the configuration's Browser section", async () => {
  setup({
    agent: agentSummary({ handle: "ana", browser: null }),
    seed: (qc) => qc.setQueryData(sessionQueryOptions.queryKey, { user: { ref: "h_or" } } as never),
  });
  const rt = within(await section("Runner"));
  expect(rt.getByText("Browser").tagName).toBe("DT");
  expect(rt.getByRole("link", { name: "Off" })).toHaveAttribute(
    "href",
    `/agents/${refFor("ana")}/config?section=browser`,
  );
});

test("Runner: for an agent viewer, the Browser setting off reads Off as plain text", async () => {
  setup({ agent: agentSummary({ handle: "ana", browser: null }) });
  const rt = within(await section("Runner"));
  expect(rt.getByText("Off").tagName).toBe("DD");
  expect(rt.queryByRole("link", { name: "Off" })).toBeNull();
});

test("Runner: a Chief of Staff's Browser row reads Off with no link, even for its owner", async () => {
  setup({
    agent: agentSummary({ handle: "ana", browser: null, chiefOfStaff: true }),
    // The viewer is its owner: their session names it as their Chief of Staff.
    seed: (qc) =>
      qc.setQueryData(sessionQueryOptions.queryKey, {
        user: { ref: refFor("or"), chiefOfStaff: { ref: refFor("ana"), displayName: "Ana" } },
      } as never),
  });
  const rt = within(await section("Runner"));
  expect(rt.getByText("Off").tagName).toBe("DD");
  expect(rt.queryByRole("link", { name: "Off" })).toBeNull();
});

test("Runner: a terminated agent has no Browser row", async () => {
  setup({
    agent: agentSummary({
      status: "terminated",
      terminatedAt: "2026-11-19T10:00:00.000Z",
      browser: null,
    }),
  });
  const rt = within(await section("Runner"));
  expect(rt.queryByText("Browser")).toBeNull();
});

test.each([
  ["on", "On"],
  ["no_sysbox", "On · no Sysbox"],
  ["unknown", "On · couldn't check"],
  ["failed", "On · didn't start"],
  ["ignored", "On · ignored on Host runners"],
  ["no_engine", "On · no Docker Engine"],
] as const)(
  "Runner: the Docker inside row reads %s as %s, as text with no dot or link",
  async (state, word) => {
    setup({ agent: agentSummary({ handle: "ana", dockerInside: state, browser: null }) });
    const rt = within(await section("Runner"));
    expect(rt.getByText("Docker inside").tagName).toBe("DT");
    const value = rt.getByText(word);
    expect(value.tagName).toBe("DD");
    expect(value.childElementCount).toBe(0);
    expect(rt.queryByRole("link", { name: word })).toBeNull();
  },
);

test("Runner: the Docker inside setting off reads Off, linking a person to the configuration's Docker inside section", async () => {
  setup({
    agent: agentSummary({ handle: "ana", dockerInside: "off", browser: null }),
    seed: (qc) => qc.setQueryData(sessionQueryOptions.queryKey, { user: { ref: "h_or" } } as never),
  });
  const rt = within(await section("Runner"));
  const row = rt.getByText("Docker inside").nextElementSibling as HTMLElement;
  expect(within(row).getByRole("link", { name: "Off" })).toHaveAttribute(
    "href",
    `/agents/${refFor("ana")}/config?section=docker`,
  );
});

test("Runner: for an agent viewer, the Docker inside setting off reads Off as plain text", async () => {
  setup({ agent: agentSummary({ handle: "ana", dockerInside: "off", browser: null }) });
  const rt = within(await section("Runner"));
  const row = rt.getByText("Docker inside").nextElementSibling as HTMLElement;
  expect(row).toHaveTextContent(/^Off$/);
  expect(within(row).queryByRole("link")).toBeNull();
});

test("Runner: a terminated agent (no Docker inside state) has no Docker inside row", async () => {
  setup({
    agent: agentSummary({
      status: "terminated",
      terminatedAt: "2026-11-19T10:00:00.000Z",
      browser: null,
      dockerInside: null,
    }),
  });
  const rt = within(await section("Runner"));
  expect(rt.queryByText("Docker inside")).toBeNull();
});

// #358: a Docker inside change waiting for the restart says so on its row, after the running state the row reports.
const person = (qc: QueryClient) =>
  qc.setQueryData(sessionQueryOptions.queryKey, { user: { ref: "h_or" } } as never);
const rowOf = async (label: string) =>
  within(await section("Runner")).getByText(label).nextElementSibling as HTMLElement;

test.each([
  ["off", DOCKER_TURNED_ON, "Off · on after this turn"],
  ["on", DOCKER_TURNED_OFF, "On · off after this turn"],
  ["no_sysbox", DOCKER_TURNED_OFF, "On · no Sysbox · off after this turn"],
] as const)(
  "Runner: with a restart pending, Docker inside %s and %s reads %s",
  async (dockerInside, line, text) => {
    setup({
      agent: agentSummary({
        handle: "ana",
        browser: null,
        dockerInside,
        restartPending: true,
        restartChanges: [line],
      }),
      seed: person,
    });
    const row = await rowOf("Docker inside");
    expect(row).toHaveTextContent(new RegExp(`^${text}$`));
    // The hint is muted plain text after the value, never inside its link.
    const hint = within(row).getByText(text.slice(text.lastIndexOf("· ")));
    // Muted, and one unit: a narrow column wraps it after the state, never mid-hint.
    expect(hint).toHaveClass("text-muted-foreground", "whitespace-nowrap");
    expect(hint.closest("a")).toBeNull();
    if (dockerInside === "off") expect(within(row).getByRole("link")).toHaveTextContent(/^Off$/);
  },
);

test("Runner: an agent viewer sees the hint after a plain Off", async () => {
  setup({
    agent: agentSummary({
      handle: "ana",
      browser: null,
      dockerInside: "off",
      restartPending: true,
      restartChanges: [DOCKER_TURNED_ON],
    }),
  });
  const row = await rowOf("Docker inside");
  expect(row).toHaveTextContent(/^Off · on after this turn$/);
  expect(within(row).queryByRole("link")).toBeNull();
});

test.each([
  [
    "no restart pending",
    { dockerInside: "off", restartPending: false, restartChanges: [DOCKER_TURNED_ON] },
    "Off",
  ],
  [
    "another setting's change",
    { dockerInside: "off", restartPending: true, restartChanges: [BROWSER_TURNED_ON] },
    "Off",
  ],
  [
    "a Host agent",
    { dockerInside: "ignored", restartPending: true, restartChanges: [DOCKER_TURNED_ON] },
    "On · ignored on Host runners",
  ],
] as const)("Runner: %s leaves the Docker inside row without a hint", async (_, over, text) => {
  setup({
    agent: agentSummary({
      handle: "ana",
      browser: null,
      ...over,
      restartChanges: [...over.restartChanges],
    }),
    seed: person,
  });
  expect(await rowOf("Docker inside")).toHaveTextContent(
    new RegExp(`^${text.replace(/[()]/g, "\\$&")}$`),
  );
});

test("Runner: the Browser setting turned off keeps the running state until the restart, with the hint", async () => {
  setup({
    agent: agentSummary({
      handle: "ana",
      // The setting is off for the view and a takeover; the browser still runs until the restart.
      browser: null,
      browserUntilRestart: { state: "sleeping" },
      restartPending: true,
      restartChanges: [BROWSER_TURNED_OFF],
    }),
    seed: person,
  });
  const row = await rowOf("Browser");
  expect(row).toHaveTextContent(/^Sleeping · off after this turn$/);
  // Not a way into the Browser view (it says the setting is off), nor to the configuration's Off.
  expect(within(row).queryByRole("link")).toBeNull();
  expect(within(row).getByText("· off after this turn")).toHaveClass("text-muted-foreground");
});

test("Runner: the Browser setting turned on is already true on the row: no hint", async () => {
  setup({
    agent: agentSummary({
      handle: "ana",
      browser: { state: "sleeping" },
      restartPending: true,
      restartChanges: [BROWSER_TURNED_ON],
    }),
    seed: person,
  });
  expect(await rowOf("Browser")).toHaveTextContent(/^Sleeping$/);
});

const sessionAgent = (over: Parameters<typeof agentSummary>[0] = {}) =>
  agentSummary({
    handle: "of-cpo-pricing",
    ref: refFor("of-cpo-pricing"),
    displayName: "Factory CPO · pricing",
    kind: "session",
    session: {
      name: "pricing",
      firstLine: "Look at pricing",
      parentRef: refFor("of-cpo"),
      startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
      parentArchived: false,
    },
    ...over,
  });

test("Agent details on a session: Session of, Started by, Ends after 24 hours idle, Shared with @of-cpo., and Configure @of-cpo in the strip", async () => {
  const session = sessionAgent();
  const parent = agentSummary({ handle: "of-cpo", displayName: "Factory CPO" });
  mockApi({
    [`GET /api/agents/${session.ref}/session-info`]: () =>
      json({
        startedBy: { kind: "human", name: "Or" },
        startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
        startedFrom: "main",
        wasMainUntil: null,
        firstMessage: {
          id: "m1",
          body: "Look at pricing",
          at: new Date(2026, 11, 10, 14, 2).toISOString(),
        },
      }),
    "GET /api/principals": () =>
      json({
        principals: [
          {
            id: "p1",
            ref: parent.ref,
            kind: "agent",
            handle: "of-cpo",
            name: "Factory CPO",
            state: "live",
            avatar: { avatarVersion: null, color: null },
          },
        ],
      }),
  });
  setup({
    agent: session,
    seed: (qc) => qc.setQueryData(["agents", "exclude"], [session, parent]),
  });
  const org = within(await section("Org"));
  const label = org.getByText("Session of");
  // A plain label: no link to Configure, since a session has none.
  expect(label.closest("a")).toBeNull();
  expect(await org.findByRole("link", { name: /Factory CPO/ })).toBeInTheDocument();
  // The Session block sits directly under Org.
  const block = (await screen.findByRole("heading", { name: "Session" }))
    .parentElement as HTMLElement;
  expect(block.previousElementSibling).toBe((await section("Org")).closest("section"));
  expect(
    await within(block).findByText("Started by Or · 10 Dec, 14:02 · From main"),
  ).toBeInTheDocument();
  expect(within(block).getByText("Ends after 24 hours idle")).toBeInTheDocument();
  const runner = await section("Runner");
  expect(await within(runner).findByText("Shared with @of-cpo.")).toHaveClass(
    "text-muted-foreground",
  );
  // The strip's link goes to main's configuration, named for it.
  const strip = screen.getByRole("heading", { name: "Agent details" }).parentElement;
  expect(
    within(strip as HTMLElement).getByRole("link", { name: "Configure @of-cpo" }),
  ).toHaveAttribute("href", `/agents/${parent.ref}/config`);
  // The handle at the top is plain text, not a link to Configure.
  expect(screen.getByText("@of-cpo-pricing").closest("a")).toBeNull();
});

test("a session nobody started (a refused brief) has no Started by line, not an empty one", async () => {
  const session = sessionAgent();
  mockApi({
    [`GET /api/agents/${session.ref}/session-info`]: () =>
      json({
        startedBy: null,
        startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
        startedFrom: "main",
        wasMainUntil: null,
        firstMessage: null,
      }),
  });
  setup({ agent: session, seed: (qc) => qc.setQueryData(["agents", "exclude"], [session]) });
  const block = (await screen.findByRole("heading", { name: "Session" }))
    .parentElement as HTMLElement;
  await waitFor(() => expect(block.querySelectorAll("p")).toHaveLength(1));
  expect(block.querySelector("p")).toHaveTextContent("Ends after 24 hours idle");
});

test.each([
  ["handed_back", undefined, "Ended 10 Dec, 19:18 · handed back"],
  ["parent", undefined, "Ended 10 Dec, 19:18 · ended by @of-cpo"],
  ["human", "Or", "Ended 10 Dec, 19:18 · ended by Or"],
  ["idle", undefined, "Ended 10 Dec, 19:18 · ended after 24 hours idle"],
  ["with_parent", undefined, "Ended 10 Dec, 19:18 · ended with @of-cpo"],
] as const)(
  "an ended session's Session block reads how it ended (%s) in place of the idle rule",
  async (how, by, line) => {
    const live = sessionAgent();
    const session = {
      ...live,
      archivedAt: new Date(2026, 11, 10, 19, 18).toISOString(),
      session: {
        name: "pricing",
        firstLine: "Look at pricing",
        parentRef: refFor("of-cpo"),
        startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
        parentArchived: how === "with_parent",
        endedHow: how,
        ...(by ? { endedByName: by } : {}),
      },
    } satisfies AgentSummary;
    const parent = agentSummary({ handle: "of-cpo", displayName: "Factory CPO" });
    mockApi({
      [`GET /api/agents/${session.ref}/session-info`]: () =>
        json({
          startedBy: { kind: "human", name: "Or" },
          startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
          startedFrom: "main",
          wasMainUntil: null,
          firstMessage: {
            id: "m1",
            body: "Look at pricing",
            at: new Date(2026, 11, 10, 14, 2).toISOString(),
          },
        }),
    });
    setup({ agent: session, seed: (qc) => qc.setQueryData(["agents", "exclude"], [parent]) });
    const block = (await screen.findByRole("heading", { name: "Session" }))
      .parentElement as HTMLElement;
    expect(await within(block).findByText(line)).toBeInTheDocument();
    expect(block).not.toHaveTextContent("Ends after 24 hours idle");
  },
);

test("an ex-main's panel says Was @of-cpo's main until 10 Dec. in place of Started by, and only when it ended, never 'ended by' someone", async () => {
  const live = sessionAgent();
  const session = {
    ...live,
    archivedAt: new Date(2026, 11, 10, 19, 18).toISOString(),
    session: {
      name: null,
      firstLine: "",
      parentRef: refFor("of-cpo"),
      startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
      parentArchived: false,
      wasMainUntil: new Date(2026, 11, 10, 19, 18).toISOString(),
      endedHow: "human",
      endedByName: "Or",
    },
  } satisfies AgentSummary;
  mockApi({
    [`GET /api/agents/${session.ref}/session-info`]: () =>
      json({
        startedBy: null,
        startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
        startedFrom: null,
        wasMainUntil: new Date(2026, 11, 10, 19, 18).toISOString(),
        firstMessage: null,
      }),
  });
  setup({
    agent: session,
    seed: (qc) => qc.setQueryData(["agents", "exclude"], [agentSummary({ handle: "of-cpo" })]),
  });
  const block = (await screen.findByRole("heading", { name: "Session" }))
    .parentElement as HTMLElement;
  expect(await within(block).findByText("Ended 10 Dec, 19:18")).toBeInTheDocument();
  expect(within(block).getByText("Was @of-cpo's main until 10 Dec.")).toBeInTheDocument();
  expect(block).not.toHaveTextContent("Started by");
  expect(block).not.toHaveTextContent("ended by");
  expect(block).not.toHaveTextContent("Ends after 24 hours idle");
});

test("a session's panel says From main or Empty, and links to All sessions", async () => {
  const session = sessionAgent();
  const parent = agentSummary({ handle: "of-cpo", displayName: "Factory CPO", sessionCount: 4 });
  const info = (from: "main" | "empty") => ({
    startedBy: { kind: "human", name: "Or" },
    startedAt: new Date(2026, 11, 10, 14, 2).toISOString(),
    startedFrom: from,
    wasMainUntil: null,
    firstMessage: null,
  });
  for (const [from, label] of [
    ["main", "From main"],
    ["empty", "Empty"],
  ] as const) {
    mockApi({ [`GET /api/agents/${session.ref}/session-info`]: () => json(info(from)) });
    const view = setup({
      agent: session,
      seed: (qc) => qc.setQueryData(["agents", "exclude"], [session, parent]),
    });
    const block = (await screen.findByRole("heading", { name: "Session" }))
      .parentElement as HTMLElement;
    expect(
      await within(block).findByText(`Started by Or · 10 Dec, 14:02 · ${label}`),
    ).toBeVisible();
    expect(within(block).getByRole("link", { name: "All sessions · 4" })).toHaveAttribute(
      "href",
      `/agents/${parent.ref}/sessions`,
    );
    view.unmount();
  }
});

test("Agent details on a persistent agent keeps Configure and has no Session block", async () => {
  setup();
  await screen.findByRole("heading", { name: "Agent details" });
  expect(screen.getAllByRole("link", { name: "Configure" }).length).toBeGreaterThan(0);
  expect(screen.queryByRole("heading", { name: "Session" })).toBeNull();
});

test("the strip shows no Configure link on an ended session, as the menu shows none", async () => {
  const session = sessionAgent({ archivedAt: "2026-12-11T00:00:00.000Z" });
  const parent = agentSummary({ handle: "of-cpo", displayName: "Factory CPO" });
  setup({
    agent: session,
    seed: (qc) => qc.setQueryData(["agents", "exclude"], [session, parent]),
  });
  const strip = (await screen.findByRole("heading", { name: "Agent details" })).parentElement;
  expect(within(strip as HTMLElement).queryByRole("link", { name: /Configure/ })).toBeNull();
});

const GPU_BOX = { ...dockerRunner, name: "gpu-box", label: "gpu-box" };
const seedGpuBox = (status: "ready" | "unreachable") => (qc: QueryClient) =>
  qc.setQueryData(runnersQueryOptions.queryKey, {
    ...runnersBody(),
    runners: [...runnersBody().runners, runnerRow({ ...GPU_BOX, status }, { kind: "ssh" })],
  });

test("an agent on an unreachable runner says so and links to the runner page", async () => {
  setup({
    agent: agentSummary({
      status: "errored",
      lastError: "gpu-box is unreachable",
      runner: { ...GPU_BOX, status: "unreachable", reason: "Can't connect." },
    }),
    seed: seedGpuBox("unreachable"),
  });
  const now = within(await section("Now"));
  expect(now.getByText(wholeText("gpu-box is unreachable"))).toBeInTheDocument();
  expect(now.getByRole("link", { name: "Open runner" })).toHaveAttribute(
    "href",
    "/settings/runners/gpu-box",
  );
  const row = within(await section("Runner"));
  expect(row.getByRole("link", { name: "gpu-box · Unreachable" })).toHaveAttribute(
    "href",
    "/settings/runners/gpu-box",
  );
  expect(row.queryByText("Can't connect.")).toBeNull();
});

test("an unavailable runner's notice is its reason, with the runner link", async () => {
  const reason = "Host runners are turned off on this server.";
  setup({
    agent: agentSummary({
      status: "errored",
      lastError: reason,
      runner: { ...hostRunner, status: "unavailable", reason },
    }),
    seed: (qc) =>
      qc.setQueryData(
        runnersQueryOptions.queryKey,
        runnersBody({ host: { status: "unavailable", reason } }),
      ),
  });
  const now = within(await section("Now"));
  expect(now.getByText(reason)).toBeInTheDocument();
  expect(now.getByRole("link", { name: "Open runner" })).toHaveAttribute(
    "href",
    "/settings/runners/this-machine-host",
  );
});

test("once the runner is Ready the runner notice goes and the errored state offers Wake", async () => {
  setup({
    agent: agentSummary({
      status: "errored",
      lastError: "gpu-box is unreachable",
      runner: { ...GPU_BOX, status: "unreachable" },
    }),
    seed: seedGpuBox("ready"),
  });
  const now = within(await section("Now"));
  expect(now.getByText("gpu-box is unreachable")).toBeInTheDocument();
  expect(now.queryByRole("link", { name: "Open runner" })).toBeNull();
});

test("a pending move is a neutral state, not Errored, and survives a copy change", async () => {
  // The server's explicit field, not its words: no lastError carries the move.
  setup({
    agent: agentSummary({
      status: "hibernated",
      pendingMove: { to: "gpu-box", from: "This machine (Docker)" },
      runner: { ...GPU_BOX, status: "ready" },
    }),
    seed: seedGpuBox("ready"),
  });
  const nowSection = await section("Now");
  expect(nowSection).toHaveTextContent("Moves to gpu-box once its other sessions stop.");
  expect(within(nowSection).queryByRole("link", { name: "Open runner" })).toBeNull();
  // Now already says it waits for the other sessions: the row names only where it runs, with no turn hint.
  expect(rowValue(await section("Runner"), "Runner")).toBe("This machine (Docker)");
});
