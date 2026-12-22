import { mentionOf } from "@brownie/shared/mentions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { refFor } from "@/test/refs";
import { renderInRouter } from "@/test/render-in-router";
import { agentSummary } from "@/test/session-fixtures";
import { QueueItems } from "./queue-items";

// The sender chip reads the principals cache.
let qc: QueryClient;
const render = (ui: React.ReactElement) =>
  rtlRender(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });

beforeEach(() => {
  qc = new QueryClient();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "setInterval"] });
  vi.setSystemTime(new Date(2026, 10, 19, 14, 0));
});
afterEach(() => vi.useRealTimers());

const ALICE = mentionOf(refFor("alice"));
const local = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();
const msg = (o: Record<string, unknown>) =>
  ({ kind: "message", from: ALICE, body: "hello", createdAt: local(13, 59), ...o }) as never;

test("a held message during a Stop says so, preferring its waitReason over the agent's status", () => {
  render(
    <QueueItems
      items={[
        msg({ id: "m1", waitReason: "stopping" }),
        msg({ id: "n1", kind: "notice", waitReason: "stopping" }),
      ]}
      agent={agentSummary({ status: "rate_limited", rateLimitedUntil: local(14, 30) })}
    />,
  );
  // The reason once, on the first held block (U3 §7.6).
  expect(screen.getAllByText("Not delivered yet: stopping the turn")).toHaveLength(1);
  expect(screen.getAllByText("Not delivered yet")).toHaveLength(1);
});

test("the first held message says why; the rest only that they aren't delivered yet", () => {
  render(
    <QueueItems
      items={[msg({ id: "a", body: "a" }), msg({ id: "b", body: "b" })]}
      agent={agentSummary({ status: "queued" })}
    />,
  );
  const blocks = document.querySelectorAll("[data-message-block]");
  expect(blocks[0]).toHaveTextContent("Not delivered yet: waiting to start");
  expect(blocks[1]?.textContent).toContain("Not delivered yet");
  expect(blocks[1]?.textContent).not.toContain("Not delivered yet:");
});

test("every undelivered row names the unreachable runner", () => {
  // The server writes the runner's label into the error when the wake fails: no lookup here.
  render(
    <QueueItems
      items={[
        msg({ id: "a", body: "a" }),
        msg({ id: "b", body: "b" }),
        msg({ id: "c", body: "c" }),
      ]}
      agent={agentSummary({ status: "errored", lastError: "gpu-box is unreachable" })}
    />,
  );
  const blocks = [...document.querySelectorAll("[data-message-block]")];
  expect(blocks).toHaveLength(3);
  for (const block of blocks)
    expect(block).toHaveTextContent("Not delivered yet: gpu-box is unreachable");
});

test("three queued messages all show; five show two and '+3 more queued' expands in place", async () => {
  vi.useRealTimers();
  const five = ["a", "b", "c", "d", "e"].map((id) => msg({ id, body: `body ${id}` }));
  const ui = (items: never[]) => (
    <QueueItems items={items} agent={agentSummary()} selfMention={ALICE} onCancel={() => {}} />
  );
  const { rerender } = render(ui(five.slice(0, 3)));
  expect(document.querySelectorAll("[data-message-block]")).toHaveLength(3);
  expect(screen.queryByRole("button", { name: /more queued/ })).toBeNull();
  rerender(ui(five));
  expect(document.querySelectorAll("[data-message-block]")).toHaveLength(2);
  expect(screen.queryByText("body c")).toBeNull();
  const more = screen.getByRole("button", { name: "+3 more queued" });
  await userEvent.click(more);
  expect(document.querySelectorAll("[data-message-block]")).toHaveLength(5);
  expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(5);
  expect(screen.queryByRole("button", { name: /more queued/ })).toBeNull();
  // The disclosure went from under the focus: it lands on the first revealed message's Cancel.
  const third = screen.getByText("body c").closest("[data-message-block]") as HTMLElement;
  expect(within(third).getByRole("button", { name: "Cancel" })).toHaveFocus();
});

test("Cancel only on your own held messages: not others', task comments, scheduled or notices", async () => {
  const onCancel = vi.fn();
  vi.useRealTimers();
  // A router so the task comment's badge can resolve its link.
  renderInRouter(
    <QueueItems
      items={[
        msg({ id: "mine", body: "mine" }),
        msg({ id: "theirs", from: "@bob", body: "theirs" }),
        msg({ id: "task", taskKey: "T-1", body: "task" }),
        msg({ id: "sched", scheduleKey: "daily", body: "sched" }),
        msg({ id: "note", kind: "notice", body: "note" }),
      ]}
      agent={agentSummary()}
      selfMention={ALICE}
      onCancel={onCancel}
    />,
  );
  const cancels = await screen.findAllByRole("button", { name: "Cancel" });
  expect(cancels).toHaveLength(1);
  const block = cancels[0]?.closest("[data-message-block]") as HTMLElement;
  expect(within(block).getByText("mine")).toBeInTheDocument();
  await userEvent.click(cancels[0] as HTMLElement);
  expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ id: "mine" }));
});

test("a cancelled message shows the line in its place with Undo; back in the box when it moved there", async () => {
  vi.useRealTimers();
  const onUndo = vi.fn();
  const b = msg({ id: "b", body: "b" });
  const c = msg({ id: "c", body: "c" });
  const { rerender } = render(
    <QueueItems
      items={[msg({ id: "a", body: "a" }), c]}
      cancelled={new Map([["b", { item: b, index: 1 }]])}
      agent={agentSummary()}
      selfMention={ALICE}
      onUndo={onUndo}
    />,
  );
  const line = screen.getByText("Message cancelled.");
  const blocks = document.querySelectorAll("[data-message-block]");
  expect(
    (blocks[0] as Node).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    line.compareDocumentPosition(blocks[1] as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(onUndo).toHaveBeenCalledWith("b", expect.objectContaining({ index: 1 }));
  rerender(
    <QueueItems
      items={[c]}
      cancelled={new Map([["b", { item: b, index: 0, inBox: true }]])}
      agent={agentSummary()}
      selfMention={ALICE}
      onUndo={onUndo}
    />,
  );
  expect(screen.getByText("Message cancelled · back in the box.")).toBeInTheDocument();
});

test("a failed restore keeps the line, says why and drops Undo", () => {
  render(
    <QueueItems
      items={[]}
      cancelled={
        new Map([["b", { item: msg({ id: "b" }), index: 0, error: "This agent has ended." }]])
      }
      agent={agentSummary()}
      selfMention={ALICE}
      onUndo={() => {}}
    />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Message cancelled. Couldn't undo: This agent has ended.",
  );
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

test("a failed cancel shows the message again with the reason under it", () => {
  render(
    <QueueItems
      items={[msg({ id: "b", body: "b" })]}
      cancelled={
        new Map([
          [
            "b",
            { item: msg({ id: "b" }), index: 0, error: "Already delivered.", rolledBack: true },
          ],
        ])
      }
      agent={agentSummary()}
      selfMention={ALICE}
    />,
  );
  expect(screen.getByText("b")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't cancel: Already delivered.");
});

test("a cancel that lost the race (the frame already dropped the item) still says why", () => {
  render(
    <QueueItems
      items={[msg({ id: "a", body: "a" })]}
      cancelled={
        new Map([
          [
            "b",
            { item: msg({ id: "b" }), index: 1, error: "Already delivered.", rolledBack: true },
          ],
        ])
      }
      agent={agentSummary()}
      selfMention={ALICE}
    />,
  );
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Couldn't cancel: Already delivered.");
  const block = document.querySelector("[data-message-block]") as Node;
  expect(block.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("once restored, the line offers no second Undo", () => {
  render(
    <QueueItems
      items={[]}
      cancelled={new Map([["b", { item: msg({ id: "b" }), index: 0, restored: true }]])}
      agent={agentSummary()}
      selfMention={ALICE}
      onUndo={() => {}}
    />,
  );
  expect(screen.getByText("Message cancelled.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

test("a failed restore moves focus from Undo to the error line", async () => {
  vi.useRealTimers();
  const entry = { item: msg({ id: "b" }), index: 0 };
  const ui = (e: typeof entry & { error?: string }) => (
    <QueueItems
      items={[]}
      cancelled={new Map([["b", e]])}
      agent={agentSummary()}
      selfMention={ALICE}
      onUndo={() => {}}
    />
  );
  const { rerender } = render(ui(entry));
  const undo = screen.getByRole("button", { name: "Undo" });
  undo.focus();
  rerender(ui({ ...entry, error: "This agent has ended." }));
  const errorLine = within(screen.getByRole("alert")).getByText(/Couldn't undo/).parentElement;
  await vi.waitFor(() => expect(errorLine).toHaveFocus());
});

test("after a successful Undo focus goes to the restored message's Cancel, else the composer", async () => {
  vi.useRealTimers();
  const b = msg({ id: "b", body: "restored" });
  const composer = document.createElement("form");
  composer.id = "composer";
  composer.append(document.createElement("textarea"));
  document.body.append(composer);
  try {
    const ui = (items: never[], cancelled: Map<string, unknown>) => (
      <QueueItems
        items={items}
        cancelled={cancelled as never}
        agent={agentSummary()}
        selfMention={ALICE}
        onCancel={() => {}}
        onUndo={() => {}}
      />
    );
    const { rerender } = render(ui([], new Map([["b", { item: b, index: 0 }]])));
    screen.getByRole("button", { name: "Undo" }).focus();
    rerender(ui([], new Map([["b", { item: b, index: 0, restored: true }]])));
    // The queue frame brings it back and the line goes.
    rerender(ui([b], new Map()));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    await vi.waitFor(() => expect(cancel).toHaveFocus());
    // A line that goes with nothing to land on hands focus to the composer.
    rerender(ui([], new Map([["b", { item: b, index: 0 }]])));
    screen.getByRole("button", { name: "Undo" }).focus();
    rerender(ui([], new Map()));
    await vi.waitFor(() => expect(composer.querySelector("textarea")).toHaveFocus());
  } finally {
    composer.remove();
  }
});

// ---- Raw items are tail blocks of the timeline, not lines here (I1 §5) ----

test("a raw queue item and a raw sending block draw nothing in the queue area", () => {
  const raw = {
    id: "c1",
    kind: "raw",
    from: "@alice",
    body: "/context",
    createdAt: local(13, 59),
  } as never;
  const { container } = render(
    <QueueItems
      items={[raw]}
      sending={[{ clientMessageId: "x", body: "hi", urgent: false, raw: true }]}
      agent={agentSummary()}
      selfMention={ALICE}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

test("a queued item's sender is read by the kind it carries: an agent is a chip, a human a handle", async () => {
  vi.useRealTimers();
  const item = (id: string, from: string, fromKind: "agent" | "human") =>
    ({ id, kind: "message", from, fromKind, body: id, createdAt: local(13, 59) }) as never;
  renderInRouter(
    <QueueItems
      items={[item("a", "@gone-ab12", "agent"), item("h", "@orla", "human")]}
      agent={agentSummary()}
    />,
  );
  await waitFor(() => expect(document.querySelectorAll("[data-speaker-line]")).toHaveLength(2));
  const lines = document.querySelectorAll<HTMLElement>("[data-speaker-line]");
  expect(lines[0]?.querySelector("[data-agent-avatar]")).not.toBeNull();
  expect(lines[1]?.querySelector("[data-agent-avatar]")).toBeNull();
});

const takeover = (by: string) =>
  ({ by, name: "Or Levi", since: local(13, 50), phase: "held" }) as const;

test("a message held for someone else's takeover reads Waits until the browser is handed back", () => {
  render(
    <QueueItems
      items={[msg({ id: "m1", waitReason: "paused" }), msg({ id: "m2", waitReason: "paused" })]}
      agent={agentSummary({ status: "paused", takeover: takeover(mentionOf(refFor("or"))) })}
      selfMention={ALICE}
    />,
  );
  expect(screen.getAllByText("Waits until the browser is handed back")).toHaveLength(1);
});

test("the driver's own queue reads: until you hand back the browser", () => {
  render(
    <QueueItems
      items={[msg({ id: "m1", waitReason: "paused" })]}
      agent={agentSummary({ status: "paused", takeover: takeover(ALICE) })}
      selfMention={ALICE}
    />,
  );
  expect(screen.getByText("Waits until you hand back the browser")).toBeInTheDocument();
});
