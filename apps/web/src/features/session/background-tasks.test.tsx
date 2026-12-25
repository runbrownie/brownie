import { type AgentSummary, type BackgroundTask, HARNESSES } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentHeader } from "@/features/agents/agent-header";
import { applyStatusFrames } from "@/features/agents/status-frames";
import { installInputModality } from "@/lib/input-modality";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { renderInRouter } from "@/test/render-in-router";
import { agentSummary } from "@/test/session-fixtures";
import { useAgentDetailsPanel } from "./agent-details";
import { BackgroundTasksPanel, backgroundTitleId, useStopAll } from "./background-tasks";
import { formatTime } from "./format";
import { useStopCrons } from "./stop-crons";
import type { BackgroundRow } from "./use-background-rows";

const startedAt = "2026-11-30T10:00:00.000Z";
const shell = (taskId: string): BackgroundTask => ({
  taskId,
  kind: "shell",
  description: taskId,
  startedAt,
});
const row = (taskId: string, over: Partial<BackgroundRow> = {}): BackgroundRow => ({
  task: shell(taskId),
  live: false,
  ...over,
});

// Mixed kinds, so the noun reads "12 tasks" as the spec's title example does.
const twelve = (): BackgroundTask[] =>
  Array.from({ length: 12 }, (_, i) => ({
    taskId: `t${i}`,
    kind: i % 3 === 0 ? "agent" : i % 3 === 1 ? "shell" : "monitor",
    description: `task ${i}`,
    startedAt,
  }));

/** The panel as its container holds it: the stop's state lives above it. */
function Panel(props: Omit<Parameters<typeof BackgroundTasksPanel>[0], "stopAll">) {
  const stopAll = useStopAll(props.agent.ref, props.agent.background.tasks.length > 0);
  return <BackgroundTasksPanel {...props} stopAll={stopAll} />;
}

const renderPanel = async (props: {
  handle?: string;
  status?: "waiting" | "working";
  crons?: number;
  rows: BackgroundRow[];
  allEnded?: boolean;
}) => {
  const agent = agentSummary({
    handle: props.handle ?? "dev",
    status: props.status ?? "working",
    background: { tasks: props.rows.map((r) => r.task), crons: props.crons ?? 0 },
  });
  const view = renderInRouter(
    <Panel agent={agent} rows={props.rows} allEnded={props.allEnded ?? false} />,
  );
  await waitFor(() => expect(view.container.querySelector("[data-task-row]")).not.toBeNull());
  return view;
};

test("a waiting agent's title names it", async () => {
  await renderPanel({ status: "waiting", rows: [row("t1")] });
  expect(screen.getByRole("heading", { name: "What @dev is waiting on" })).toBeInTheDocument();
});

test("a working agent's title is Running in background", async () => {
  await renderPanel({ status: "working", rows: [row("t1")] });
  expect(screen.getByRole("heading", { name: "Running in background" })).toBeInTheDocument();
});

test("all ended: the title is Nothing in flight now, the wakes sentence is gone, and the polite region says it once", async () => {
  const { container } = await renderPanel({
    rows: [row("t1", { ended: { outcome: "completed", at: startedAt } })],
    allEnded: true,
  });
  expect(screen.getByRole("heading", { name: "Nothing in flight now" })).toBeInTheDocument();
  expect(
    screen.queryByText("Each one wakes @dev when it finishes. Servers keep running until stopped."),
  ).not.toBeInTheDocument();
  const regions = container.querySelectorAll("[aria-live]");
  expect(regions).toHaveLength(1);
  expect(regions[0]).toHaveAttribute("aria-live", "polite");
  expect(regions[0]).toHaveTextContent("Nothing in flight now");
});

test("while rows are live the polite region is empty and the wakes sentence shows", async () => {
  const { container } = await renderPanel({ rows: [row("t1")] });
  expect(container.querySelector("[aria-live]")).toHaveTextContent("");
  expect(
    screen.getByText("Each one wakes @dev when it finishes. Servers keep running until stopped."),
  ).toBeInTheDocument();
});

test("12 tasks: the title repeats the counts", async () => {
  const { container } = await renderPanel({
    rows: twelve().map((task) => ({ task, live: false })),
  });
  expect(
    screen.getByRole("heading", { name: "Running in background · 12 tasks" }),
  ).toBeInTheDocument();
  const body = container.querySelector(".overscroll-contain");
  expect(within(body as HTMLElement).getAllByText(/^task \d+$/)).toHaveLength(12);
});

test("crons add Also kept awake by 2 crons", async () => {
  await renderPanel({ rows: [row("t1")], crons: 2 });
  expect(screen.getByText("Also kept awake by 2 crons.")).toBeInTheDocument();
});

test("appended rows carry data-live, seeded rows don't", async () => {
  const { container } = await renderPanel({
    rows: [row("t1"), row("t2", { live: true })],
  });
  const rows = container.querySelectorAll("[data-bg-row]");
  expect(rows).toHaveLength(2);
  expect(rows[0]).not.toHaveAttribute("data-live");
  expect(rows[1]).toHaveAttribute("data-live");
});

// The header with its one trigger (spec §5.2): the badge, which carries the tasks line from 640px.
let setAgent: (a: AgentSummary) => void = () => {};
function Harness({ initial }: { initial: AgentSummary }) {
  const [agent, set] = useState(initial);
  setAgent = set;
  const panel = useAgentDetailsPanel(agent.ref);
  const stop = useStopCrons(agent);
  return (
    <SidebarProvider>
      <TooltipProvider>
        <AgentHeader
          agent={agent}
          view="session"
          panel={panel}
          stop={stop}
          onPinOutcome={() => {}}
          onAgent={() => {}}
          onTerminateStart={() => {}}
          onTerminated={() => {}}
          onLifecycle={() => {}}
        />
      </TooltipProvider>
    </SidebarProvider>
  );
}
let off = () => {};
beforeEach(() => {
  off = installInputModality();
  fakeMatchMedia.install(false);
});
afterEach(() => {
  off();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const waiting = (over: Partial<AgentSummary> = {}) =>
  agentSummary({
    status: "waiting",
    background: { tasks: [shell("t1"), shell("t2")], crons: 0 },
    ...over,
  });
// jsdom has no CSS, so every responsive span is in the name; the CSS-driven parts are asserted by class.
const trigger = () => screen.findByRole("button", { name: /show details$/ });

test("one trigger: its name comes from content (the badge word, the line, ': show details'), not an aria-label", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  const button = await trigger();
  expect(await screen.findAllByRole("button", { name: /show details/ })).toHaveLength(1);
  expect(button).not.toHaveAttribute("aria-label");
  expect(button).toHaveAttribute("aria-haspopup", "dialog");
  // The line's container has no intrinsic width: without min-content the button shrinks under the badge
  // and overlaps the header's other controls.
  expect(button).toHaveAttribute("title", expect.stringMatching(/^Waiting on 2 shells · since /));
  // Visible text, then the since is left out of the name, then the sr-only tail.
  const name = button.textContent ?? "";
  expect(name.startsWith("Waiting")).toBe(true);
  expect(name).toContain("Waiting on 2 shells");
  expect(name.endsWith(": show details")).toBe(true);
  const since = button.querySelector("[data-since]");
  expect(since).toHaveAttribute("aria-hidden", "true");
  // A single kind: the full counts only, never swapped for a total.
  expect(button).toHaveTextContent("Waiting on 2 shells");
  expect(button).toHaveTextContent(", 2 shells");
});

test("the tasks line gives way in order: since, then the full counts for the total", async () => {
  const tasks: BackgroundTask[] = [
    { taskId: "a", kind: "agent", description: "a", startedAt },
    { taskId: "s", kind: "shell", description: "s", startedAt },
    { taskId: "m", kind: "monitor", description: "m", startedAt },
  ];
  renderInRouter(<Harness initial={waiting({ background: { tasks, crons: 0 } })} />);
  const button = await trigger();
  const full = button.querySelector(".\\@max-\\[16rem\\]\\:hidden");
  const short = button.querySelector(".hidden.\\@max-\\[16rem\\]\\:inline");
  expect(full?.textContent).toBe("Waiting on 1 subagent, 1 shell, 1 monitor");
  expect(short?.textContent).toBe("Waiting on 3 tasks");
  expect(button).toHaveAttribute(
    "title",
    expect.stringContaining("1 subagent, 1 shell, 1 monitor"),
  );
});

test("the name never says 'in background' for Waiting, and keeps it for Working", async () => {
  renderInRouter(<Harness initial={waiting({ restartPending: true })} />);
  expect(
    await screen.findByRole("button", { name: "Waiting, 2 shells: show details" }),
  ).toBeInTheDocument();
  act(() => setAgent(waiting({ status: "working", restartPending: true })));
  expect(
    await screen.findByRole("button", { name: "Working, 2 shells in background: show details" }),
  ).toBeInTheDocument();
});

test("the trigger opens the popover; focus moves in; Esc returns it", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  const button = await trigger();
  button.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "What @dev is waiting on" });
  expect(dialog).toHaveAttribute("aria-labelledby", backgroundTitleId(agentSummary().ref));
  expect(button).toHaveAttribute("aria-expanded", "true");
  await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(button).toHaveFocus();
});

test("the same single trigger opens it when the restart fact replaces the line", async () => {
  renderInRouter(<Harness initial={waiting({ restartPending: true })} />);
  const badge = await trigger();
  await userEvent.click(badge);
  expect(
    await screen.findByRole("dialog", { name: "What @dev is waiting on" }),
  ).toBeInTheDocument();
  expect(badge).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(badge).toHaveFocus();
});

test("below md the badge opens a drawer sized for a phone", async () => {
  fakeMatchMedia.install(true);
  renderInRouter(<Harness initial={waiting()} />);
  await userEvent.click(await trigger());
  const dialog = await screen.findByRole("dialog", { name: "What @dev is waiting on" });
  expect(dialog).toHaveAttribute("data-slot", "drawer-content");
});

test("the popover stays open when the status turns idle while open, trigger still mounted", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  await userEvent.click(await trigger());
  await screen.findByRole("dialog");
  act(() => setAgent(waiting({ status: "idle", background: { tasks: [], crons: 0 } })));
  const dialog = await screen.findByRole("dialog", { name: "Nothing in flight now" });
  expect(within(dialog).getAllByText(/Finished|Stopped|Failed/).length).toBeGreaterThan(0);
  const open = screen.getByRole("button", { expanded: true });
  expect(open).toHaveAccessibleName("Idle: show details");
  await userEvent.click(open);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("a terminated agent closes it and focus goes to the header", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  await userEvent.click(await trigger());
  await screen.findByRole("dialog");
  act(() => setAgent(waiting({ status: "terminated", terminatedAt: new Date().toISOString() })));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(screen.getByRole("button", { name: "Agent details" })).toHaveFocus());
});

test("focus return skips a hidden trigger and lands on the header's details toggle", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  const button = await trigger();
  await userEvent.click(button);
  await screen.findByRole("dialog");
  // jsdom has no checkVisibility: the trigger reads as display:none, everything else as shown.
  Object.defineProperty(HTMLElement.prototype, "checkVisibility", {
    configurable: true,
    value(this: HTMLElement) {
      return this !== button;
    },
  });
  try {
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Agent details" })).toHaveFocus(),
    );
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "checkVisibility");
  }
});

test("with no tasks the badge isn't a button", async () => {
  renderInRouter(<Harness initial={agentSummary({ status: "idle" })} />);
  await screen.findByRole("banner");
  expect(screen.queryByRole("button", { name: /show details/ })).toBeNull();
});

test("the next agent starts closed: no carried-over rows, no held entries", async () => {
  renderInRouter(<Harness initial={waiting()} />);
  await userEvent.click(await trigger());
  await screen.findByRole("dialog");
  // A task ends for agent A while it is open (held), then the route switches to agent B.
  const other = agentSummary({
    ref: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    handle: "other",
    status: "waiting",
    background: { tasks: [shell("t1"), shell("t2")], crons: 0 },
  });
  act(() => setAgent(other));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // B's trigger is closed; opening it seeds fresh rows (nothing Finished, nothing held).
  const button = await trigger();
  expect(button).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(button);
  const dialog = await screen.findByRole("dialog", { name: "What @other is waiting on" });
  expect(within(dialog).queryByText(/Finished|Stopped|Failed/)).toBeNull();
  expect(within(dialog).getAllByText(/^t\d$/)).toHaveLength(2);
});

test("a frame that ends a task while the popover is open reads Failed 14:07", async () => {
  const agent = waiting();
  renderInRouter(<Harness initial={agent} />);
  await userEvent.click(await trigger());
  await screen.findByRole("dialog");
  const at = "2026-11-30T14:07:00.000Z";
  act(() => {
    applyStatusFrames(createQueryClient(), [
      {
        type: "agent_status",
        agent: agent.ref,
        status: "waiting",
        turnOpen: false,
        restartPending: false,
        restartWaitingOn: 0,
        restartChanges: [],
        ended: [{ taskId: "t1", outcome: "failed", at }],
      },
    ]);
  });
  // The task leaves the set in the same breath: its row reads Failed with the frame's time.
  act(() => setAgent(waiting({ background: { tasks: [shell("t2")], crons: 0 } })));
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByText(`Failed ${formatTime(at)}`)).toBeInTheDocument();
});

test("View in session closes the popover", async () => {
  const withSeq = waiting({
    background: { tasks: [{ ...shell("t1"), command: "make", eventSeq: 4 }], crons: 0 },
  });
  renderInRouter(<Harness initial={withSeq} />);
  await userEvent.click(await trigger());
  const dialog = await screen.findByRole("dialog");
  fireEvent.pointerDown(within(dialog).getByRole("button", { name: "Task actions" }), {
    button: 0,
    pointerType: "mouse",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "View in session" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

// Spec §4 and §16 (the popover action): a harness with background tasks but no per-task stop gets one action.
const agyPanel = async (respond: () => Promise<Response>) => {
  const fetchMock = vi.fn((_url: string | URL | Request, _init?: RequestInit) => respond());
  vi.stubGlobal("fetch", fetchMock);
  const agent = agentSummary({
    handle: "dev",
    status: "waiting",
    harness: "antigravity",
    harnessCapabilities: HARNESSES.antigravity.capabilities,
    background: { tasks: [shell("t1")], crons: 0 },
  });
  const view = renderInRouter(<Panel agent={agent} rows={[row("t1")]} allEnded={false} />);
  await waitFor(() => expect(view.container.querySelector("[data-task-row]")).not.toBeNull());
  return { fetchMock, agent };
};
const accepted = () => Promise.resolve(new Response("{}", { status: 202 }));

test("the popover's Stop all background work calls interrupt once and shows Stopping…", async () => {
  let release: (r: Response) => void = () => {};
  const { fetchMock, agent } = await agyPanel(() => new Promise<Response>((r) => (release = r)));
  expect(
    screen.getByText("Stops its subagents, commands and timers, including servers it started."),
  ).toBeInTheDocument();
  const stop = screen.getByRole("button", { name: "Stop all background work" });
  await userEvent.click(stop);
  // One click, no confirm: the request goes out at once.
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  expect(String(url)).toContain(`/api/agents/${encodeURIComponent(agent.ref)}/interrupt`);
  expect(init?.method).toBe("POST");
  const pending = screen.getByRole("button", { name: "Stopping…" });
  expect(pending).toHaveAttribute("aria-disabled", "true");
  // A second click while it stops sends nothing more.
  await userEvent.click(pending);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => release(new Response("{}", { status: 202 })));
  expect(screen.getByRole("button", { name: "Stopping…" })).toBeInTheDocument();
  expect(screen.queryByText("Couldn't stop background work. Try again.")).not.toBeInTheDocument();
});

test("a failed stop shows the line in the popover, and the action can be tried again", async () => {
  const { fetchMock } = await agyPanel(() =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { code: "boom", message: "nope" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  await userEvent.click(screen.getByRole("button", { name: "Stop all background work" }));
  expect(await screen.findByText("Couldn't stop background work. Try again.")).toBeInTheDocument();
  const again = screen.getByRole("button", { name: "Stop all background work" });
  expect(again).not.toHaveAttribute("aria-disabled", "true");
  fetchMock.mockImplementation(accepted);
  await userEvent.click(again);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await waitFor(() =>
    expect(screen.queryByText("Couldn't stop background work. Try again.")).not.toBeInTheDocument(),
  );
});

test("closing and reopening the popover while it stops keeps Stopping…: no second interrupt", async () => {
  const interrupts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL | Request) => {
      if (String(url).includes("/interrupt")) {
        interrupts.push(String(url));
        return new Promise<Response>(() => {});
      }
      return accepted();
    }),
  );
  renderInRouter(
    <Harness
      initial={waiting({
        harness: "antigravity",
        harnessCapabilities: HARNESSES.antigravity.capabilities,
      })}
    />,
  );
  const button = await trigger();
  await userEvent.click(button);
  await userEvent.click(await screen.findByRole("button", { name: "Stop all background work" }));
  expect(interrupts).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await userEvent.click(button);
  const again = await screen.findByRole("button", { name: "Stopping…" });
  expect(again).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(again);
  expect(interrupts).toHaveLength(1);
});

test("a harness that stops each task on its own has no Stop all background work", async () => {
  await renderPanel({ rows: [row("t1")] });
  expect(
    screen.queryByRole("button", { name: "Stop all background work" }),
  ).not.toBeInTheDocument();
});

test("all ended: no Stop all background work", async () => {
  vi.stubGlobal("fetch", vi.fn(accepted));
  const agent = agentSummary({
    harness: "antigravity",
    harnessCapabilities: HARNESSES.antigravity.capabilities,
    background: { tasks: [], crons: 0 },
  });
  renderInRouter(
    <Panel
      agent={agent}
      rows={[row("t1", { ended: { outcome: "completed", at: startedAt } })]}
      allEnded
    />,
  );
  await screen.findByRole("heading", { name: "Nothing in flight now" });
  expect(
    screen.queryByRole("button", { name: "Stop all background work" }),
  ).not.toBeInTheDocument();
});

// Parallel subagents where Antigravity's report matched one to its call and left the other bare (D27).
const tester: BackgroundTask = {
  taskId: "s1",
  kind: "agent",
  description: "tester",
  callId: "c1",
  startedAt,
  progress: { toolUses: 4 },
};
const uncertain: BackgroundTask = {
  taskId: "s2",
  kind: "agent",
  description: "",
  callId: "c2",
  startedAt: "2026-11-30T10:07:00.000Z",
  progress: { toolUses: 1 },
};

test("Running in background lists a matched and an uncertain subagent together", async () => {
  renderInRouter(
    <Harness
      initial={agentSummary({
        status: "working",
        background: { tasks: [tester, uncertain], crons: 0 },
      })}
    />,
  );
  await userEvent.click(await trigger());
  const dialog = await screen.findByRole("dialog", { name: "Running in background" });
  expect(within(dialog).getByText("tester")).toBeInTheDocument();
  expect(within(dialog).getByText("4 tool calls")).toBeInTheDocument();
  // The one we couldn't match is bare: its noun, its own count and start, no role, no prompt.
  const bare = within(dialog).getByText("Subagent").closest("[data-task-row]") as HTMLElement;
  expect(bare).toHaveTextContent(`Subagentsince ${formatTime(uncertain.startedAt)}1 tool call`);
  expect(within(dialog).getAllByText(/^since /)).toHaveLength(2);
});
