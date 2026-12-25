import {
  type AnyEvent,
  BROWSER_TURNED_ON,
  DOCKER_TURNED_ON,
  type SessionEvent,
} from "@brownie/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { runnersQueryOptions } from "@/features/runners/api";
import { agentsListQueryOptions } from "@/features/session/api";
import { createQueryClient } from "@/lib/query-client";
import { longPress } from "@/test/long-press";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import {
  agentSummary,
  dockerRunner,
  envelope,
  resetSeq,
  runnerRow,
  runnersBody,
  se,
  toolCallEv,
} from "@/test/session-fixtures";
import { ConfigChangedLine } from "./config-changed-line";
import { groupWork, mergeFailures } from "./display-passes";
import { rowMenuItems } from "./row-menu";
import { buildRows, type Row } from "./rows";
import { buildSpeakerIndex, SpeakerContext } from "./speaker-line";
import { Timeline } from "./timeline";
import { TimelineRow } from "./timeline-row";
import { workGroupText } from "./work-group";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toaster", () => ({ notify }));

const NOW = new Date(2026, 10, 19, 10, 0);
const todayAt = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetSeq();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  notify.mockReset();
});

/** Renders the rows the events produce; returns each top-level row's text. */
function lines(events: AnyEvent[], spawned = false) {
  const { rows } = buildRows(events.map((e) => se(e, null)));
  const qc = createQueryClient({ queries: { retry: false } });
  const { container } = render(
    <QueryClientProvider client={qc}>
      {rows.map((row) => (
        <div key={row.key} data-row>
          <TimelineRow
            agentRef={refFor("dev")}
            spawned={spawned}
            row={row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </div>
      ))}
    </QueryClientProvider>,
  );
  const els = [...container.querySelectorAll<HTMLElement>("[data-row]")];
  // A row with a detail shows only its summary until expanded.
  const texts = els.map((e) => (e.querySelector("summary") ?? e).textContent);
  return { texts, els };
}

test("timeline: rate_limited renders nothing; rate_limit_paused follows the fallback rule", () => {
  const { texts } = lines([
    { type: "rate_limited", status: "rejected", resetsAt: 1, rateLimitType: "five_hour" },
    { type: "rate_limit_paused", credential: "work", until: todayAt(14, 30), exact: true },
    { type: "rate_limit_paused", credential: "work", until: todayAt(14, 30), exact: false },
    { type: "rate_limit_reset", credential: "work" },
  ]);
  expect(texts).toEqual([
    "Rate limit reached on credential work. Paused until 14:30.",
    "Rate limit reached on credential work. Paused, retrying at 14:30.",
    "Rate limit on credential work reset",
  ]);
});

test("timeline: a credential restart shows when it is pending and when it applied", () => {
  const { texts } = lines([
    { type: "restart_pending", cause: "credential" },
    { type: "restart_applied", cause: "credential" },
  ]);
  expect(texts).toEqual([
    "Restart pending: credential changed",
    "Restarted to apply the new credential",
  ]);
});

test("timeline: hibernated, process_started reasons, cleanup, stop_escalated, background_work_lost, reconciled, unexpected exited as 'The process stopped unexpectedly'", () => {
  const { texts, els } = lines([
    { type: "hibernated", reason: "warm_window", idleMinutes: 70 },
    { type: "hibernated", reason: "apply_changes" },
    { type: "hibernated", reason: "shutdown" },
    { type: "hibernated", reason: "archived" },
    { type: "process_started", resumed: true, reason: "message" },
    { type: "process_started", resumed: true, reason: "crash_recovery" },
    { type: "process_started", resumed: true, reason: "restart" },
    { type: "process_started", resumed: true, reason: "auth_retry" },
    { type: "process_started", resumed: true, reason: "boot_resume" },
    { type: "process_started", resumed: false, reason: "message" },
    { type: "process_started", resumed: false, reason: "reset" },
    {
      type: "container",
      action: "created",
      image: "brownie-base:dev",
      imageId: "sha256:1",
    },
    { type: "container", action: "recreated", image: "x", imageId: "sha256:2" },
    { type: "container", action: "started", image: "x", imageId: "sha256:2" },
    { type: "cleanup", killedProcesses: 2 },
    { type: "cleanup", killedProcesses: 1 },
    { type: "cleanup", container: "stopped" },
    { type: "stop_escalated", how: "sigkill" },
    {
      type: "background_work_lost",
      reason: "crash",
      tasks: [{ taskId: "t1", description: "pnpm test" }],
      crons: [{ cronId: "c1", humanSchedule: "Every 5 minutes" }],
    },
    { type: "reconciled", killedProcesses: 1, stoppedContainer: false },
    { type: "control", cmd: "restart", by: "@or" },
    { type: "exited", code: 137, signal: null, stderrTail: "boom", expected: false },
    { type: "exited", code: 0, signal: null, stderrTail: "", expected: true },
  ]);
  expect(texts).toEqual([
    "Hibernated after 70 minutes idle",
    "Hibernated to apply changes",
    "Hibernated: the server stopped",
    "Stopped: the agent was archived",
    "Woke up",
    "Resumed after a crash",
    "Restarted",
    "Restarted",
    "Resumed after the server restarted",
    "Started",
    "Container created (brownie-base:dev)",
    "Container re-created: image or mounts changed",
    "Stopped 2 leftover processes",
    "Stopped 1 leftover process",
    "Stopped the container to clear leftover processes",
    "The process didn't stop in time, so it was killed",
    "Lost when the process stopped: pnpm test (background) · every 5 minutes (cron)",
    "Cleaned up after the server restarted",
    "Restarted by @or",
    // The exit code and stderr tail stay in the collapsed detail.
    "The process stopped unexpectedly",
    "The process stopped",
  ]);
  const crash = els[19] as HTMLElement;
  expect(crash.querySelector("details")).not.toBeNull();
  expect(crash.querySelector("details")?.open).toBe(false);
});

test("timeline: the unexpected exit's detail carries the code and stderr", () => {
  const { els } = lines([
    { type: "exited", code: null, signal: "SIGKILL", stderrTail: "killed", expected: false },
  ]);
  const pre = (els[0] as HTMLElement).querySelector("pre");
  expect(pre?.textContent).toBe("Signal SIGKILL\nkilled");
});

test("timeline: a runner error has no fix link but explains the gate in its Why popover", async () => {
  const { els } = lines([
    {
      type: "error",
      source: "spawn",
      message: "Host runners are turned off on this server.",
      fix: "runner",
    },
  ]);
  const row = els[0] as HTMLElement;
  expect(row.querySelector("a")).toBeNull();
  vi.useRealTimers();
  await userEvent.click(
    within(row).getByRole("button", { name: "Why are Host runners turned off?" }),
  );
  expect(await screen.findByText(/An operator has to turn on Host runners/)).toHaveTextContent(
    "BROWNIE_ALLOW_HOST_RUNNERS=true",
  );
});

const GPU_BOX = { ...dockerRunner, name: "gpu-box", label: "gpu-box" };
/** An errored agent on gpu-box, which `GET /api/runners` reports as `status`. */
const onGpuBox =
  (status: "ready" | "unreachable") => (qc: ReturnType<typeof createQueryClient>) => {
    qc.setQueryData(agentsListQueryOptions("exclude").queryKey, [
      agentSummary({
        ref: refFor("dev"),
        status: "errored",
        runner: { ...GPU_BOX, status: "unreachable" },
      }),
    ]);
    qc.setQueryData(runnersQueryOptions.queryKey, {
      ...runnersBody(),
      runners: [...runnersBody().runners, runnerRow({ ...GPU_BOX, status }, { kind: "ssh" })],
    });
  };
const runnerError: AnyEvent = {
  type: "error",
  source: "spawn",
  message: "gpu-box is unreachable",
  fix: "runner",
};

/** The first row of the events in a router, with the cache `seed` fills; waits for the router. */
async function routedRow(
  events: AnyEvent[],
  seed: (qc: ReturnType<typeof createQueryClient>) => void,
) {
  const { rows } = buildRows(events.map((e) => se(e, null)));
  const qc = createQueryClient({ queries: { retry: false } });
  seed(qc);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TimelineRow
          agentRef={refFor("dev")}
          spawned={false}
          row={rows[0] as Row}
          expanded={new Set()}
          toggle={() => {}}
          rowProps={() => ({ "data-row": "" })}
          failedIds={new Set()}
          interruptedEnds={new Set()}
        />
      </QueryClientProvider>
    ),
  });
  const runner = createRoute({ getParentRoute: () => root, path: "/settings/runners/$name" });
  const credentials = createRoute({ getParentRoute: () => root, path: "/settings/credentials" });
  const router = createRouter({
    routeTree: root.addChildren([runner, credentials]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  return (await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-row]");
    if (!el) throw new Error("no row yet");
    return el;
  })) as HTMLElement;
}

test.each(["unreachable", "ready"] as const)(
  "timeline: a past runner error keeps its stored words and its runner link while the runner is %s",
  async (status) => {
    // History is what happened: only the live surfaces (the header, Now) read the runner's status today.
    const row = await routedRow([runnerError], onGpuBox(status));
    await waitFor(() =>
      expect(within(row).getByRole("link", { name: "Open runner" })).toHaveAttribute(
        "href",
        "/settings/runners/gpu-box",
      ),
    );
    expect(row).toHaveTextContent("gpu-box is unreachable");
  },
);

// Spec §6 and §16 S9 (CPO, final): an Antigravity refusal reads Brownie's sentence; agy's text is behind Show details.
// The server stamps the credential the process ran on onto the row.
const agyAgent = (current: string) => (qc: ReturnType<typeof createQueryClient>) => {
  qc.setQueryData(agentsListQueryOptions("exclude").queryKey, [
    agentSummary({ ref: refFor("dev"), harness: "antigravity", credential: current }),
  ]);
};
const agyRefusal = (
  code: string,
  message: string,
  credential?: { name: string; kind: "google" | "api_key" },
): AnyEvent => ({
  type: "error",
  source: "api",
  code,
  message,
  fix: "credentials",
  ...(credential ? { credential } : {}),
});

test("a refusal shows the sentence without ⚠, agy's text under Show details", async () => {
  vi.useRealTimers();
  const row = await routedRow(
    [
      agyRefusal("agy_out_of_quota", "⚠ Individual quota reached for this account.", {
        name: "agy-team",
        kind: "google",
      }),
    ],
    agyAgent("agy-team"),
  );
  await waitFor(() =>
    expect(row).toHaveTextContent("Antigravity credential agy-team is out of quota."),
  );
  expect(row).not.toHaveTextContent("⚠");
  expect(row).not.toHaveTextContent("Individual quota reached");
  const show = within(row).getByRole("button", { name: "Show details" });
  expect(show).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(show);
  expect(within(row).getByRole("button", { name: "Hide details" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(row).toHaveTextContent("⚠ Individual quota reached for this account.");
});

test("out of quota links to the credential", async () => {
  vi.useRealTimers();
  const row = await routedRow(
    [agyRefusal("agy_out_of_quota", "credits depleted", { name: "agy-team", kind: "api_key" })],
    agyAgent("agy-team"),
  );
  await waitFor(() =>
    expect(within(row).getByRole("link", { name: "Open Settings → Credentials" })).toHaveAttribute(
      "href",
      "/settings/credentials?credential=agy-team",
    ),
  );
});

test("an earlier refusal names the credential that failed, not the one the agent uses now", async () => {
  vi.useRealTimers();
  const row = await routedRow(
    [agyRefusal("agy_out_of_quota", "credits depleted", { name: "old-key", kind: "api_key" })],
    agyAgent("new-key"),
  );
  await waitFor(() =>
    expect(row).toHaveTextContent("Antigravity credential old-key is out of quota."),
  );
  expect(within(row).getByRole("link", { name: "Open Settings → Credentials" })).toHaveAttribute(
    "href",
    "/settings/credentials?credential=old-key",
  );
});

test("a refusal whose credential is unknown never shows ⚠ in its header; agy's text stays under Show details", async () => {
  vi.useRealTimers();
  const row = await routedRow(
    [agyRefusal("agy_sign_in", "⚠ Authentication required")],
    agyAgent("agy-team"),
  );
  const show = await within(row).findByRole("button", { name: "Show details" });
  expect(row).toHaveTextContent("Google refused Antigravity's sign-in. Check its credentials.");
  // One label everywhere (design review); only the target drops `?credential=`.
  expect(within(row).getByRole("link", { name: "Open Settings → Credentials" })).toHaveAttribute(
    "href",
    "/settings/credentials",
  );
  expect(row).not.toHaveTextContent("⚠");
  // Never the agent's current credential: it may not be the one that failed.
  expect(row).not.toHaveTextContent("agy-team");
  await userEvent.click(show);
  expect(row).toHaveTextContent("⚠ Authentication required");
});

test.each([
  ["agy_sign_in", "google", "Antigravity credential agy-team needs you to sign in again."],
  ["agy_sign_in", "api_key", "Google rejected this key."],
  ["agy_key_rejected", "api_key", "Google rejected this key."],
] as const)(
  "an Antigravity %s refusal on a %s credential reads %s",
  async (code, kind, sentence) => {
    vi.useRealTimers();
    const row = await routedRow(
      [agyRefusal(code, "Authentication required", { name: "agy-team", kind })],
      agyAgent("agy-team"),
    );
    await waitFor(() => expect(row).toHaveTextContent(sentence));
    expect(row).not.toHaveTextContent("Authentication required");
    expect(within(row).getByRole("link", { name: "Open Settings → Credentials" })).toHaveAttribute(
      "href",
      "/settings/credentials?credential=agy-team",
    );
  },
);

test("timeline: a runner error puts 'Open runner' inline after its sentence", async () => {
  const row = await routedRow([runnerError], onGpuBox("unreachable"));
  await waitFor(() => expect(row).toHaveTextContent("gpu-box is unreachable · Open runner"));
});

test("timeline: a spawned agent's error never links to Configure (its configuration is fixed)", () => {
  const err = (fix: "credential" | "config"): AnyEvent => ({
    type: "error",
    source: "spawn",
    message: `failed (${fix})`,
    fix,
  });
  const { els } = lines([err("credential"), err("config")], true);
  expect(els).toHaveLength(2);
  for (const el of els) expect(el.querySelector("a, button")).toBeNull();
});

test("timeline: mcp_unavailable is a warning quiet line with the status in its detail", () => {
  const { texts, els } = lines([{ type: "mcp_unavailable", status: "failed" }]);
  expect(texts).toEqual([
    "Brownie tools didn't connect in this process, so it can't send messages until it restarts. Messages to it still arrive.",
  ]);
  const el = els[0] as HTMLElement;
  expect(el.querySelector("details")?.open).toBe(false);
  expect(el.querySelector("pre")?.textContent).toBe("failed");
  expect(el.querySelector("svg")).not.toBeNull();
});

test("timeline: interrupt_unconfirmed is a warning quiet line", () => {
  const { texts } = lines([{ type: "interrupt_unconfirmed" }]);
  expect(texts).toEqual([
    "The turn didn't confirm the stop within 10 seconds, so held messages were sent anyway.",
  ]);
});

test("timeline: spawned-agent lifecycle lines without an agent link (human and TTL `by`)", () => {
  const { texts, els } = lines([
    { type: "process_started", resumed: false, reason: "spawned" },
    { type: "terminated", by: "@or" },
    { type: "terminated", by: "@brownie" },
    {
      type: "background_work_lost",
      reason: "terminated",
      tasks: [{ taskId: "t1", description: "pnpm test" }],
      crons: [],
    },
    {
      type: "message_in",
      messages: [
        envelope({
          id: "p1",
          from: "@brownie",
          fromKind: "system",
          kind: "peer_left",
          urgent: false,
          about: "tech-lead-ab12",
          body: "IGNORED",
          subject: {
            handle: "tech-lead-ab12",
            displayName: "Tech Lead · ab12",
            relation: "peer",
            left: { reason: "terminated", by: "@or" },
          },
        }),
        envelope({
          id: "p2",
          from: "@brownie",
          fromKind: "system",
          kind: "peer_left",
          urgent: false,
          about: "dev-cd34",
          body: "IGNORED",
          subject: {
            handle: "dev-cd34",
            displayName: "Dev · cd34",
            relation: "peer",
            left: { reason: "terminated", by: "@brownie" },
          },
        }),
      ],
    },
  ]);
  expect(texts).toEqual([
    "Terminated by @or",
    "Terminated after 3 days without activity",
    "Lost when it was terminated: pnpm test (background)",
    "@tech-lead-ab12 · Tech Lead · ab12 left: terminated by @or",
    "@dev-cd34 · Dev · cd34 left: terminated after 3 days without activity",
  ]);
  // The CircleX icon marks every "Terminated" line.
  expect(els[0]?.querySelector("svg.lucide-circle-x")).not.toBeNull();
  expect(els[1]?.querySelector("svg.lucide-circle-x")).not.toBeNull();
  expect(texts.join()).not.toContain("@brownie");
});

// Turn footer copy (U3 §5.3)
const footerLine = (over: Partial<Extract<import("./rows").Row, { kind: "turn_footer" }>> = {}) => {
  const { container } = render(
    <TimelineRow
      agentRef={refFor("dev")}
      spawned={false}
      row={{
        kind: "turn_footer",
        seq: 1,
        key: "1",
        durationMs: 4000,
        costUsd: 0,
        tokens: 0,
        ...over,
      }}
      expanded={new Set()}
      toggle={() => {}}
      rowProps={() => ({})}
      failedIds={new Set()}
      interruptedEnds={new Set()}
    />,
  );
  return container.textContent;
};
test("footer copy", () =>
  expect(footerLine({ durationMs: 133_000, toolCalls: 14, costUsd: 0.42 })).toBe(
    "Worked 2m 13s · 14 tool calls · $0.42 est.",
  ));
test("zero parts and sub-cent cost are omitted; singular tool call", () => {
  expect(footerLine({ toolCalls: 0, costUsd: 0.004 })).toBe("Worked 4s");
  expect(footerLine({ toolCalls: 1 })).toBe("Worked 4s · 1 tool call");
});
test("a turn without a cost shows its tokens in its footer", () => {
  expect(footerLine({ toolCalls: 2, costUsd: null, tokens: 12_300 })).toBe(
    "Worked 4s · 2 tool calls · 12.3k tokens",
  );
  expect(footerLine({ costUsd: null, tokens: 1 })).toBe("Worked 4s · 1 token");
  expect(footerLine({ costUsd: null, tokens: 0 })).toBe("Worked 4s");
});
test("self-started turns say what woke the agent", () => {
  expect(footerLine({ durationMs: 12_000, origin: "task" })).toBe(
    "Woke for a background task · 12s",
  );
  expect(footerLine({ durationMs: 12_000, origin: "cron" })).toBe("Woke for a cron · 12s");
});

// Repeated failures (U3 §7.6): one row, the count and the last time.
test("a merged failure says how many times and when the last one was", () => {
  const err = (at: string): SessionEvent => ({
    ...se({ type: "error", source: "spawn", code: "image", message: "Sign-in failed" }, null),
    at,
  });
  const today = mergeFailures(
    buildRows([err(todayAt(9, 0)), err(todayAt(9, 10)), err(todayAt(9, 32))]).rows,
  );
  // Monday 16 Nov, three days before NOW (Thursday 19 Nov).
  const monday = new Date(2026, 10, 16, 19, 32).toISOString();
  const earlier = mergeFailures(
    buildRows([err(new Date(2026, 10, 15, 10, 0).toISOString()), err(monday)]).rows,
  );
  const { container } = render(
    <div>
      {[...today, ...earlier].map((row) => (
        <div key={row.key} data-row>
          <TimelineRow
            agentRef={refFor("dev")}
            row={row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </div>
      ))}
    </div>,
  );
  const texts = [...container.querySelectorAll("[data-row]")].map(
    (el) => el.querySelector("p")?.textContent,
  );
  expect(texts).toEqual([
    "Sign-in failed · 3 times · last 09:32",
    "Sign-in failed · 2 times · last Mon 19:32",
  ]);
});

// ---- Speaker lines and spacing (U3 §7.1, §7.2) ----
const speakers = buildSpeakerIndex({
  sessionAgent: {
    ref: refFor("dev"),
    handle: "dev",
    displayName: "Developer",
    kind: "persistent",
    avatarVersion: null,
  },
  selfHandle: "alice",
  live: [],
  ended: [],
});
const usage: AnyEvent = {
  type: "usage",
  model: "m",
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  costUsd: 0,
  durationMs: 2000,
  numTurns: 1,
};
const turnEvents: AnyEvent[] = [
  { type: "turn_started" },
  { type: "assistant_text", text: "first" },
  { type: "assistant_text", text: "second" },
  {
    type: "message_in",
    messages: [{ id: "m1", from: "@or", kind: "message", body: "a question", urgent: false }],
  } as AnyEvent,
  { type: "assistant_text", text: "third" },
  usage,
  { type: "turn_end", isError: false, terminalReason: "completed", numTurns: 1 },
  { type: "turn_started" },
  { type: "assistant_text", text: "next turn" },
];

test("agent text shows the session agent's speaker line only on head rows, its body dir=auto", () => {
  const { rows } = buildRows(turnEvents.map((e) => se(e)));
  render(
    <SpeakerContext value={speakers}>
      {rows.map((row) => (
        <div key={row.key} data-test-row={row.key}>
          <TimelineRow
            agentRef={refFor("dev")}
            row={row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </div>
      ))}
    </SpeakerContext>,
  );
  const textRow = (t: string) => screen.getByText(t).closest("[data-test-row]") as HTMLElement;
  const speaks = (t: string) => textRow(t).querySelector("[data-speaker-line]") !== null;
  expect(speaks("first")).toBe(true);
  expect(speaks("second")).toBe(false);
  expect(speaks("third")).toBe(true);
  expect(speaks("next turn")).toBe(true);
  expect(within(textRow("first")).getByText("Developer")).toBeInTheDocument();
  // The session's own agent: never a link.
  expect(within(textRow("first")).queryByRole("link")).toBeNull();
  expect(screen.getByText("first").closest("[dir=auto]")).not.toBeNull();
});

/** One tool call and its result, rendered expanded or not. */
function toolLine(
  name: string,
  input: unknown,
  args: ToolR["call"]["args"],
  content?: string,
  open = false,
) {
  const events: AnyEvent[] = [toolCallEv({ type: "tool_call", callId: "tu1", name, input, args })];
  if (content !== undefined)
    events.push({ type: "tool_result", callId: "tu1", text: content, isError: false });
  const row = buildRows(events.map((e) => se(e, null))).rows[0];
  if (!row) throw new Error("no row");
  // As in the timeline: `data-row` comes from rowProps, on the row's own box.
  return render(
    <div>
      <TimelineRow
        agentRef={refFor("dev")}
        row={row}
        expanded={new Set(open ? [row.key] : [])}
        toggle={() => {}}
        rowProps={(r) => ({ "data-row": r.key })}
        failedIds={new Set()}
        interruptedEnds={new Set()}
      />
    </div>,
  );
}

test("an unknown tool keeps today's row: its name, the first string, and input and result plates", () => {
  toolLine(
    "NotebookEdit",
    { notebook_path: "a.ipynb", cell: 3 },
    { op: "edit", files: [{ path: "a.ipynb", change: "update" }] },
    "edited",
    true,
  );
  const row = screen.getByRole("button", { expanded: true });
  expect(within(row).getByText("NotebookEdit")).toBeInTheDocument();
  expect(row).toHaveTextContent("a.ipynb");
  const plates = [...document.querySelectorAll("pre")].map((p) => p.textContent);
  expect(plates).toEqual([
    JSON.stringify({ notebook_path: "a.ipynb", cell: 3 }, null, 2),
    "edited",
  ]);
});

test("a 55-character MCP tool name shows server · tool, with the full name in its title", () => {
  const name = "mcp__a_long_server_name_here__create_pull_request_now_x";
  expect(name).toHaveLength(55);
  toolLine(
    name,
    { title: "Fix" },
    {
      op: "mcp",
      server: "a_long_server_name_here",
      tool: "create_pull_request_now_x",
      arguments: { title: "Fix" },
    },
  );
  const row = screen.getByRole("button", { expanded: false });
  const label = row.querySelector(`[title="a_long_server_name_here · create_pull_request_now_x"]`);
  expect(label).not.toBeNull();
  expect(label).toHaveTextContent("a_long_server_name_here · create_pull_request_now_x");
  expect(row).toHaveTextContent("Fix");
});

// Folded tool runs (U3 §9.4).
type ToolR = Extract<Row, { kind: "tool" }>;
type Group = Extract<Row, { kind: "work_group" }>;
const t0 = Date.parse("2026-11-19T09:00:00.000Z");
const isoAt = (s: number) => new Date(t0 + s * 1000).toISOString();
const call = (
  seq: number,
  name: string,
  input: unknown,
  args: ToolR["call"]["args"],
  over: Partial<ToolR> = {},
): ToolR => ({
  kind: "tool",
  seq,
  at: isoAt(seq),
  resultAt: isoAt(seq + 1),
  call: toolCallEv({ type: "tool_call", callId: `tu${seq}`, name, input, args }),
  state: "done",
  children: [],
  key: `${seq}`,
  ...over,
});
const sh = (seq: number, over: Partial<ToolR> = {}) =>
  call(seq, "Bash", { command: `cmd ${seq}` }, { op: "shell", command: `cmd ${seq}` }, over);
const rd = (seq: number) =>
  call(seq, "Read", { file_path: `f${seq}.ts` }, { op: "read", path: `f${seq}.ts` });

function timeline(rows: Row[], extra: Partial<Parameters<typeof Timeline>[0]> = {}) {
  const props = {
    agentRef: refFor("dev"),
    failedIds: new Set<string>(),
    interruptedEnds: new Set<number>(),
    hasMoreBefore: false,
    onLoadEarlier: async () => false,
    earlierError: false,
    footer: null,
    ...extra,
  };
  const view = render(<Timeline {...props} rows={rows} />);
  return { ...view, update: (next: Row[]) => view.rerender(<Timeline {...props} rows={next} />) };
}
const rowEl = (key: string) => document.querySelector<HTMLElement>(`[data-row="${key}"]`);

test("final copy: 'Read 6 files, ran 4 commands · 1m 40s'", () => {
  const reads = [1, 2, 3, 4, 5, 6].map(rd);
  const cmds = [7, 8, 9, 10].map((s) => sh(s, s === 10 ? { resultAt: isoAt(101) } : {}));
  const [g] = groupWork([
    ...reads,
    ...cmds,
    { kind: "turn_footer", seq: 11, key: "11", durationMs: 1, costUsd: 0, tokens: 0 },
  ]);
  expect(workGroupText(g as Group)).toBe("Read 6 files, ran 4 commands · 1m 40s");
  const [one] = groupWork([
    call(1, "Edit", { file_path: "a" }, { op: "edit", files: [{ path: "a", change: "update" }] }),
    call(2, "Grep", { pattern: "x" }, { op: "search", mode: "files", pattern: "x" }),
    { kind: "turn_footer", seq: 3, key: "3", durationMs: 1, costUsd: 0, tokens: 0 },
  ]);
  expect(workGroupText(one as Group)).toBe("Edited 1 file, 1 other call · 2s");
});

test("live header says '4 calls so far'", () => {
  const [g] = groupWork([sh(1), rd(2), sh(3), sh(4, { state: "running", resultAt: undefined })]);
  expect(workGroupText(g as Group)).toBe("4 calls so far");
  timeline([g as Row]);
  expect(rowEl("1")?.textContent).toBe("4 calls so far");
  expect(rowEl("1")).toHaveAttribute("aria-expanded", "false");
});

test("a single call stays a plain row; growing to two keeps the wrapper (no remount, no fade)", () => {
  const first = sh(3);
  const view = timeline([first], { liveAfter: 0 });
  const wrap = rowEl("3")?.closest("[data-row-wrap]");
  expect(wrap).not.toBeNull();
  view.update(groupWork([first, sh(5)]));
  expect(rowEl("3")?.closest("[data-row-wrap]")).toBe(wrap);
  expect(document.querySelectorAll("[data-row-wrap]")).toHaveLength(1);
  // The children stay unmounted until the group opens.
  expect(rowEl("c:3")).toBeNull();
  expect(rowEl("5")).toBeNull();
});

test("the group opens and closes; closing collapses its children, reopening leaves them collapsed", async () => {
  vi.useRealTimers();
  const user = userEvent.setup();
  timeline(groupWork([sh(3), sh(5)]));
  await user.click(rowEl("3") as HTMLElement);
  expect(rowEl("3")).toHaveAttribute("aria-expanded", "true");
  await user.click(rowEl("5") as HTMLElement);
  expect(rowEl("5")).toHaveAttribute("aria-expanded", "true");
  await user.click(rowEl("3") as HTMLElement);
  expect(rowEl("3")).toHaveAttribute("aria-expanded", "false");
  expect(rowEl("5")).toBeNull();
  await user.click(rowEl("3") as HTMLElement);
  expect(rowEl("5")).toHaveAttribute("aria-expanded", "false");
});

test("an expanded child opens its new group; focus on a child moves to the header", async () => {
  vi.useRealTimers();
  const user = userEvent.setup();
  // The first call, expanded and focused, becomes the group's first child.
  const first = sh(3);
  const view = timeline([first]);
  await user.click(rowEl("3") as HTMLElement);
  expect(rowEl("3")).toHaveFocus();
  view.update(groupWork([first, sh(5)]));
  expect(rowEl("3")).toHaveAttribute("aria-expanded", "true");
  expect(rowEl("c:3")).toHaveAttribute("aria-expanded", "true");
  expect(rowEl("3")).toHaveFocus();
  view.unmount();
  // A later call (a page of earlier rows lands before it) joins a group keyed by another row.
  const later = sh(5);
  const v2 = timeline([later]);
  await user.click(rowEl("5") as HTMLElement);
  v2.update(groupWork([sh(3), later]));
  expect(rowEl("3")).toHaveAttribute("aria-expanded", "true");
  expect(rowEl("5")).toHaveAttribute("aria-expanded", "true");
  expect(rowEl("3")).toHaveFocus();
  expect(rowEl("3")).toHaveAttribute("tabindex", "0");
});

test("a deep link into a group expands it and lands on the child", async () => {
  vi.useRealTimers();
  timeline(groupWork([sh(3), sh(5), sh(7)]), { highlightSeq: 5 });
  await waitFor(() => expect(rowEl("5")).not.toBeNull());
  expect(rowEl("3")).toHaveAttribute("aria-expanded", "true");
  expect(rowEl("5")).toHaveFocus();
});

// ---- Commands (U3 §13.3) ----

function renderRows(events: AnyEvent[]) {
  const { rows } = buildRows(events.map((e) => se(e)));
  render(
    <SpeakerContext value={speakers}>
      {rows.map((row) => (
        <div key={row.key} data-test-row={row.kind}>
          <TimelineRow
            agentRef={refFor("dev")}
            row={row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </div>
      ))}
    </SpeakerContext>,
  );
  return rows;
}

test("raw input renders like your message: You, raw, the command", () => {
  const rows = renderRows([
    {
      type: "operator_input",
      text: "/code-review src/",
      by: "@alice",
      byKind: "human",
      entryId: "e1",
    },
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["command"]);
  const row = document.querySelector("[data-test-row=command]") as HTMLElement;
  expect(within(row).getByText("You")).toBeInTheDocument();
  expect(within(row).getByText("· raw")).toBeInTheDocument();
  expect(within(row).getByText("/code-review src/")).toBeInTheDocument();
  expect(row.querySelector("[data-message-block]")).not.toBeNull();
});

test("/context output renders as markdown with Copy", async () => {
  renderRows([
    {
      type: "command_output",
      command: "context",
      text: "## Context usage\n\n| Category | Tokens |\n| --- | --- |\n| System | 3k |",
    },
  ]);
  const row = document.querySelector("[data-test-row=command_output]") as HTMLElement;
  expect(within(row).getByRole("heading", { name: "Context usage" })).toBeInTheDocument();
  expect(within(row).getByRole("table")).toBeInTheDocument();
  expect(within(row).getByRole("button", { name: "Copy" })).toBeInTheDocument();
});

test("/usage and /cost output render as a code plate with Copy", () => {
  renderRows([
    { type: "command_output", command: "usage", text: "Total cost: $0.42\n## not a heading" },
    { type: "command_output", command: "cost", text: "Total cost: $0.10" },
  ]);
  const rows = [...document.querySelectorAll<HTMLElement>("[data-test-row=command_output]")];
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.querySelector("pre")).not.toBeNull();
    expect(within(row).queryByRole("heading")).toBeNull();
    expect(within(row).getByRole("button", { name: "Copy" })).toBeInTheDocument();
  }
  expect(rows[0]?.querySelector("pre")?.textContent).toBe("Total cost: $0.42\n## not a heading");
});

test("the row menu copies a command and its output", () => {
  const rows = buildRows(
    [
      {
        type: "operator_input",
        text: "/context",
        by: "@alice",
        byKind: "human",
        entryId: "e2",
      } as AnyEvent,
      { type: "command_output", command: "context", text: "ctx" } as AnyEvent,
    ].map((e) => se(e)),
  ).rows;
  const copies = rows.map((r) =>
    rowMenuItems(r, "dev")
      .filter((i) => i.kind === "copy" && i.label !== "Copy link")
      .map((i) => (i.kind === "copy" ? [i.label, i.text] : [])),
  );
  expect(copies).toEqual([[["Copy command", "/context"]], [["Copy text", "ctx"]]]);
});

test("/context output is untrusted markdown: a mermaid fence shows as code", () => {
  renderRows([
    { type: "command_output", command: "context", text: "```mermaid\ngraph TD; A-->B\n```" },
  ]);
  const row = document.querySelector("[data-test-row=command_output]") as HTMLElement;
  expect(row.querySelector(".md-diagram")).toBeNull();
  expect(row.querySelector("pre")?.textContent).toContain("graph TD");
  // Shown as code (the plain code block with its own Copy), never handed to mermaid.
  expect(within(row).getAllByRole("button", { name: "Copy" })).toHaveLength(2);
});

// ---- Long-press on touch (U4 §11.2) ----

const pressEvents: AnyEvent[] = [
  { type: "turn_started" },
  { type: "assistant_text", text: "first" },
  { type: "assistant_text", text: "second" },
  {
    type: "message_in",
    messages: [{ id: "m1", from: "@or", kind: "message", body: "a question", urgent: false }],
  } as AnyEvent,
];
function pressTimeline(extra: Row[] = []) {
  vi.useRealTimers();
  const { rows } = buildRows(pressEvents.map((e) => se(e)));
  render(
    <SpeakerContext value={speakers}>
      <Timeline
        agentRef={refFor("dev")}
        rows={[...rows, ...extra]}
        failedIds={new Set()}
        interruptedEnds={new Set()}
        hasMoreBefore={false}
        onLoadEarlier={async () => false}
        earlierError={false}
        footer={null}
      />
    </SpeakerContext>,
  );
  const card = screen.getByText("a question").closest<HTMLElement>("[data-message-block]");
  if (!card) throw new Error("no message card");
  return { rows, card, wrap: card.closest<HTMLElement>("[data-row-wrap]") as HTMLElement };
}

test("touch: a press on a message's speaker line opens its row menu; the card takes the pressed fill", async () => {
  const { card, wrap } = pressTimeline();
  const speaker = card.querySelector<HTMLElement>("[data-speaker-line]") as HTMLElement;
  expect(speaker).toHaveAttribute("data-longpress-region");
  longPress(speaker, { hold: 80, release: false });
  expect(card).toHaveAttribute("data-pressed");
  expect(wrap).not.toHaveAttribute("data-pressed");
  expect(speaker).not.toHaveAttribute("data-pressed");
  fireEvent.pointerCancel(speaker, { pointerType: "touch", pointerId: 1 });
  expect(card).not.toHaveAttribute("data-pressed");
  longPress(speaker, { x: 50, y: 90 });
  expect(await screen.findByRole("menu", { name: /^Message from @or/ })).toBeInTheDocument();
});

test("touch: a press on a tool row's summary line opens that row's menu, and never toggles it", async () => {
  pressTimeline([sh(9)]);
  const summary = rowEl("9") as HTMLElement;
  expect(summary).toHaveAttribute("data-longpress-region");
  longPress(summary);
  expect(await screen.findByRole("menu", { name: /^Bash/ })).toBeInTheDocument();
  expect(summary).toHaveAttribute("aria-expanded", "false");
});

test("touch: a press in a row's gutter opens its menu; the row, not the gutter, takes the fill", async () => {
  pressTimeline();
  const row = screen.getByText("second").closest<HTMLElement>("[data-row]") as HTMLElement;
  const wrap = row.closest<HTMLElement>("[data-row-wrap]") as HTMLElement;
  const gutter = wrap.querySelector<HTMLElement>(":scope > [data-row-gutter]") as HTMLElement;
  expect(gutter).toHaveAttribute("data-longpress-region");
  longPress(gutter, { hold: 80, release: false });
  expect(row).toHaveAttribute("data-pressed");
  expect(gutter).not.toHaveAttribute("data-pressed");
  fireEvent.pointerCancel(gutter, { pointerType: "touch", pointerId: 1 });
  longPress(gutter);
  expect(await screen.findByRole("menu", { name: /^@dev/ })).toBeInTheDocument();
});

test("prose is never a long-press region: a press on message text does nothing", () => {
  const { card } = pressTimeline();
  const prose = card.querySelector<HTMLElement>(".prose-bwn") as HTMLElement;
  expect(prose).not.toBeNull();
  for (const p of document.querySelectorAll(".prose-bwn")) {
    expect(p.closest("[data-longpress-region]")).toBeNull();
    expect(p.querySelector("[data-longpress-region]")).toBeNull();
  }
  longPress(prose.firstElementChild ?? prose, { hold: 700, release: false });
  expect(card).not.toHaveAttribute("data-pressed");
  expect(screen.queryByRole("menu")).toBeNull();
});

test("a mouse press on a speaker line does nothing", () => {
  const { card } = pressTimeline();
  const speaker = card.querySelector<HTMLElement>("[data-speaker-line]") as HTMLElement;
  longPress(speaker, { pointerType: "mouse", hold: 700, release: false });
  expect(card).not.toHaveAttribute("data-pressed");
  expect(screen.queryByRole("menu")).toBeNull();
});

test("touch: a press on a nested call's summary or gutter opens that call's menu only, and fills only it", async () => {
  vi.useRealTimers();
  const user = userEvent.setup();
  timeline(groupWork([sh(3), sh(5)]));
  await user.click(rowEl("3") as HTMLElement);
  const header = rowEl("3") as HTMLElement;
  const nested = rowEl("5") as HTMLElement;
  longPress(nested, { hold: 80, release: false });
  expect(nested).toHaveAttribute("data-pressed");
  expect(header).not.toHaveAttribute("data-pressed");
  fireEvent.pointerCancel(nested, { pointerType: "touch", pointerId: 1 });
  longPress(nested);
  await screen.findByRole("menu");
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  expect(nested.closest("[data-call]")?.querySelector("[data-row-menu]")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(
    header.closest("[data-row-wrap]")?.querySelector(":scope > [data-row-menu]"),
  ).not.toHaveAttribute("aria-expanded", "true");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  const gutter = nested
    .closest("[data-call]")
    ?.querySelector<HTMLElement>(":scope > [data-row-gutter]") as HTMLElement;
  longPress(gutter, { hold: 80, release: false });
  expect(nested).toHaveAttribute("data-pressed");
  expect(header).not.toHaveAttribute("data-pressed");
  fireEvent.pointerCancel(gutter, { pointerType: "touch", pointerId: 1 });
});

test("chrome outside a timeline row (no menu there) is not a long-press region", () => {
  vi.useRealTimers();
  const { rows } = buildRows(pressEvents.map((e) => se(e)));
  render(
    <SpeakerContext value={speakers}>
      {rows.map((row) => (
        <TimelineRow
          key={row.key}
          agentRef={refFor("dev")}
          row={row}
          expanded={new Set()}
          toggle={() => {}}
          rowProps={() => ({})}
          failedIds={new Set()}
          interruptedEnds={new Set()}
        />
      ))}
    </SpeakerContext>,
  );
  expect(document.querySelector("[data-speaker-line]")).not.toBeNull();
  expect(document.querySelector("[data-longpress-region]")).toBeNull();
});

const MANY = Array.from({ length: 43 }, (_, i) => `added skill skill-${i}`);

test("timeline: config_changed reads 'Configuration changed by x · N changes'; a long list opens with Show all", async () => {
  const { texts, els } = lines([
    { type: "config_changed", by: "@or", changes: MANY },
    { type: "config_changed", by: "the Library", changes: ["model: sonnet → opus"] },
    { type: "config_changed", by: "a file change", changes: ["image: a → b"] },
  ]);
  expect(texts[0]).toMatch(/^Configuration changed by @or · 43 changes/);
  expect(texts[1]).toMatch(/^Configuration changed by the Library · 1 change(?!s)/);
  expect(texts[2]).toMatch(/^Configuration changed by a file change · 1 change/);
  const first = els[0] as HTMLElement;
  // The shared Show all: the timeline's click capture anchors the row before it expands.
  expect(within(first).getByRole("button", { name: "Show all" })).toHaveAttribute("data-expands");
  const list = first.querySelector("[data-changes]") as HTMLElement;
  expect(list.textContent).toContain("added skill skill-42");
  vi.useRealTimers();
  await userEvent.click(within(first).getByRole("button", { name: "Show all" }));
  const open = first.querySelector("[data-changes]") as HTMLElement;
  expect(open.querySelectorAll("li")).toHaveLength(43);
  expect(open).toBe(list);
  expect(within(first).queryByRole("button", { name: "Show all" })).toBeNull();
  // One or two changes need no Show all.
  expect(within(els[1] as HTMLElement).queryByRole("button", { name: "Show all" })).toBeNull();
});

test("timeline: the config_changed row keeps the roving tab stop it is given", () => {
  const { container } = render(
    <QueryClientProvider client={createQueryClient({ queries: { retry: false } })}>
      <ConfigChangedLine by="@or" changes={["image: a → b"]} rowProps={{ tabIndex: 0 }} />
    </QueryClientProvider>,
  );
  expect(container.firstElementChild).toHaveAttribute("tabindex", "0");
});

/** Renders one config_changed row from the timeline, as the session shows it. */
function renderConfigRow(
  changes: string[],
  requestedBy?: string,
  o: { by?: string; selfRef?: string } = {},
) {
  return renderEventRow(
    { type: "config_changed", by: o.by ?? `<@${refFor("dana")}>`, changes, requestedBy },
    o.selfRef,
  );
}

/** Renders one event's row from the timeline, as the session shows it, with @dev, @scout and Dana Lee known. */
function renderEventRow(event: AnyEvent, selfRef?: string) {
  vi.useRealTimers();
  const dev = {
    id: "p-dev",
    ref: refFor("dev"),
    kind: "agent",
    handle: "dev",
    name: "Dev Agent",
    state: "live",
    avatar: null,
  };
  const dana = {
    ...dev,
    id: "p-dana",
    ref: refFor("dana"),
    kind: "human",
    handle: "dana",
    name: "Dana Lee",
  };
  const scout = { ...dev, id: "p-scout", ref: refFor("scout"), handle: "scout", name: "Scout" };
  mockApi({
    "GET /api/principals": () => json({ principals: [dev, dana, scout] }),
    "GET /api/principals?": () => json({ principals: [dev, dana, scout] }),
  });
  const { rows } = buildRows([se(event)]);
  const qc = createQueryClient({ queries: { retry: false } });
  if (selfRef) qc.setQueryData(["session"], { user: { ref: selfRef, handle: "dana" } });
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <TimelineRow
            agentRef={refFor("dev")}
            spawned={false}
            row={rows[0] as Row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

test.each([
  [BROWSER_TURNED_ON, "Turned on Browser · by Dana Lee, requested by @dev"],
  [DOCKER_TURNED_ON, "Turned on Docker inside · by Dana Lee, requested by @dev"],
] as const)(
  "timeline: a grant (%s) with requestedBy reads on one line, the person by display name",
  async (change, line) => {
    const { container } = await renderConfigRow([change], refFor("dev"));
    await waitFor(() => expect(container.textContent).toMatch(new RegExp(`^${line}`)));
    expect(container.querySelector("[data-changes]")).toBeNull();
  },
);

test("timeline: a docker grant without requestedBy is the normal change list", async () => {
  const { container } = await renderConfigRow([DOCKER_TURNED_ON]);
  await waitFor(() => expect(container.textContent).toContain("Configuration changed by"));
  expect(container.querySelector("[data-changes]")).toHaveTextContent(DOCKER_TURNED_ON);
  expect(container.textContent).not.toContain("Turned on Docker inside");
});

test.each([
  ["a person, by display name in plain text", `<@${refFor("dana")}>`, undefined, "Dana Lee"],
  ["the viewer, as you", `<@${refFor("dana")}>`, refFor("dana"), "you"],
  ["an agent, as its Mention chip", `<@${refFor("dev")}>`, undefined, "@dev"],
])("timeline: 'Configuration changed by' names %s", async (_, by, selfRef, name) => {
  const { container } = await renderConfigRow(["model: sonnet → opus"], undefined, { by, selfRef });
  await waitFor(() =>
    // A chip also says its name to assistive tech ("@dev, Dev Agent").
    expect(container.textContent).toMatch(
      new RegExp(`^Configuration changed by ${name}(, [^·]+)? · 1 change`),
    ),
  );
  // A person is never a chip with a handle (DESIGN.md: people by name, chips for agents).
  if (name === "@dev")
    expect(container.querySelector(`[data-bwn-mention="${refFor("dev")}"]`)).not.toBeNull();
  else expect(container.textContent).not.toContain("@dana");
});

test("a spawned agent's move stop reads Stopped to move to gpu-box with @scout.", async () => {
  const { container } = renderEventRow({
    type: "hibernated",
    reason: "moved",
    runner: "gpu-box",
    by: `<@${refFor("scout")}>`,
  });
  // The spawner is the Mention chip history shows elsewhere (it also says its name to assistive tech).
  await waitFor(() =>
    expect(container.textContent).toMatch(/^Stopped to move to gpu-box with @scout(, Scout)?\.$/),
  );
  expect(container.querySelector(`[data-bwn-mention="${refFor("scout")}"]`)).not.toBeNull();
});

test("timeline: a wake by Restore reads Restored", () => {
  const { texts } = lines([{ type: "process_started", resumed: true, reason: "unarchived" }]);
  expect(texts).toEqual(["Restored"]);
});

function renderStartedOver(
  chief: boolean | undefined,
  by = "@or",
  people: { ref: string; kind: "agent" | "human"; handle: string; name: string }[] = [],
  /** The ex-main's ref; null for a row Reset session wrote before Start over. */
  ended: string | null = "k7x2m9qd",
) {
  const items = people.map((p) => ({ id: `id-${p.ref}`, state: "live", avatar: null, ...p }));
  mockApi({
    "GET /api/principals": () => json({ principals: items }),
    "GET /api/principals?": () => json({ principals: items }),
  });
  const { rows } = buildRows([
    se({ type: "session_reset", by, ...(ended ? { endedSession: ended } : {}) }),
  ]);
  const qc = createQueryClient({ queries: { retry: false } });
  qc.setQueryData(agentsListQueryOptions("exclude").queryKey, [
    agentSummary({ ref: refFor("dev"), handle: "dev", chiefOfStaff: chief }),
  ]);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <TimelineRow
            agentRef={refFor("dev")}
            spawned={false}
            chiefOfStaff={chief}
            row={rows[0] as Row}
            expanded={new Set()}
            toggle={() => {}}
            rowProps={() => ({})}
            failedIds={new Set()}
            interruptedEnds={new Set()}
          />
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const chat = createRoute({ getParentRoute: () => root, path: "/agents/$ref/chat" });
  const router = createRouter({
    routeTree: root.addChildren([chat]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(<RouterProvider router={router} />);
}

test("the Started over row links the ended session", async () => {
  const { container } = renderStartedOver(false);
  const link = await screen.findByRole("link", { name: "Open it" });
  expect(link).toHaveAttribute("href", "/agents/k7x2m9qd/chat");
  expect(container.textContent).toBe(
    "Started over by @or. The earlier conversation is under Sessions. Open it",
  );
});

test("a Chief of Staff's Started over row says the earlier conversation is kept, with Open it", async () => {
  const { container } = renderStartedOver(true);
  expect(await screen.findByRole("link", { name: "Open it" })).toBeInTheDocument();
  expect(container.textContent).toBe(
    "Started over by @or. The earlier conversation is kept. Open it",
  );
});

test("a reset stored before Start over says who started over, with no place and no link", async () => {
  const { container } = renderStartedOver(false, "@or", [], null);
  await waitFor(() => expect(container.textContent).toBe("Started over by @or."));
  expect(screen.queryByRole("link", { name: "Open it" })).toBeNull();
});

test("the Started over row stays neutral while the agent's kind is unknown", async () => {
  const { container } = renderStartedOver(undefined);
  expect(await screen.findByRole("link", { name: "Open it" })).toBeInTheDocument();
  expect(container.textContent).toBe("Started over by @or. Open it");
});

test("the Started over row names a person by display name in plain text, an agent by its chip", async () => {
  const people = [
    { ref: refFor("or"), kind: "human" as const, handle: "or", name: "Or Levi" },
    { ref: refFor("lead"), kind: "agent" as const, handle: "lead", name: "Lead" },
  ];
  const first = renderStartedOver(false, `<@${refFor("or")}>`, people);
  await waitFor(() =>
    expect(first.container.textContent).toBe(
      "Started over by Or Levi. The earlier conversation is under Sessions. Open it",
    ),
  );
  expect(first.container.querySelector("[data-bwn-mention]")).toBeNull();
  first.unmount();
  const second = renderStartedOver(false, `<@${refFor("lead")}>`, people);
  await waitFor(() => expect(second.container.querySelector("[data-bwn-mention]")).not.toBeNull());
  expect(second.container.textContent).toContain("Started over by ");
  expect(second.container.textContent).toContain("@lead");
});
