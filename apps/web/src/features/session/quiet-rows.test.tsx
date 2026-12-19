import type { AnyEvent } from "@brownie/shared";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { refFor } from "@/test/refs";
import { resetSeq, se } from "@/test/session-fixtures";
import { rowMenuItems } from "./row-menu";
import { buildRows, type Row } from "./rows";
import { TimelineRow } from "./timeline-row";

const NOW = new Date(2026, 10, 19, 19, 40);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetSeq();
});
afterEach(() => vi.useRealTimers());

const at = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();
const ev = (event: AnyEvent, when = at(19, 30), turnId: string | null = "t1") => ({
  ...se(event, turnId),
  at: when,
});

const retry = (attempt: number, when?: string) =>
  ev({ type: "retrying", attempt, max: 5, message: "overloaded" }, when);
const notice = (text: string, over: Partial<Extract<AnyEvent, { type: "notice" }>> = {}) =>
  ev({
    type: "notice",
    harness: "claude",
    nativeType: "system/status",
    text,
    level: "info",
    ...over,
  });

function Rows({ rows }: { rows: Row[] }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  return (
    <div>
      {rows.map((row) => (
        <TimelineRow
          key={row.key}
          agentRef={refFor("dev")}
          row={row}
          expanded={open}
          toggle={(k) => setOpen((s) => (s.has(k) ? new Set() : new Set([k])))}
          rowProps={(r) => ({ "data-row": r.key })}
          failedIds={new Set()}
          interruptedEnds={new Set()}
        />
      ))}
    </div>
  );
}
const show = (events: ReturnType<typeof ev>[]) => {
  const { rows } = buildRows(events);
  render(<Rows rows={rows} />);
  return rows;
};

test("three retries then text show one row: Retried 3 times", () => {
  const rows = show([
    retry(1, at(19, 30)),
    retry(2, at(19, 31)),
    retry(3, at(19, 32)),
    ev({ type: "assistant_text", text: "Done." }),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["retrying", "text"]);
  expect(screen.getAllByText(/Retried/)).toHaveLength(1);
  expect(screen.getByText("Retried 3 times · last 19:32")).toBeInTheDocument();
});

test("retrying shows the live count while retrying", () => {
  show([retry(1), retry(2)]);
  expect(screen.getByText("Retrying (2/5)…")).toBeInTheDocument();
});

test("the retrying message shows control characters as tokens", async () => {
  show([ev({ type: "retrying", attempt: 1, max: 5, message: "bad\u001b[31mred" })]);
  await userEvent.click(screen.getByText("Retrying (1/5)…"));
  expect(screen.getByText("bad⟨ESC⟩[31mred")).toBeInTheDocument();
});

test("the expanded retry payload is unboxed mono, like a notice payload", async () => {
  show([ev({ type: "retrying", attempt: 1, max: 5, message: "overloaded" })]);
  await userEvent.click(screen.getByText("Retrying (1/5)…"));
  const payload = screen.getByText("overloaded");
  expect(payload.tagName).toBe("PRE");
});

test("retries in different turns are separate rows", () => {
  const rows = buildRows([
    retry(1),
    ev({ type: "turn_started" }, at(19, 31), "t2"),
    ev({ type: "retrying", attempt: 1, max: 5, message: "x" }, at(19, 32), "t2"),
  ]).rows;
  expect(rows.map((r) => r.kind)).toEqual(["retrying", "retrying"]);
  expect(rows[0]).toMatchObject({ settled: true, count: 1 });
});

test("a sleeping agent shows Sleeping 30s", () => {
  show([ev({ type: "waiting", reason: "sleep", durationMs: 30_000 })]);
  expect(screen.getByText("Sleeping 30s")).toBeInTheDocument();
});

test("waiting on subagents is static text", () => {
  show([ev({ type: "waiting", reason: "subagents" })]);
  expect(screen.getByText("Waiting on subagents")).toBeInTheDocument();
});

test("identical notices merge with a count", () => {
  const rows = show([
    notice("Rate limit near", { level: "warning" }),
    notice("Rate limit near", { level: "warning" }),
  ]);
  expect(rows).toHaveLength(1);
  expect(document.querySelector("[data-row]")).toHaveTextContent(
    "Rate limit near · 2 times · last 19:30",
  );
});

test("different notices stay apart", () => {
  const rows = show([notice("a"), notice("b"), notice("b", { nativeType: "other" })]);
  expect(rows).toHaveLength(3);
});

test("a warning notice pairs the icon with the word Warning; an info notice has none", () => {
  const { unmount } = render(
    <Rows rows={buildRows([notice("careful", { level: "warning" })]).rows} />,
  );
  expect(document.querySelector("[data-row]")).toHaveTextContent("Warningcareful");
  unmount();
  render(<Rows rows={buildRows([notice("fyi")]).rows} />);
  expect(document.querySelector("[data-row]")).not.toHaveTextContent("Warning");
});

test("a notice payload shows control characters visibly", async () => {
  show([notice("hi", { payload: "safe ‮ evil" })]);
  await userEvent.click(screen.getByRole("button"));
  const body = document.querySelector("[data-row-body] pre") as HTMLElement;
  expect(body.textContent).toContain("⟨U+202E⟩");
  expect(body.textContent).not.toContain("‮");
});

test("a notice with an object payload shows it as JSON", async () => {
  show([notice("hi", { payload: { a: 1 } })]);
  await userEvent.click(screen.getByRole("button"));
  expect(document.querySelector("[data-row-body] pre")?.textContent).toBe('{\n  "a": 1\n}');
});

test("a notice's ⋯ menu has Copy text and View raw", () => {
  const [row] = buildRows([notice("hello")]).rows;
  const items = rowMenuItems(row as Row, refFor("dev"));
  expect(items.filter((i) => i.kind === "copy").map((i) => i.label)).toEqual([
    "Copy link",
    "Copy text",
  ]);
  expect(items.find((i) => i.kind === "call")).toMatchObject({ label: "View raw" });
});

test("quiet rows have no eyes and no spinner", () => {
  const { container } = render(
    <Rows
      rows={
        buildRows([
          retry(1),
          ev({ type: "waiting", reason: "sleep", durationMs: 1000 }),
          notice("n"),
        ]).rows
      }
    />,
  );
  expect(
    container.querySelector("[data-working-eyes], [role=progressbar], .animate-spin"),
  ).toBeNull();
});

test("a plan update reads Updated plan and lists its steps when opened", async () => {
  show([
    ev({
      type: "plan_updated",
      steps: [
        { text: "one", status: "completed" },
        { text: "two", status: "pending" },
      ],
    }),
  ]);
  expect(screen.getByRole("button")).toHaveTextContent("Updated plan · 1/2 done");
  await userEvent.click(screen.getByRole("button"));
  expect(screen.getAllByRole("listitem").map((i) => i.textContent)).toEqual([
    "Done: one",
    "To do: two",
  ]);
});

test("input_accepted shows nothing", () => {
  expect(buildRows([ev({ type: "input_accepted" })]).rows).toEqual([]);
});

test("a notice without a payload has no disclosure button", () => {
  show([notice("fyi")]);
  expect(screen.queryByRole("button")).toBeNull();
  expect(document.querySelector("[aria-expanded]")).toBeNull();
  expect(screen.getByText("fyi")).toBeInTheDocument();
});

test("a notice with a payload discloses only the payload, never the envelope", async () => {
  show([notice("hi", { payload: { a: 1 } })]);
  await userEvent.click(screen.getByRole("button"));
  const body = document.querySelector("[data-row-body] pre")?.textContent ?? "";
  expect(body).toContain('"a": 1');
  for (const key of ["harness", "nativeType", "level"]) expect(body).not.toContain(key);
});

const OR = "@or";
const handback = (over: Partial<Extract<AnyEvent, { type: "viewport_handback" }>> = {}) =>
  ev({
    type: "viewport_handback",
    by: OR,
    driver: OR,
    from: at(19, 20),
    to: at(19, 24),
    reason: "handed_back",
    ...over,
  });
const rowText = () => document.querySelector("[data-row]")?.textContent;

test("a takeover row reads: <by> took over the browser", () => {
  show([ev({ type: "viewport_takeover", by: OR })]);
  expect(rowText()).toBe("@or took over the browser");
});

test("a takeover that stopped background work says so", () => {
  show([ev({ type: "viewport_takeover", by: OR, stoppedBackground: ["pnpm dev"] })]);
  expect(rowText()).toMatch(/took over the browser and stopped its background work$/);
});

test("a hand-back row carries the duration and the note", () => {
  show([handback({ note: "logged in" })]);
  expect(rowText()).toMatch(/handed the browser back after 4m: “logged in”$/);
});

test("a hand-back without a note drops the note part, and is no warning", () => {
  show([handback()]);
  expect(rowText()).toMatch(/handed the browser back after 4m$/);
  expect(warned()).toBe(false);
});

test("a 500-character hand-back note renders inside a bidi-isolating element", () => {
  const note = "x".repeat(500);
  show([handback({ note })]);
  const bdi = document.querySelector("[data-row] bdi");
  expect(bdi).toHaveTextContent(note);
  expect(bdi).toHaveAttribute("dir", "auto");
  expect(rowText()).toBe(`@or handed the browser back after 4m: “${note}”`);
});

test.each([
  ["idle", "no input for 10 minutes"],
  ["disconnected", "their connection dropped"],
  ["server_restart", "Brownie restarted"],
] as const)("a %s hand-back says the driver's turn ended: %s", (reason, why) => {
  show([handback({ reason })]);
  expect(rowText()).toBe(`@or's turn at the browser ended: ${why} · 4m`);
});

test("a cancelled takeover and an ended agent read plainly", () => {
  show([handback({ reason: "cancelled" }), handback({ reason: "agent_ended" })]);
  const rows = [...document.querySelectorAll("[data-row]")].map((r) => r.textContent);
  expect(rows).toEqual([
    "@or cancelled taking over the browser",
    "@or's turn at the browser ended: the agent ended · 4m",
  ]);
});

test("the row closing an upgraded takeover whose stop failed is a warning row: it didn't go ahead, not that they cancelled", () => {
  show([handback({ reason: "stop_failed" })]);
  expect(rowText()).toBe(
    "@or's takeover of the browser didn't go ahead: its background work didn't stop",
  );
  expect(warned()).toBe(true);
});

const warned = () => document.querySelector("[data-row] svg.lucide-triangle-alert") !== null;

test.each([
  [
    "a cron it names",
    { cause: "cron", cron: { id: "c1", humanSchedule: "every 5 minutes" } },
    " (a cron: every 5 minutes)",
  ],
  ["a cron it can't name", { cause: "cron" }, " (a cron)"],
  ["a finished task", { cause: "task" }, " (a finished task)"],
  ["an unknown cause", { cause: "unknown" }, ""],
] as const)(
  "a turn the takeover interrupted for %s is a warning row that doesn't name the agent and has only the known cause",
  (_n, over, cause) => {
    show([ev({ type: "viewport_turn_interrupted", by: OR, ...over })]);
    expect(rowText()).toBe(`Stopped a turn it started on its own${cause}: @or has the browser.`);
    expect(warned()).toBe(true);
  },
);

test("stopped tasks with an empty list read without a double space", () => {
  show([ev({ type: "viewport_tasks_stopped", by: OR, tasks: [], tookOver: false })]);
  expect(rowText()).toMatch(
    /stopped background tasks to take over the browser; the takeover didn't go ahead$/,
  );
  expect(rowText()).not.toContain("  ");
});

test("a long cron schedule renders inside a bidi-isolating element", () => {
  const humanSchedule = "every weekday at 9:00 ".repeat(25).trim();
  show([
    ev({
      type: "viewport_turn_interrupted",
      by: OR,
      cause: "cron",
      cron: { id: "c1", humanSchedule },
    }),
  ]);
  const bdi = document.querySelector("[data-row] bdi");
  expect(bdi).toHaveTextContent(humanSchedule);
  expect(bdi).toHaveAttribute("dir", "auto");
});

test.each([
  [["nightly build"], "“nightly build”"],
  [["nightly build", "docs crawler"], "“nightly build” and “docs crawler”"],
  [["a", "b", "c"], "“a”, “b” and “c”"],
])("stopped tasks %j are quoted and joined: %s", (tasks, joined) => {
  show([ev({ type: "viewport_tasks_stopped", by: OR, tasks, tookOver: false })]);
  expect(rowText()).toBe(
    `@or stopped ${joined} to take over the browser; the takeover didn't go ahead`,
  );
});

test("stopped tasks that didn't lead to a takeover are a warning row", () => {
  show([
    ev({ type: "viewport_tasks_stopped", by: OR, tasks: ["pnpm dev", "tail"], tookOver: false }),
  ]);
  expect(rowText()).toMatch(
    /stopped “pnpm dev” and “tail” to take over the browser; the takeover didn't go ahead$/,
  );
  expect(warned()).toBe(true);
});

test("stopped tasks that let a takeover go ahead say so plainly", () => {
  show([
    ev({ type: "viewport_tasks_stopped", by: OR, tasks: ["pnpm dev", "tail"], tookOver: true }),
  ]);
  expect(rowText()).toBe("@or stopped “pnpm dev” and “tail” to take over the browser");
  expect(warned()).toBe(false);
});

test.each([
  [{ to: "MacBook · Chrome" }, "@or moved the browser to MacBook · Chrome"],
  [{ from: "iPhone · Safari" }, "@or moved the browser to another window"],
])("a drive move %j reads: %s", (devices, text) => {
  show([ev({ type: "viewport_driver_moved", by: OR, ...devices })]);
  expect(rowText()).toBe(text);
});

test("the device a drive moved to renders inside a bidi-isolating element", () => {
  show([ev({ type: "viewport_driver_moved", by: OR, to: "MacBook · Chrome" })]);
  expect(document.querySelector("[data-row] bdi")).toHaveTextContent("MacBook · Chrome");
});

// Viewport spec §7: the agent asked a person to take over; the reason is its own text, plain and bidi-isolated.
test("a handoff request reads: Asked <to> to take over its browser: <reason>", () => {
  show([ev({ type: "handoff_requested", to: OR, reason: "Log in to X" })]);
  expect(rowText()).toBe("Asked @or to take over its browser: Log in to X");
});

test("an invisible or bidi control in a handoff reason shows as a token", () => {
  show([ev({ type: "handoff_requested", to: OR, reason: "Log in\u202e to X" })]);
  expect(document.querySelector("[data-row] bdi")).toHaveTextContent(/^Log in⟨U\+202E⟩ to X$/);
});

test("a handoff reason renders literally inside a bidi-isolating element, never as markdown", () => {
  show([ev({ type: "handoff_requested", to: OR, reason: "**Log in** to <@abc>" })]);
  expect(document.querySelector("[data-row] bdi")).toHaveTextContent("**Log in** to <@abc>");
  expect(document.querySelector("[data-row] strong")).toBeNull();
});

test("a lost ChatGPT sign-in's notice links to Settings → Credentials", async () => {
  const { rows } = buildRows([
    notice("ChatGPT sign-in for team-chatgpt expired, sign in again", {
      harness: "codex",
      nativeType: "chatgpt_sign_in_lost",
      level: "warning",
    }),
    notice("fyi"),
  ]);
  const root = createRootRoute({ component: () => <Rows rows={rows} /> });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  const links = await screen.findAllByRole("link", { name: "Open Settings → Credentials" });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute("href", "/settings/credentials");
});
