import type { AgentSummary } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetRestartLatch } from "@/features/agents/lifecycle";
import { agentsListQueryOptions } from "@/features/session/api";
import { RecoveryActions } from "@/features/session/recovery-actions";
import { SessionEndedNotice } from "@/features/sessions/session-ended-notice";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { agentSummary } from "@/test/session-fixtures";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toaster", () => ({ notify }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  notify.mockReset();
  resetRestartLatch();
  vi.unstubAllGlobals();
});

const takeover = {
  by: "<@orref01>",
  name: "Or Levi",
  since: "2026-12-03T10:00:00.000Z",
  paused: true,
} as unknown as AgentSummary["takeover"];

function renderActions(agent: AgentSummary, extra?: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(agentsListQueryOptions("exclude").queryKey, [agent]);
  const root = createRootRoute({
    component: () => (
      <TooltipProvider>
        <RecoveryActions agent={agent} />
        {extra}
        <div id="composer">
          <textarea aria-label="Message" />
        </div>
        <Outlet />
      </TooltipProvider>
    ),
  });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/agents/$ref/chat",
    component: () => <p>The ended session's chat</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function renderQuiet(agent: AgentSummary) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RecoveryActions agent={agent} />
        <textarea aria-label="Message" />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const restartUrl = `/api/agents/${refFor("dev")}/restart`;

test("an errored agent that nobody has taken over restarts", async () => {
  const api = mockApi({ [`POST ${restartUrl}`]: () => json({ status: "restarted_idle" }, 202) });
  renderActions(agentSummary({ status: "errored", errorKind: "crash", takeover: null }));
  const button = await screen.findByRole("button", { name: "Restart" });
  expect(button).not.toHaveAttribute("aria-disabled");
  await userEvent.setup().click(button);
  await vi.waitFor(() => expect(api.calls.filter((c) => c.url === restartUrl)).toHaveLength(1));
});

test("an errored agent under a takeover holds Restart with the reason, for click and Enter", async () => {
  const api = mockApi({});
  renderActions(agentSummary({ status: "errored", errorKind: "crash", takeover }));
  const button = await screen.findByRole("button", { name: "Restart" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  const reason = document.getElementById(button.getAttribute("aria-describedby") ?? "");
  expect(reason).toHaveTextContent("Or Levi has its browser");
  const u = userEvent.setup();
  await u.click(button);
  button.focus();
  await u.keyboard("{Enter}");
  expect(api.calls.filter((c) => c.url !== "/api/me")).toEqual([]);
});

test("a held Start over posts nothing", async () => {
  const api = mockApi({});
  renderActions(agentSummary({ status: "errored", errorKind: "resume", takeover }));
  const button = await screen.findByRole("button", { name: "Start over" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  const u = userEvent.setup();
  await u.click(button);
  button.focus();
  await u.keyboard("{Enter}");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.calls.filter((c) => c.url !== "/api/me")).toEqual([]);
});

type Toast = { text: string; action: { label: string; run(): void } };
const startOverUrl = `/api/agents/${refFor("dev")}/start-over`;

test("Start over shows only on an unresumable main and asks no confirm; its toast opens the ended session", async () => {
  const api = mockApi({ [`POST ${startOverUrl}`]: () => json({ endedSession: "k7x2m9qd" }, 202) });
  const u = userEvent.setup();
  for (const quiet of [
    { status: "idle" as const },
    { status: "errored" as const, errorKind: "crash" as const },
  ]) {
    const { unmount } = renderQuiet(agentSummary(quiet));
    await screen.findByRole("textbox", { name: "Message" });
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
    unmount();
  }
  const router = renderActions(
    agentSummary({ handle: "dev", status: "errored", errorKind: "resume_unrecoverable" }),
  );
  const button = await screen.findByRole("button", { name: "Start over" });
  await u.hover(button);
  expect(
    await screen.findByRole("tooltip", {
      name: "Starts a new conversation for @dev. It won't remember the old one, which stays under Sessions.",
    }),
  ).toBeInTheDocument();
  await u.click(button);
  // No confirm: the request goes out at once.
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await vi.waitFor(() => expect(api.calls.filter((c) => c.url === startOverUrl)).toHaveLength(1));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  const toast = notify.mock.calls[0]?.[0] as Toast;
  expect(toast.text).toBe("Started over. The old conversation is under Sessions.");
  expect(toast.action.label).toBe("Open");
  await vi.waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus());
  toast.action.run();
  expect(await screen.findByText("The ended session's chat")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/agents/k7x2m9qd/chat");
});

test("a Chief of Staff's Start over says the old conversation is kept, and its notice has no Restore", async () => {
  // Only the clock: the date below is this year's ("14 Dec"), whatever year the suite runs in.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 20, 12, 0));
  mockApi({
    [`POST /api/agents/${refFor("of-cpo")}/start-over`]: () =>
      json({ endedSession: "k7x2m9qd" }, 202),
  });
  const u = userEvent.setup();
  const cpo = agentSummary({ ref: refFor("of-cpo"), handle: "of-cpo", chiefOfStaff: true });
  const exMain = agentSummary({
    ref: refFor("of-cpo-k7x2m"),
    handle: "of-cpo-k7x2m",
    kind: "session",
    archivedAt: "2026-12-14T11:20:00",
    session: {
      name: null,
      firstLine: "",
      parentRef: cpo.ref,
      startedAt: "2026-12-01T10:00:00",
      parentArchived: false,
      parentChiefOfStaff: true,
      wasMainUntil: "2026-12-14T11:20:00",
    },
  });
  renderActions(
    { ...cpo, status: "errored", errorKind: "resume" },
    <SessionEndedNotice agent={exMain} />,
  );
  const button = await screen.findByRole("button", { name: "Start over" });
  await u.hover(button);
  expect(
    await screen.findByRole("tooltip", { name: "Starts a new conversation for @of-cpo." }),
  ).toBeInTheDocument();
  await u.click(button);
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  expect((notify.mock.calls[0]![0] as Toast).text).toBe(
    "Started over. The old conversation is kept.",
  );
  expect((notify.mock.calls[0]![0] as Toast).action.label).toBe("Open");
  // Its notice names no Restore: it stays its owner's to read.
  expect(
    screen.getByText(/This was @of-cpo's main conversation until 14 Dec, 11:20/),
  ).not.toHaveTextContent("Restore");
  expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
});

test("a refused Start over toasts the server's sentence, never its code", async () => {
  const sentence = "@dev is already being recovered. Wait for that attempt to finish.";
  let reply = () => json({ error: { code: "attempt_in_progress", message: sentence } }, 409);
  mockApi({ [`POST ${startOverUrl}`]: () => reply() });
  const u = userEvent.setup();
  renderActions(
    agentSummary({ handle: "dev", status: "errored", errorKind: "resume_unrecoverable" }),
  );
  await u.click(await screen.findByRole("button", { name: "Start over" }));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  const first = notify.mock.calls[0]?.[0] as Toast;
  expect(first.text).toBe(`Couldn't start over @dev: ${sentence}`);

  // A refusal that arrives with a code only (or as a bare status): a plain sentence, never the code or the status.
  for (const body of [
    () => json({ error: { code: "attempt_in_progress" } }, 409),
    () => new Response("", { status: 409, statusText: "Conflict" }),
  ]) {
    notify.mockReset();
    reply = body;
    await u.click(await screen.findByRole("button", { name: "Start over" }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    const toast = notify.mock.calls[0]?.[0] as Toast;
    const text = toast.text;
    // No reason sentence: a full stop, as "Couldn't restore. Try again." (CPO); the colon only before a reason.
    expect(text).toBe("Couldn't start over @dev. Try again.");
    expect(text).not.toMatch(/attempt_in_progress|Conflict|HTTP|409/);
  }
});
