import type { AgentSummary, QueueItem, ServerMessage } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import {
  conversation,
  detail,
  dockerRunner,
  envelope,
  resetSeq,
  se,
} from "@/test/session-fixtures";

const ws = vi.hoisted(() => ({ onMessage: undefined as undefined | ((m: ServerMessage) => void) }));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: ServerMessage) => void; onOpen?: () => void }) => {
    ws.onMessage = o.onMessage;
    setTimeout(() => o.onOpen?.(), 0);
    return { close() {}, status: () => "open", send: () => true };
  },
}));

// Reset times are local wall-clock times: pin "now" so "today 14:30" never crosses midnight.
const NOW = new Date(2026, 10, 19, 10, 0);
const todayAt = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();

let api: MockApi;
const world = (over: Partial<AgentSummary> = {}, queue: QueueItem[] = []) => {
  api = mockApi({
    [`GET /api/agents/${refFor("dev")}`]: () => json(detail(over, queue)),
    [`GET /api/agents/${refFor("dev")}/events?`]: () => json(conversation()),
    "GET /api/agents?ended=exclude": () =>
      json({ agents: [detail(over).agent], running: { count: 8 } }),
  });
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = async () => {
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  await screen.findByText("Two entries.");
};
const push = (m: ServerMessage) => act(() => ws.onMessage?.(m));
const frame = (over: Partial<Extract<ServerMessage, { type: "agent_status" }>>) =>
  push({
    type: "agent_status",
    agent: refFor("dev"),
    status: "idle",
    turnOpen: false,
    restartPending: false,
    restartWaitingOn: 0,
    restartChanges: [],
    ...over,
  });
const composer = () => screen.getByRole("combobox", { name: "Message to Dev agent" });

test("errored: Restart and Start over replace Compact/Stop", async () => {
  world({ status: "errored", errorKind: "resume", lastError: "Resume failed" });
  await open();
  expect(screen.getByRole("button", { name: "Restart" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Compact/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Stop/ })).not.toBeInTheDocument();
  // Leaving Errored for an open turn brings Stop (in the composer) and removes both recovery actions.
  frame({ status: "working", turnOpen: true });
  expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
});

test("a crash offers Restart only", async () => {
  world({ status: "errored", errorKind: "crash" });
  await open();
  expect(screen.getByRole("button", { name: "Restart" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument();
});

test("Restart hidden for resume_unrecoverable and when runnerOff", async () => {
  world({ status: "errored", errorKind: "resume_unrecoverable", lastError: "No conversation" });
  await open();
  expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
  expect(screen.getByText("Messages wait until you start over.")).toBeInTheDocument();
  frame({
    status: "errored",
    errorKind: "crash",
    runnerOff: "Host runners are turned off on this server.",
  });
  await vi.waitFor(() =>
    expect(screen.queryByRole("button", { name: "Start over" })).not.toBeInTheDocument(),
  );
  expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
  expect(screen.queryByText("Messages wait until you start over.")).toBeNull();
});

test("Restart posts, reads Restarting… and moves focus to the composer", async () => {
  world({ status: "errored", errorKind: "crash" });
  api.on(`POST /api/agents/${refFor("dev")}/restart`, () => json({ status: "restarting" }, 202));
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Restart" }));
  const pending = await screen.findByRole("button", { name: "Restarting…" });
  expect(pending).toHaveAttribute("aria-disabled", "true");
  expect(
    api.calls.some((c) => c.method === "POST" && c.url === `/api/agents/${refFor("dev")}/restart`),
  ).toBe(true);
  await vi.waitFor(() => expect(composer()).toHaveFocus());
  frame({ status: "queued" });
  await vi.waitFor(() =>
    expect(screen.queryByRole("button", { name: /Restart/ })).not.toBeInTheDocument(),
  );
});

test("Restarting… ends on the next error event (failed restart)", async () => {
  world({ status: "errored", errorKind: "crash" });
  api.on(`POST /api/agents/${refFor("dev")}/restart`, () => json({ status: "restarting" }, 202));
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Restart" }));
  await screen.findByRole("button", { name: "Restarting…" });
  push({
    type: "session_event",
    agent: refFor("dev"),
    event: { ...se({ type: "error", source: "spawn", message: "Couldn't start" }, null), seq: 11 },
  });
  expect(await screen.findByRole("button", { name: "Restart" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
});

test("Restart: a failure toasts naming the agent, and the button comes back", async () => {
  world({ status: "errored", errorKind: "crash" });
  api.on(`POST /api/agents/${refFor("dev")}/restart`, () =>
    json({ error: { code: "attempt_in_progress", message: "A restart is already running." } }, 409),
  );
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Restart" }));
  expect(
    await screen.findByText("Couldn't restart @dev: A restart is already running."),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Restart" })).not.toHaveAttribute("aria-disabled");
  // A failed restart doesn't pull focus to the composer.
  expect(composer()).not.toHaveFocus();
});

test("announcer and document title follow status frames; a no-op until change says nothing new", async () => {
  world();
  await open();
  expect(document.title).toBe("Idle · Dev agent · Session · Brownie");
  const live = () =>
    screen
      .getAllByRole("status")
      .filter((el) => el.getAttribute("aria-live") === "polite")
      .at(-1) as HTMLElement;
  frame({ status: "rate_limited", rateLimitedUntil: todayAt(14, 30), rateLimitExact: false });
  await vi.waitFor(() =>
    expect(live()).toHaveTextContent("Dev agent is rate-limited, retrying at 14:30"),
  );
  expect(document.title).toBe("Rate-limited · Dev agent · Session · Brownie");
  frame({ status: "rate_limited", rateLimitedUntil: todayAt(15, 0), rateLimitExact: false });
  await vi.waitFor(() =>
    expect(screen.getByText("Rate-limited, retrying at 15:00")).toBeInTheDocument(),
  );
  expect(live()).toHaveTextContent("Dev agent is rate-limited, retrying at 14:30");
  frame({ status: "hibernated" });
  await vi.waitFor(() => expect(live()).toHaveTextContent("Dev agent is hibernated"));
  frame({ status: "errored", errorKind: "crash" });
  await vi.waitFor(() => expect(live()).toHaveTextContent("Dev agent is errored"));
  expect(document.title).toBe("Errored · Dev agent · Session · Brownie");
});

test("header: a pulling agent says Pulling the image…", async () => {
  world({ status: "queued", runner: dockerRunner });
  await open();
  const header = screen.getByRole("banner");
  frame({ status: "queued", pulling: true });
  expect(await within(header).findByText("Pulling the image…")).toBeInTheDocument();
});

test("queued blocks: rate-limited (fallback) and waiting to start", async () => {
  const item: QueueItem = {
    id: "q1",
    kind: "message",
    body: "pending body",
    urgent: false,
    from: "@or",
    fromKind: "human",
    createdAt: "2026-11-19T09:00:00.000Z",
  };
  world({ status: "rate_limited", rateLimitedUntil: todayAt(14, 30), rateLimitExact: false }, [
    item,
  ]);
  await open();
  expect(
    screen.getByText("Not delivered yet: rate-limited, retrying at 14:30"),
  ).toBeInTheDocument();
  frame({ status: "rate_limited", rateLimitedUntil: todayAt(14, 30), rateLimitExact: true });
  expect(
    await screen.findByText("Not delivered yet: rate-limited until 14:30"),
  ).toBeInTheDocument();
  frame({ status: "queued" });
  expect(await screen.findByText("Not delivered yet: waiting to start")).toBeInTheDocument();
});

test("Brownie notice: sender 'Brownie', icon aria-hidden, never announced", async () => {
  const notice: QueueItem = {
    id: "n1",
    kind: "notice",
    body: "Restarted by @or after an error.",
    from: "@brownie",
    fromKind: "system",
    createdAt: "2026-11-19T09:00:00.000Z",
  };
  world({ status: "queued" }, [notice]);
  mockEvents([
    se(
      {
        type: "message_in",
        messages: [
          envelope({
            id: "m9",
            from: "@brownie",
            fromKind: "system",
            kind: "system",
            urgent: true,
            body: "Your previous process stopped unexpectedly.",
          }),
        ],
      },
      null,
    ),
  ]);
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const delivered = await screen.findByText("Your previous process stopped unexpectedly.");
  const block = delivered.closest("[data-message-block]") as HTMLElement;
  expect(within(block).getByText("Brownie")).toBeInTheDocument();
  expect(block.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  expect(within(block).queryByText("Urgent")).not.toBeInTheDocument();
  expect(block.textContent).not.toMatch(/@brownie/);
  // The queued notice is a "Not delivered yet" block with the same sender.
  const queued = screen
    .getByText("Restarted by @or after an error.")
    .closest("[data-message-block]") as HTMLElement;
  expect(within(queued).getByText("Brownie")).toBeInTheDocument();
  expect(within(queued).getByText(/Not delivered yet/)).toBeInTheDocument();
  for (const region of screen.getAllByRole("status"))
    expect(region.textContent).not.toMatch(/stopped unexpectedly|Restarted by/);
});

const mockEvents = (events: ReturnType<typeof se>[]) =>
  api.on(`GET /api/agents/${refFor("dev")}/events?`, () => {
    resetSeq();
    return json({ events, hasMore: { before: false, after: false } });
  });

// U3 §6.4: Cancel a held message you sent, with Undo, through the session.
const mine = (id: string, body: string): QueueItem => ({
  id,
  kind: "message",
  from: mentionOf(refFor("alice")),
  fromKind: "human",
  body,
  createdAt: todayAt(9, 59),
});
/** A queue frame, committed: frames are batched per animation frame. */
const queueOf = async (items: QueueItem[]) => {
  push({ type: "queue", agent: refFor("dev"), items });
  await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
};

test("Cancel moves the text into an empty box; Undo restores it and empties the box if unchanged", async () => {
  vi.useRealTimers();
  world({ status: "working", turnOpen: true }, [mine("m1", "Ship it")]);
  api.on(`DELETE /api/agents/${refFor("dev")}/queue/m1`, () =>
    json({ item: mine("m1", "Ship it") }),
  );
  api.on(`POST /api/agents/${refFor("dev")}/queue/m1/restore`, () => json(null, 204));
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  // One commit: the message is gone, the line is in its place, the text is in the box.
  expect(screen.queryByText("Ship it", { selector: "p" })).toBeNull();
  expect(screen.getByText("Message cancelled · back in the box.")).toBeInTheDocument();
  expect(composer()).toHaveValue("Ship it");
  expect(
    api.calls.some(
      (c) => c.method === "DELETE" && c.url === `/api/agents/${refFor("dev")}/queue/m1`,
    ),
  ).toBe(true);
  await queueOf([]);
  expect(screen.getByText("Message cancelled · back in the box.")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await vi.waitFor(() => expect(composer()).toHaveValue(""));
  // The line waits for the restored item's frame; both change in one step.
  expect(screen.getByText("Message cancelled · back in the box.")).toBeInTheDocument();
  await queueOf([mine("m1", "Ship it")]);
  expect(screen.queryByText(/Message cancelled/)).toBeNull();
  expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
});

test("Cancel with text in the box leaves it; the line goes on your next send", async () => {
  vi.useRealTimers();
  world({ status: "working", turnOpen: true }, [mine("m1", "Ship it")]);
  api.on(`DELETE /api/agents/${refFor("dev")}/queue/m1`, () =>
    json({ item: mine("m1", "Ship it") }),
  );
  api.on(`POST /api/agents/${refFor("dev")}/input`, () => json({ item: mine("m2", "draft") }, 202));
  await open();
  await userEvent.type(composer(), "draft");
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(screen.getByText("Message cancelled.")).toBeInTheDocument();
  expect(composer()).toHaveValue("draft");
  await queueOf([]);
  await userEvent.click(composer());
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(screen.queryByText(/Message cancelled/)).toBeNull());
});

test("Undo leaves a box edited since the Cancel alone", async () => {
  vi.useRealTimers();
  world({ status: "working", turnOpen: true }, [mine("m1", "Ship it")]);
  api.on(`DELETE /api/agents/${refFor("dev")}/queue/m1`, () =>
    json({ item: mine("m1", "Ship it") }),
  );
  api.on(`POST /api/agents/${refFor("dev")}/queue/m1/restore`, () => json(null, 204));
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await queueOf([]);
  await userEvent.type(composer(), " now");
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  await vi.waitFor(() =>
    expect(api.calls.some((c) => c.url === `/api/agents/${refFor("dev")}/queue/m1/restore`)).toBe(
      true,
    ),
  );
  await queueOf([mine("m1", "Ship it")]);
  expect(screen.queryByText(/Message cancelled/)).toBeNull();
  expect(composer()).toHaveValue("Ship it now");
});

test("a failed Undo keeps the line, says why and drops Undo", async () => {
  vi.useRealTimers();
  world({ status: "working", turnOpen: true }, [mine("m1", "Ship it")]);
  api.on(`DELETE /api/agents/${refFor("dev")}/queue/m1`, () =>
    json({ item: mine("m1", "Ship it") }),
  );
  api.on(`POST /api/agents/${refFor("dev")}/queue/m1/restore`, () =>
    json({ error: { code: "agent_ended", message: "This agent has ended." } }, 409),
  );
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await queueOf([]);
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(
    await screen.findByText("Message cancelled. Couldn't undo: This agent has ended."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  // The text stays in the box: the message is still yours to send.
  expect(composer()).toHaveValue("Ship it");
});

test("a failed Cancel brings the message back with the reason, and takes its text out of the box", async () => {
  vi.useRealTimers();
  world({ status: "working", turnOpen: true }, [mine("m1", "Ship it")]);
  api.on(`DELETE /api/agents/${refFor("dev")}/queue/m1`, () =>
    json({ error: { code: "already_delivered", message: "It was already delivered." } }, 409),
  );
  await open();
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("Couldn't cancel: It was already delivered.")).toBeInTheDocument();
  expect(composer()).toHaveValue("");
  expect(screen.getByText("Ship it")).toBeInTheDocument();
});
