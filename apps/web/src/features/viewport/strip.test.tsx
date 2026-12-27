import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyStatusFrames } from "@/features/agents/status-frames";
import { agentDetailQueryOptions } from "@/features/session/api";
import { type Session, sessionQueryOptions } from "@/lib/session";
import { endAnimation } from "@/test/end-animation";
import { splitHost } from "./address-row";
import { BrowserView } from "./browser-view";
import { Viewport } from "./index";
import { stripVariant } from "./strip";
import { StripGrace } from "./strip-states";
import { FakeWs, lastWs, minted, stubViewportGlobals } from "./testing/fake-ws";

const agent = { ref: "agent-1", name: "Dev" };
const me = { ref: "me", name: "Or Levi" };
const ada = { ref: "ada", name: "Ada Lovelace" };
/** A local wall-clock time today, as the server sends it (ISO). */
const at = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type LiveTask = { taskId: string; kind: string; description: string; startedAt: string };
const LIVE: LiveTask[] = [
  { taskId: "t1", kind: "shell", description: "pnpm dev", startedAt: ago(60_000) },
  { taskId: "t2", kind: "agent", description: "Review the diff", startedAt: ago(60_000) },
];

let qc: QueryClient;
/** The agent's live summary as the agent layout fetched it: its non-ambient background tasks. */
const setLiveTasks = (tasks: LiveTask[]) =>
  qc.setQueryData(agentDetailQueryOptions(agent.ref).queryKey, {
    agent: { ref: agent.ref, background: { tasks, crons: 0 } },
  } as never);
/** The summary changes; React Query tells its observers on the next tick. */
const liveTasks = (tasks: LiveTask[]) =>
  act(async () => {
    setLiveTasks(tasks);
    await new Promise((r) => setTimeout(r, 0));
  });

async function setup(parts: ReactNode, tasks?: LiveTask[]) {
  qc = new QueryClient();
  const session: Session = {
    user: {
      id: "u1",
      name: me.name,
      handle: "or",
      email: "or@example.com",
      ref: me.ref,
      onboarding: "done",
      chiefOfStaff: null,
    },
  };
  qc.setQueryData(sessionQueryOptions.queryKey, session);
  if (tasks) setLiveTasks(tasks);
  const view = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Viewport.Provider agent={agent} available browserView>
          {parts}
        </Viewport.Provider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await minted();
  act(() => lastWs().open());
  return view;
}
const serve = (m: unknown) => act(() => lastWs().serve(m));
/** The server's word on the browser (browser spec §7.3). */
const browser = (state: string, o: object = {}) => serve({ type: "browser", state, ...o });
const control = (o: object) => serve({ type: "control", viewers: { count: 0, names: [] }, ...o });
const sent = () => lastWs().sent.filter((m) => m.type !== "ack");
const strip = () => screen.getByRole("region", { name: "Browser control" });
/** The strip's buttons, by name, in order. */
const buttons = () =>
  within(strip())
    .queryAllByRole("button")
    .map((b) => b.textContent);
/** The strip's notice line: its last live region. */
const notice = () => within(strip()).getAllByRole("status").at(-1) as HTMLElement;

beforeEach(() => stubViewportGlobals());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test.each([
  {
    state: "watching",
    control: { phase: "watching", driver: null, you: "viewer" },
    text: "Live",
    button: "Take over",
    enabled: true,
    sends: { type: "take_over", device: expect.any(String) },
    buttons: ["Take over"],
  },
  {
    state: "another person drives (settled duration, Take over held)",
    control: {
      phase: "driving",
      driver: { ...ada, since: ago(6 * 60_000 + 5_000) },
      you: "viewer",
    },
    text: "Ada Lovelace has the browser · 6 min",
    button: "Take over",
    enabled: false,
    buttons: ["Take over"],
  },
  {
    state: "another person is taking over",
    control: { phase: "pausing", driver: { ...ada, since: ago(1_000) }, you: "viewer" },
    text: "Ada Lovelace is taking over · pausing Dev…",
    button: "Take over",
    enabled: false,
    buttons: ["Take over"],
  },
  {
    state: "you drive in another window",
    control: { phase: "driving", driver: { ...me, since: ago(60_000) }, you: "viewer" },
    text: "You have the browser in another window",
    button: "Drive here",
    enabled: true,
    sends: { type: "take_over", device: expect.any(String) },
    buttons: ["Drive here"],
  },
  {
    state: "pausing (the reason, Cancel)",
    control: {
      phase: "pausing",
      driver: { ...me, since: ago(1_000) },
      you: "driver",
      pausingFor: "turn",
    },
    text: "Pausing Dev… stopping its turn",
    button: "Cancel",
    enabled: true,
    sends: { type: "hand_back" },
    buttons: ["Cancel"],
  },
  {
    state: "driving",
    control: { phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" },
    text: "Dev is paused while you have the browser. Messages to it wait until you hand back.",
    button: "Hand back",
    enabled: true,
    buttons: ["Hand back"],
  },
  {
    state: "grace, seen by a viewer (a clock time)",
    control: {
      phase: "grace",
      driver: { ...ada, since: ago(60_000) },
      you: "viewer",
      graceUntil: at(14, 34),
    },
    text: "Ada Lovelace's connection dropped. Handing back at 14:34 unless they return.",
    button: "Take over",
    enabled: false,
    buttons: ["Take over"],
  },
])("$state: the strip shows its text and only its $button", async (c) => {
  await setup(<Viewport.Strip />);
  browser("awake");
  control(c.control);
  expect(within(strip()).getByText(c.text)).toBeInTheDocument();
  expect(buttons()).toEqual(c.buttons);
  const button = within(strip()).getByRole("button", { name: c.button });
  if (!c.enabled) {
    // Held, not native-disabled: focusable, the line says why, and pressing it sends nothing.
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toBeEnabled();
    expect(button).toHaveAccessibleDescription(c.text);
    fireEvent.click(button);
    expect(sent()).toEqual([]);
    return;
  }
  expect(button).not.toHaveAttribute("aria-disabled");
  if (!c.sends) return;
  fireEvent.click(button);
  expect(sent()).toEqual([c.sends]);
});

test.each([
  ["turn", "stopping its turn"],
  ["compaction", "waiting for its compaction to finish"],
  ["start", "waiting for it to start"],
  ["stop", "waiting for it to stop"],
  ["tasks", "its background work is still running"],
])("pausing for %s says %s", async (pausingFor, reason) => {
  await setup(<Viewport.Strip />);
  control({ phase: "pausing", driver: { ...me, since: ago(1_000) }, you: "driver", pausingFor });
  expect(within(strip()).getByText(`Pausing Dev… ${reason}`)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
});

test("viewers see the background-work line with no buttons", async () => {
  await setup(<Viewport.Strip />, LIVE);
  control({
    phase: "pausing",
    driver: { ...ada, since: ago(1_000) },
    you: "viewer",
    pausingFor: "tasks",
  });
  expect(
    within(strip()).getByText(
      "Ada Lovelace is taking over · Dev's background work is still running",
    ),
  ).toBeInTheDocument();
  expect(buttons()).toEqual([]);
});

test("the pausing line shows the elapsed time only after 10 s", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  await setup(<Viewport.Strip />);
  control({
    phase: "pausing",
    driver: { ...me, since: ago(0) },
    you: "driver",
    pausingFor: "turn",
  });
  expect(within(strip()).getByText(/^Pausing Dev… stopping its turn/)).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(9_000));
  expect(within(strip()).getByText(/^Pausing Dev… stopping its turn/)).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(3_000));
  expect(within(strip()).getByText("Pausing Dev… stopping its turn · 0:12")).toBeInTheDocument();
});

test("waiting on background work, the driver's line counts in m:ss", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  await setup(<Viewport.Strip />);
  control({
    phase: "pausing",
    driver: { ...me, since: ago(0) },
    you: "driver",
    pausingFor: "tasks",
  });
  act(() => vi.advanceTimersByTime(42_000));
  expect(
    within(strip()).getByText("Pausing Dev… its background work is still running · 0:42"),
  ).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(23_000));
  expect(
    within(strip()).getByText("Pausing Dev… its background work is still running · 1:05"),
  ).toBeInTheDocument();
});

test("Hand back opens the inline note and Enter sends hand_back with the note", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Hand back" }));
  const note = within(strip()).getByRole("textbox", { name: "Note for Dev (optional)" });
  expect(note).toHaveFocus();
  expect(note).toHaveAttribute("maxlength", "500");
  expect(within(strip()).getByText("Dev reads this note.")).toBeInTheDocument();
  await userEvent.type(note, "Logged in{Enter}");
  expect(sent()).toEqual([{ type: "hand_back", note: "Logged in" }]);
});

test("after the note is sent, focus goes to the frame, not the vanishing Hand back", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Hand back" }));
  await userEvent.keyboard("{Enter}");
  expect(sent()).toEqual([{ type: "hand_back" }]);
  // Still the driven frame until the relay's control arrives.
  expect(screen.getByRole("application", { name: "Dev's browser" })).toHaveFocus();
});

test("when the drive ends the frame leaves the tab order and its focus moves to Take over", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const frame = screen.getByRole("application", { name: "Dev's browser" });
  expect(frame).toHaveAttribute("tabindex", "0");
  act(() => frame.focus());
  control({ phase: "watching", driver: null, you: "viewer" });
  const box = screen.getByRole("group", { name: "Dev's browser" });
  expect(box).toHaveAttribute("tabindex", "-1");
  expect(within(strip()).getByRole("button", { name: "Take over" })).toHaveFocus();
});

test("the browser dropping while the frame has focus takes it out of the tab order and moves focus to Hand back; its return leaves focus alone", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const frame = screen.getByRole("application", { name: "Dev's browser" });
  act(() => frame.focus());
  browser("unreachable");
  const box = screen.getByRole("application", { name: "Dev's browser" });
  expect(box).toHaveAttribute("tabindex", "-1");
  const handBack = within(strip()).getByRole("button", { name: "Hand back" });
  expect(handBack).toHaveFocus();
  browser("awake");
  expect(screen.getByRole("application", { name: "Dev's browser" })).toHaveAttribute(
    "tabindex",
    "0",
  );
  expect(handBack).toHaveFocus();
});

test("the frame's non-live title has status semantics", async () => {
  await setup(<Viewport.Frame />);
  browser("unreachable");
  expect(screen.getByRole("status")).toHaveTextContent("Can't reach the browser");
});

test("the driver's grace keeps the frame focusable and focused", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const frame = screen.getByRole("application", { name: "Dev's browser" });
  act(() => frame.focus());
  control({ phase: "grace", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const box = screen.getByRole("group", { name: "Dev's browser" });
  expect(box).toHaveAttribute("tabindex", "0");
  expect(box).toHaveFocus();
});

test("a watcher's frame is out of the tab order", async () => {
  await setup(<Viewport.Frame />);
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  expect(screen.getByRole("group", { name: "Dev's browser" })).toHaveAttribute("tabindex", "-1");
});

test("Esc closes the inline note without handing back", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Hand back" }));
  await userEvent.keyboard("{Escape}");
  expect(within(strip()).queryByRole("textbox")).toBeNull();
  expect(within(strip()).getByRole("button", { name: "Hand back" })).toBeInTheDocument();
  expect(sent()).toEqual([]);
});

test("the countdown shows Keep the browser, which sends keepalive", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  await setup(<Viewport.Strip />);
  control({
    phase: "driving",
    driver: { ...me, since: ago(9 * 60_000) },
    you: "driver",
    idleAt: new Date(Date.now() + 59_000).toISOString(),
  });
  expect(within(strip()).getByText("Handing back in 0:59 without input")).toBeInTheDocument();
  expect(screen.getByText("Handing back in 1 minute without input")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1_000));
  expect(within(strip()).getByText("Handing back in 0:58 without input")).toBeInTheDocument();
  expect(buttons()).toEqual(["Keep the browser", "Hand back"]);
  fireEvent.click(within(strip()).getByRole("button", { name: "Keep the browser" }));
  expect(sent()).toEqual([{ type: "keepalive" }]);
});

test("no countdown before the last 60 s; then it shows and is announced", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  await setup(<Viewport.Strip />);
  control({
    phase: "driving",
    driver: { ...me, since: ago(9 * 60_000) },
    you: "driver",
    idleAt: new Date(Date.now() + 90_000).toISOString(),
  });
  expect(within(strip()).queryByText(/Handing back in/)).toBeNull();
  expect(within(strip()).queryByRole("button", { name: "Keep the browser" })).toBeNull();
  act(() => vi.advanceTimersByTime(29_000));
  expect(within(strip()).queryByText(/Handing back in/)).toBeNull();
  act(() => vi.advanceTimersByTime(1_000));
  expect(within(strip()).getByText("Handing back in 1:00 without input")).toBeInTheDocument();
  expect(screen.getByText("Handing back in 1 minute without input")).toBeInTheDocument();
});

test("a countdown that arrives inside the last minute fills an empty live region", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(9 * 60_000) }, you: "driver" });
  control({
    phase: "driving",
    driver: { ...me, since: ago(9 * 60_000) },
    you: "driver",
    idleAt: new Date(Date.now() + 30_000).toISOString(),
  });
  expect(screen.getByText("Handing back in 1 minute without input")).toHaveAttribute(
    "role",
    "status",
  );
});

test("a dropped drive is the driver's grace: no clock time until the server sends one", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(60_000) }, you: "driver" });
  act(() => lastWs().drop());
  expect(within(strip()).getByText("Connection lost. Reconnecting…")).toBeInTheDocument();
  expect(within(strip()).queryByText(/until/)).toBeNull();
  expect(buttons()).toEqual([]);
});

test("the driver's grace shows the server's clock time once it has one", async () => {
  expect(
    stripVariant(
      {
        phase: "grace",
        you: "viewer",
        wasDriving: true,
        driver: { ...me, since: ago(60_000) },
        graceUntil: at(14, 34),
        browser: { state: "awake" },
      },
      me.ref,
      false,
    ),
  ).toEqual({ kind: "grace", holder: "you", until: at(14, 34) });
  render(<StripGrace holder="you" until={at(14, 34)} />);
  expect(
    screen.getByText("Connection lost. Reconnecting… You keep the browser until 14:34."),
  ).toBeInTheDocument();
});

test("a viewer window of the driver's own person whose socket drops does not claim the grace", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(60_000) }, you: "viewer" });
  act(() => lastWs().drop());
  expect(within(strip()).queryByText(/Connection lost/)).toBeNull();
  expect(within(strip()).getByText("You have the browser in another window")).toBeInTheDocument();
});

test("the driver sees how many others watch; nothing at 0", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  expect(within(strip()).queryByText(/watching$/)).toBeNull();
  control({
    phase: "driving",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    viewers: { count: 1, names: ["Ada Lovelace"] },
  });
  expect(within(strip()).getByText("1 other watching")).toBeInTheDocument();
  control({
    phase: "driving",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    viewers: { count: 2, names: ["Ada Lovelace", "Grace Hopper"] },
  });
  expect(within(strip()).getByText("2 others watching")).toBeInTheDocument();
});

test.each([
  ["the registrable domain is the last two labels", "docs.github.com", "docs.", "github.com"],
  ["a two-part public suffix takes three labels", "www.bbc.co.uk", "www.", "bbc.co.uk"],
  ["an IP address is all registrable", "10.0.0.2", "", "10.0.0.2"],
  // A fully qualified host's trailing dot names the root, not a label.
  [
    "a trailing dot names the root: the registrable domain is still evil.com",
    "paypal.com.evil.com.",
    "paypal.com.",
    "evil.com",
  ],
])("%s", async (_name, host, head, registrable) => {
  expect(splitHost(host)).toEqual({ head, registrable });
});

test("the frame's name carries the active tab's title, its controls shown as tokens and cut", async () => {
  await setup(<Viewport.Frame />);
  browser("awake");
  const title = `Sign in\u202Egnp.exe${"x".repeat(200)}`;
  serve({
    type: "tabs",
    tabs: [
      { id: "a", url: "https://other.example/", title: "Other" },
      { id: "b", url: "https://example.com/", title },
    ],
    active: "b",
  });
  const label = screen.getByRole("img").getAttribute("aria-label") ?? "";
  expect(label).toMatch(/^Live view of Dev's browser: Sign in⟨U\+202E⟩gnp\.exex+…$/);
  expect(label).not.toContain("\u202E");
  expect(label.length).toBeLessThan(200);
  // Asleep, the image and its title go.
  browser("sleeping");
  expect(screen.getByRole("img", { hidden: true })).toHaveAttribute(
    "aria-label",
    "Live view of Dev's browser",
  );
});

// --- Browser states (browser spec §8.3) ---

/** The frame's box, whatever its role. */
const frameBox = () => screen.getByLabelText("Dev's browser", { selector: "[data-remote-frame]" });

test.each([
  {
    state: "awake",
    to: () => browser("awake"),
    word: "Live",
    muted: false,
    lines: null,
    takeOver: "enabled",
  },
  {
    state: "sleeping",
    to: () => browser("sleeping"),
    word: "Sleeping",
    muted: true,
    lines: ["Dev's browser is sleeping", "It wakes when Dev uses it, or when you take over."],
    takeOver: "enabled",
    description: "Starts the browser",
  },
  {
    state: "starting (the agent's start)",
    to: () => browser("starting"),
    word: "Starting…",
    muted: true,
    lines: ["Starting the browser…"],
    takeOver: "enabled",
  },
  {
    state: "unreachable",
    to: () => browser("unreachable"),
    word: "Not live",
    muted: true,
    lines: ["Can't reach the browser", "Take over to try starting it again."],
    takeOver: "enabled",
  },
  {
    state: "unsupported (rootless Docker)",
    to: () => browser("unsupported", { reason: "rootless", runner: "gpu-box" }),
    word: "Unavailable",
    muted: true,
    lines: ["The browser can't run here", "gpu-box's Docker is rootless."],
    takeOver: "held",
    description: "Can't start the browser on this setup",
  },
  {
    state: "unsupported (Brownie runs as root)",
    to: () => browser("unsupported", { reason: "root" }),
    word: "Unavailable",
    muted: true,
    lines: ["The browser can't run here", "Brownie runs as root."],
    takeOver: "held",
    description: "Can't start the browser on this setup",
  },
  {
    state: "unsupported (a Host runner has no browser)",
    to: () => browser("unsupported", { reason: "no_browser", runner: "gpu-box" }),
    word: "Unavailable",
    muted: true,
    lines: [
      "The browser can't run here",
      "This agent runs on a Host runner. Move it to a Docker runner to use the browser.",
    ],
    takeOver: "held",
    description: "Can't start the browser on this setup",
  },
  {
    state: "connecting",
    to: () => {},
    word: "Connecting…",
    muted: true,
    lines: ["Connecting…"],
    takeOver: "held",
    description: "The browser isn't connected",
  },
  {
    state: "reconnecting",
    to: () => act(() => lastWs().drop()),
    word: "Reconnecting…",
    muted: true,
    lines: ["Reconnecting…"],
    takeOver: "held",
    description: "The browser isn't connected",
  },
])(
  "$state: the strip says $word, the frame its line, and Take over is $takeOver",
  async (c: {
    to(): unknown;
    word: string;
    muted: boolean;
    lines: string[] | null;
    takeOver: string;
    description?: string;
  }) => {
    await setup(
      <>
        <Viewport.Strip />
        <Viewport.Frame />
      </>,
    );
    control({ phase: "watching", driver: null, you: "viewer" });
    await c.to();
    // The strip's word.
    const word = within(strip()).getByText(c.word);
    if (c.muted) expect(word).toHaveClass("text-muted-foreground");
    else expect(word).not.toHaveClass("text-muted-foreground");
    if (c.word !== "Live") expect(within(strip()).queryByText("Live")).toBeNull();
    // The frame's line replaces the image; a viewer never gets a Retry (watching never starts the browser).
    const frame = frameBox();
    const canvas = within(frame).getByRole("img", { hidden: true });
    if (c.lines === null) {
      expect(canvas).toBeVisible();
      expect(within(frame).queryByRole("status")).toBeNull();
    } else {
      expect(canvas).not.toBeVisible();
      const [title, hint] = c.lines;
      expect(within(frame).getByRole("status")).toHaveTextContent(title as string);
      if (hint) {
        expect(within(frame).getByText(title as string)).toHaveClass("text-foreground");
        expect(within(frame).getByText(hint)).toHaveClass("text-muted-foreground");
      }
    }
    expect(within(frame).queryByRole("button", { name: "Retry" })).toBeNull();
    // No Caramel anywhere but the focus ring: the strip and the frame carry no signal colour.
    expect(frame.innerHTML).not.toMatch(/signal/);
    if (c.word !== "Live") expect(strip().innerHTML).not.toMatch(/signal/);
    // Take over.
    const take = within(strip()).getByRole("button", { name: "Take over" });
    if (c.description) expect(take).toHaveAccessibleDescription(c.description);
    else expect(take).not.toHaveAccessibleDescription();
    fireEvent.click(take);
    if (c.takeOver === "held") {
      expect(take).toHaveAttribute("aria-disabled", "true");
      expect(sent()).toEqual([]);
    } else {
      expect(take).not.toHaveAttribute("aria-disabled");
      expect(sent()).toEqual([{ type: "take_over", device: expect.any(String) }]);
    }
  },
);

test("the driver's frame offers Retry on a browser it can't reach, which asks the server to start it again", async () => {
  await setup(<Viewport.Frame />);
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  browser("unreachable");
  expect(screen.getByRole("status")).toHaveTextContent("Can't reach the browser");
  expect(screen.queryByText("Take over to try starting it again.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(sent()).toEqual([{ type: "take_over", device: expect.any(String) }]);
});

test("a socket that gave up says so with a Retry that starts the connection over, and holds Take over", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  // The first socket opened; the five after it never do.
  for (let i = 0; i < 6; i++) {
    act(() => lastWs().drop());
    await act(async () => void vi.advanceTimersByTime(20_000));
  }
  expect(within(frameBox()).getByRole("status")).toHaveTextContent("Can't reach the browser");
  expect(within(strip()).getByText("Not live")).toBeInTheDocument();
  expect(within(strip()).getByRole("button", { name: "Take over" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  const before = FakeWs.instances.length;
  fireEvent.click(within(frameBox()).getByRole("button", { name: "Retry" }));
  await minted();
  expect(FakeWs.instances.length).toBe(before + 1);
  expect(within(frameBox()).getByRole("status")).toHaveTextContent("Connecting…");
});

/** This window's Take over on a sleeping browser: the takeover begins, then the server says it starts it. */
const takeOverSleeping = () => {
  browser("sleeping");
  control({ phase: "watching", driver: null, you: "viewer" });
  fireEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  control({
    phase: "pausing",
    driver: { ...me, since: ago(0) },
    you: "driver",
    pausingFor: "turn",
  });
};

test("sleeping → Take over → 'Starting the browser…' with Cancel → driving", async () => {
  vi.useFakeTimers({
    shouldAdvanceTime: false,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  takeOverSleeping();
  expect(sent()).toEqual([{ type: "take_over", device: expect.any(String) }]);
  // Before the server's `starting` arrives the slot already says it: never "Pausing Dev…" on a browser that's down.
  expect(within(strip()).getByText("Starting the browser…")).toBeInTheDocument();
  browser("starting");
  expect(within(strip()).getByText("Starting the browser…")).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
  expect(within(frameBox()).getByRole("status")).toHaveTextContent("Starting the browser…");
  // The spinner only after 200 ms, the elapsed time only from 10 s (the Long operations rule).
  expect(strip().querySelector("svg")).toBeNull();
  act(() => void vi.advanceTimersByTime(200));
  expect(strip().querySelector("svg")).not.toBeNull();
  act(() => void vi.advanceTimersByTime(12_000));
  expect(within(strip()).getByText("Starting the browser… · 0:12")).toBeInTheDocument();
  // Awake: the takeover goes on pausing the agent, then drives; the first frame shows at once.
  browser("awake");
  expect(within(strip()).getByText(/^Pausing Dev… stopping its turn/)).toBeInTheDocument();
  control({ phase: "driving", driver: { ...me, since: ago(0) }, you: "driver" });
  expect(within(strip()).getByRole("button", { name: "Hand back" })).toBeInTheDocument();
  expect(screen.getByRole("application", { name: "Dev's browser" })).toBeInTheDocument();
  expect(screen.getByRole("img")).toBeVisible();
});

test("Cancel while the browser starts hands back", async () => {
  await setup(<Viewport.Strip />);
  takeOverSleeping();
  browser("starting");
  fireEvent.click(within(strip()).getByRole("button", { name: "Cancel" }));
  expect(sent().at(-1)).toEqual({ type: "hand_back" });
});

test("pulling shows 'Downloading the browser (first use)…' in the strip and the frame, the elapsed time in the strip only", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  takeOverSleeping();
  browser("starting", { pulling: true });
  expect(
    within(strip()).getByText("Downloading the browser (first use)… · 0:00"),
  ).toBeInTheDocument();
  act(() => void vi.advanceTimersByTime(65_000));
  expect(
    within(strip()).getByText("Downloading the browser (first use)… · 1:05"),
  ).toBeInTheDocument();
  // The frame says the words only: the clock is the strip's.
  expect(within(frameBox()).getByRole("status").textContent).toBe(
    "Downloading the browser (first use)…",
  );
  expect(frameBox()).not.toHaveTextContent("1:05");
  expect(buttons()).toEqual(["Cancel"]);
});

test("a quiet takeover that drives while the browser starts shows the starting strip with Cancel, never the hand-back note", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  browser("sleeping");
  fireEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  // A hibernated agent has no turn to pause: the takeover drives at once while the browser starts.
  control({ phase: "driving", driver: { ...me, since: ago(0) }, you: "driver" });
  browser("starting");
  expect(within(strip()).getByText("Starting the browser…")).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
  fireEvent.click(within(strip()).getByRole("button", { name: "Cancel" }));
  expect(sent().at(-1)).toEqual({ type: "hand_back" });
  expect(screen.queryByRole("textbox")).toBeNull();
  // Awake: the driving strip, with Hand back.
  browser("awake");
  expect(within(strip()).getByRole("button", { name: "Hand back" })).toBeInTheDocument();
});

test("viewers of another person's start see their avatar and '<name> is taking over · starting the browser', Take over held", async () => {
  await setup(<Viewport.Strip />);
  browser("starting");
  control({ phase: "pausing", driver: { ...ada, since: ago(1_000) }, you: "viewer" });
  const line = within(strip()).getByText("Ada Lovelace is taking over · starting the browser");
  expect(line).toBeInTheDocument();
  const take = within(strip()).getByRole("button", { name: "Take over" });
  expect(take).toHaveAttribute("aria-disabled", "true");
  expect(take).toHaveAccessibleDescription("Ada Lovelace is taking over · starting the browser");
});

test("a failed start says 'Couldn't start the browser. Try again.' in crimson with the alert icon, and the strip is watching", async () => {
  await setup(<Viewport.Strip />);
  takeOverSleeping();
  browser("starting");
  serve({ type: "error", code: "start_failed" });
  browser("unreachable");
  serve({ type: "handed_back", by: "or", reason: "cancelled" });
  control({ phase: "watching", driver: null, you: "viewer" });
  expect(notice()).toHaveTextContent("Couldn't start the browser. Try again.");
  expect(notice()).toHaveClass("text-destructive");
  expect(notice().querySelector("svg")).not.toBeNull();
  // Take over stays pressable: it starts the browser again.
  expect(within(strip()).getByRole("button", { name: "Take over" })).not.toHaveAttribute(
    "aria-disabled",
  );
});

test("the driven frame's focus ring goes when the browser drops, and comes back with it", async () => {
  await setup(<Viewport.Frame />);
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const frame = screen.getByRole("application", { name: "Dev's browser" });
  expect(frame).toHaveClass("focus-within:outline-ring");
  browser("unreachable");
  expect(frame).not.toHaveClass("focus-within:outline-ring");
  expect(frame.className).not.toMatch(/signal|ring/);
  browser("awake");
  expect(frame).toHaveClass("focus-within:outline-ring");
});

test("Connecting… gets its spinner only after 200 ms (spec §8.2)", async () => {
  vi.useFakeTimers();
  await setup(<Viewport.Frame />);
  const frame = screen.getByRole("group", { name: "Dev's browser" });
  const spinner = () => frame.querySelector("[data-connecting] svg");
  expect(within(frame).getByText("Connecting…")).toBeInTheDocument();
  expect(spinner()).toBeNull();
  act(() => vi.advanceTimersByTime(199));
  expect(spinner()).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(spinner()).not.toBeNull();
  // The browser's state replaces the line and its spinner.
  browser("awake");
  await act(async () => {});
  expect(within(frame).queryByText("Connecting…")).toBeNull();
});

// --- The browser plate (browser spec §8.2) ---

test.each([
  ["connecting", () => {}],
  ["awake", () => browser("awake")],
  ["sleeping", () => browser("sleeping")],
  ["starting", () => browser("starting", { pulling: true })],
  ["unreachable", () => browser("unreachable")],
  ["reconnecting", () => act(() => lastWs().drop())],
])(
  "the plate keeps its chrome bar height with the browser %s, above the frame",
  async (_state, to) => {
    await setup(<BrowserView agentRef={agent.ref} />);
    qc.setQueryData(agentDetailQueryOptions(agent.ref).queryKey, {
      agent: {
        ref: agent.ref,
        displayName: "Dev",
        browser: { state: "sleeping" },
        background: { tasks: [], crons: 0 },
      },
    } as never);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    control({ phase: "watching", driver: null, you: "viewer" });
    to();
    const bar = document.querySelector("[data-browser-chrome]") as HTMLElement;
    // 32px tab row, a 1px rule and a 32px address row; one 40px row on a phone. Never collapsed.
    expect(bar).toHaveClass("h-[4.0625rem]", "max-md:h-10", "shrink-0");
    const frame = frameBox();
    // One plate: the chrome bar, then the frame, in that order; the strip and the help line above it.
    const plate = bar.parentElement as HTMLElement;
    expect(plate).toHaveClass("rounded-lg", "border");
    expect(plate.contains(frame)).toBe(true);
    expect(bar.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    const help = screen.getByRole("link", { name: "Learn more about the built-in browser" });
    expect(strip().compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(help.compareDocumentPosition(plate) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  },
);

test("the help line says what the agent can read and links to the browser docs' limits (§8.8)", async () => {
  await setup(<Viewport.Help />);
  const help = screen.getByRole("link", { name: "Learn more about the built-in browser" });
  expect(help).toHaveAttribute("href", "https://runbrownie.com/self-hosting/browser/#limits");
  expect(help.parentElement).toHaveTextContent(
    "Dev can read everything in this browser, cookies included, and stays signed in to whatever you sign in to here. Only sign in for agents you trust. Learn more",
  );
});

const holding = { phase: "driving", driver: { ...ada, since: ago(60_000) }, you: "viewer" };
const stopFailed = (background: object[]) => ({ type: "refused", code: "stop_failed", background });
test.each([
  {
    name: "driver_present names who has the browser",
    before: holding,
    msg: { type: "refused", code: "driver_present" },
    line: "Ada Lovelace took the browser first.",
  },
  {
    name: "stop_failed lists the tasks that didn't stop",
    msg: stopFailed([
      { taskId: "t1", kind: "shell", description: "npm run dev" },
      { taskId: "t2", kind: "shell", description: "tail -f log" },
    ]),
    line: "Couldn't stop “npm run dev” and “tail -f log”",
    alert: true,
  },
  {
    name: "stop_failed without a list says its background tasks",
    msg: stopFailed([]),
    line: "Couldn't stop its background tasks",
    alert: true,
  },
  {
    name: "stop_failed with one task quotes it",
    msg: stopFailed([
      { taskId: "t1", kind: "shell", description: "Run delayed echo in background" },
    ]),
    line: "Couldn't stop “Run delayed echo in background”",
    alert: true,
  },
  {
    name: "stop_failed with three tasks joins them with commas and and",
    msg: stopFailed([
      { taskId: "t1", kind: "shell", description: "a" },
      { taskId: "t2", kind: "shell", description: "b" },
      { taskId: "t3", kind: "shell", description: "c" },
    ]),
    line: "Couldn't stop “a”, “b” and “c”",
    alert: true,
  },
  {
    name: "agent_ended",
    msg: { type: "refused", code: "agent_ended" },
    line: "Dev has ended, so its browser can't be taken over.",
  },
  {
    name: "error not_driver",
    msg: { type: "error", code: "not_driver" },
    line: "You don't have the browser any more.",
  },
  {
    name: "error pausing",
    msg: { type: "error", code: "pausing" },
    line: "Dev isn't paused yet, so that input wasn't sent.",
  },
  {
    name: "last_tab",
    msg: { type: "error", code: "last_tab" },
    line: "The browser keeps its last tab open.",
  },
  {
    name: "bad_url",
    msg: { type: "error", code: "bad_url" },
    line: "Type a web address (http or https)",
  },
  {
    name: "a hand-back",
    before: holding,
    msg: { type: "handed_back", by: "<@ada>", reason: "handed_back" },
    line: "Handed back · 14:32",
  },
  {
    name: "an idle hand-back",
    before: holding,
    msg: { type: "handed_back", by: "@brownie", reason: "idle" },
    line: "Handed back: no input for 10 minutes",
  },
  {
    name: "another person's dropped connection",
    before: holding,
    msg: { type: "handed_back", by: "@brownie", reason: "disconnected" },
    line: "Handed back: their connection dropped",
  },
  {
    name: "your own dropped connection",
    before: { phase: "grace", driver: { ...me, since: ago(60_000) }, you: "viewer" },
    msg: { type: "handed_back", by: "@brownie", reason: "disconnected" },
    line: "Handed back: your connection dropped",
  },
  {
    name: "a Brownie restart",
    before: holding,
    msg: { type: "handed_back", by: "@brownie", reason: "server_restart" },
    line: "Handed back: Brownie restarted",
  },
  {
    name: "the agent ending",
    before: holding,
    msg: { type: "handed_back", by: "<@ada>", reason: "agent_ended" },
    line: "Handed back: Dev ended",
  },
])("the strip says it inline: $name", async (c) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at(14, 32)));
  await setup(<Viewport.Strip />);
  if (c.before) control(c.before);
  expect(notice()).toHaveTextContent(/^$/);
  serve(c.msg);
  expect(notice().textContent).toBe(c.line);
  // Only a failure the person can act on carries the alert icon; an outcome (why the drive ended, a race
  // lost) is a plain line.
  expect(notice().querySelector("svg") !== null).toBe(c.alert === true);
});

test("a cancel and a bad_message say nothing", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "pausing", driver: { ...me, since: ago(1_000) }, you: "driver" });
  serve({ type: "handed_back", by: "<@me>", reason: "cancelled" });
  serve({ type: "error", code: "bad_message" });
  expect(notice()).toHaveTextContent(/^$/);
});

test("Handed back shows for about 4 s, then the strip is watching", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date(at(14, 32)));
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(60_000) }, you: "driver" });
  serve({ type: "handed_back", by: "<@me>", reason: "handed_back" });
  control({ phase: "watching", driver: null, you: "viewer" });
  expect(notice()).toHaveTextContent("Handed back · 14:32");
  expect(buttons()).toEqual(["Take over"]);
  act(() => vi.advanceTimersByTime(3_900));
  expect(notice()).toHaveTextContent("Handed back · 14:32");
  act(() => vi.advanceTimersByTime(200));
  expect(notice()).toHaveTextContent(/^$/);
});

test("the old window of a Drive here says Moved to another window, then shows its state", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at(14, 32)));
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(60_000) }, you: "driver" });
  control({ phase: "driving", driver: { ...me, since: ago(60_000) }, you: "viewer" });
  expect(notice()).toHaveTextContent("Moved to another window · 14:32");
  expect(within(strip()).getByText("You have the browser in another window")).toBeInTheDocument();
});

test("a refusal for background work is no strip line: it opens the Stop confirm", async () => {
  await setup(<Viewport.Strip />);
  browser("awake");
  const background = [{ taskId: "t1", kind: "shell", description: "npm run dev" }];
  serve({ type: "refused", code: "background_work", background });
  // Behind the modal confirm the strip is hidden from the tree: its notice line stays empty.
  const behind = screen.getByRole("region", { name: "Browser control", hidden: true });
  expect(within(behind).getAllByRole("status", { hidden: true }).at(-1)).toHaveTextContent(/^$/);
  expect(
    screen.getByRole("alertdialog", { name: "Stop Dev's background work?" }),
  ).toHaveTextContent("npm run dev");
});

// --- Stop and take over while pausing (spec §8.2, §8.4) ---

/** A takeover waiting on background work, with the browser awake. */
const pausingForTasks = (who: "driver" | "viewer") => {
  browser("awake");
  control({
    phase: "pausing",
    driver: { ...(who === "driver" ? me : ada), since: ago(1_000) },
    you: who,
    pausingFor: "tasks",
  });
};
const stopConfirm = () => screen.getByRole("alertdialog", { name: "Stop Dev's background work?" });
const openStopConfirm = async () => {
  await userEvent.click(within(strip()).getByRole("button", { name: "Stop and take over…" }));
  return stopConfirm();
};

test("pausing for tasks offers Stop and take over only to the driver, while a non-ambient task is live", async () => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  expect(buttons()).toEqual(["Stop and take over…", "Cancel"]);
  // Another person's takeover waiting on the same tasks: nothing to press.
  pausingForTasks("viewer");
  expect(buttons()).toEqual([]);
  // The driver again, once the live summary lists no task: Cancel only.
  pausingForTasks("driver");
  await liveTasks([]);
  expect(buttons()).toEqual(["Cancel"]);
  // Waiting on something else, with tasks live: no Stop either.
  await liveTasks(LIVE);
  control({
    phase: "pausing",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    pausingFor: "turn",
  });
  expect(buttons()).toEqual(["Cancel"]);
});

test("confirming sends one take_over with stopBackground and no hand_back", async () => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  const dialog = await openStopConfirm();
  expect(sent()).toEqual([]);
  expect(within(dialog).getByText("pnpm dev")).toBeInTheDocument();
  expect(within(dialog).getByText("Review the diff")).toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2 tasks and take over" }));
  expect(sent()).toEqual([{ type: "take_over", stopBackground: true, device: expect.any(String) }]);
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test.each([
  {
    when: "the takeover holds",
    change: () =>
      control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" }),
  },
  {
    when: "the takeover ends",
    change: () => control({ phase: "watching", driver: null, you: "viewer" }),
  },
  { when: "the tasks finish", change: () => liveTasks([]) },
])("the Stop confirm closes itself when $when, and sends nothing", async (c) => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  await openStopConfirm();
  await c.change();
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent()).toEqual([]);
  // Closed for good: tasks coming back later don't reopen it.
  await liveTasks(LIVE);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

const confirmStop = async () => {
  const dialog = await openStopConfirm();
  await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2 tasks and take over" }));
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
};
const stillRunning = "Pausing Dev… its background work is still running";

const stoppingLine = "Pausing Dev… stopping its background work";
/** The primary slot keeps Stop and take over…'s width, empty, so Cancel doesn't move. */
const placeholder = () => strip().querySelector("[data-strip-primary] [data-strip-placeholder]");

test("after confirming, the driver reads the designer's line, the clock goes on, and Cancel has focus", async () => {
  await setup(<Viewport.Strip />, LIVE);
  browser("awake");
  const since = ago(70_500);
  control({ phase: "pausing", driver: { ...me, since }, you: "driver", pausingFor: "tasks" });
  expect(within(strip()).getByText(`${stillRunning} · 1:10`)).toBeInTheDocument();
  await confirmStop();
  // The elapsed time counts from the first Take over, not from the confirm.
  expect(within(strip()).getByText(`${stoppingLine} · 1:10`)).toBeInTheDocument();
  expect(within(strip()).queryByText(/still running/)).toBeNull();
  // Stop and take over… is gone but its slot stays, and Cancel is still there, with focus.
  expect(within(strip()).queryByRole("button", { name: "Stop and take over…" })).toBeNull();
  expect(placeholder()).not.toBeNull();
  const cancel = within(strip()).getByRole("button", { name: "Cancel" });
  expect(buttons()).toEqual(["Cancel"]);
  await vi.waitFor(() => expect(cancel).toHaveFocus());
  // The server's stopping flag takes over from the window's latch: same line, same clock.
  control({
    phase: "pausing",
    driver: { ...me, since },
    you: "driver",
    pausingFor: "tasks",
    stopping: true,
  });
  expect(within(strip()).getByText(`${stoppingLine} · 1:10`)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
  expect(placeholder()).not.toBeNull();
});

test("the latch only bridges to the server's flag: once stopping arrived, the server decides", async () => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  await confirmStop();
  control({
    phase: "pausing",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    pausingFor: "tasks",
    stopping: true,
  });
  pausingForTasks("driver");
  expect(within(strip()).getByText(stillRunning)).toBeInTheDocument();
  expect(buttons()).toEqual(["Stop and take over…", "Cancel"]);
});

test("the server's stopping flag alone hides Stop and take over… for the driver", async () => {
  await setup(<Viewport.Strip />, LIVE);
  control({
    phase: "pausing",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    pausingFor: "tasks",
    stopping: true,
  });
  expect(within(strip()).getByText(stoppingLine)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
  expect(placeholder()).not.toBeNull();
});

test.each([
  {
    when: "the takeover holds",
    change: () =>
      control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" }),
  },
  {
    when: "the takeover ends",
    change: () => control({ phase: "watching", driver: null, you: "viewer" }),
  },
  {
    when: "the stop failed",
    change: () =>
      serve({
        type: "refused",
        code: "stop_failed",
        background: [{ taskId: "t1", kind: "shell", description: "pnpm dev" }],
      }),
  },
  {
    when: "Cancel is pressed",
    change: () => userEvent.click(within(strip()).getByRole("button", { name: "Cancel" })),
  },
])("the stop-requested line clears when $when", async (c) => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  await confirmStop();
  expect(buttons()).toEqual(["Cancel"]);
  await c.change();
  // The next pause for tasks (or this one, still shown) offers the stop again.
  pausingForTasks("driver");
  expect(within(strip()).getByText(stillRunning)).toBeInTheDocument();
  expect(buttons()).toEqual(["Stop and take over…", "Cancel"]);
});

test("the stop-requested line clears once the live summary lists no task", async () => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  await confirmStop();
  await liveTasks([]);
  expect(within(strip()).getByText(stillRunning)).toBeInTheDocument();
  await liveTasks(LIVE);
  expect(buttons()).toEqual(["Stop and take over…", "Cancel"]);
});

test("a Stop and take over from watching reads as the stop under way from the moment the confirm closes", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
    LIVE,
  );
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  await userEvent.click(
    within(stopConfirm()).getByRole("button", { name: "Stop 2 tasks and take over" }),
  );
  expect(sent()).toEqual([{ type: "take_over", stopBackground: true, device: expect.any(String) }]);
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  // Before the server answers: the same line, Cancel, and focus on it.
  expect(within(strip()).getByText(stoppingLine)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
  await vi.waitFor(() =>
    expect(within(strip()).getByRole("button", { name: "Cancel" })).toHaveFocus(),
  );
  control({
    phase: "pausing",
    driver: { ...me, since: ago(1_000) },
    you: "driver",
    pausingFor: "tasks",
    stopping: true,
  });
  expect(within(strip()).getByText(stoppingLine)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
});

test("a refused Stop and take over from watching leaves no stop-requested line behind", async () => {
  await setup(<Viewport.Strip />, LIVE);
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  await userEvent.click(
    within(stopConfirm()).getByRole("button", { name: "Stop 2 tasks and take over" }),
  );
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  serve({ type: "refused", code: "driver_present" });
  expect(within(strip()).queryByText(stoppingLine)).toBeNull();
  // A later plain takeover of its own that waits on the tasks offers the stop.
  pausingForTasks("driver");
  expect(buttons()).toEqual(["Stop and take over…", "Cancel"]);
});

test("after an adoption the old stop_failed doesn't bring Stop and take over… back: the new takeover is stopping", async () => {
  await setup(<Viewport.Strip />, LIVE);
  pausingForTasks("driver");
  await confirmStop();
  // The relay adopted a fresh Stop and take over (new since), already stopping; then the old one's stop_failed.
  control({
    phase: "pausing",
    driver: { ...me, since: ago(500) },
    you: "driver",
    pausingFor: "tasks",
    stopping: true,
  });
  serve({
    type: "refused",
    code: "stop_failed",
    background: [{ taskId: "t1", kind: "shell", description: "pnpm dev" }],
  });
  expect(notice().textContent).toBe("Couldn't stop “pnpm dev”");
  expect(within(strip()).getByText(stoppingLine)).toBeInTheDocument();
  expect(buttons()).toEqual(["Cancel"]);
});

test.each([
  {
    stopping: true,
    pausingFor: "tasks",
    line: "Ada Lovelace is taking over · stopping Dev's background work",
  },
  {
    stopping: true,
    pausingFor: "turn",
    line: "Ada Lovelace is taking over · stopping Dev's background work",
  },
  {
    stopping: undefined,
    pausingFor: "tasks",
    line: "Ada Lovelace is taking over · Dev's background work is still running",
  },
])(
  "viewers of a takeover (stopping: $stopping, for $pausingFor) read the line with no buttons",
  async (c) => {
    await setup(<Viewport.Strip />, LIVE);
    control({
      phase: "pausing",
      driver: { ...ada, since: ago(1_000) },
      you: "viewer",
      pausingFor: c.pausingFor,
      ...(c.stopping ? { stopping: true } : {}),
    });
    expect(within(strip()).getByText(c.line)).toBeInTheDocument();
    expect(buttons()).toEqual([]);
  },
);

test.each([
  {
    when: "the takeover holds",
    change: () =>
      control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" }),
    // The frame's focus, held by its paste sink (browser spec §8.5).
    focused: () => screen.getByRole("textbox", { name: "Dev's browser" }),
  },
  {
    when: "the takeover ends",
    change: () => control({ phase: "watching", driver: null, you: "viewer" }),
    focused: () => within(strip()).getByRole("button", { name: "Take over" }),
  },
  {
    when: "the tasks finish",
    change: () => liveTasks([]),
    focused: () => within(strip()).getByRole("button", { name: "Cancel" }),
  },
])("a Stop confirm that closes itself when $when leaves focus in the view", async (c) => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
    LIVE,
  );
  pausingForTasks("driver");
  await openStopConfirm();
  await c.change();
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await vi.waitFor(() => expect(c.focused()).toHaveFocus());
});

test("a stop_failed while pausing says which task didn't stop, then the strip is watching", async () => {
  await setup(<Viewport.Strip />, LIVE);
  browser("awake");
  pausingForTasks("driver");
  const dialog = await openStopConfirm();
  await userEvent.click(within(dialog).getByRole("button", { name: "Stop 2 tasks and take over" }));
  await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  serve({
    type: "refused",
    code: "stop_failed",
    background: [{ taskId: "t1", kind: "shell", description: "pnpm dev" }],
  });
  control({ phase: "watching", driver: null, you: "viewer" });
  expect(notice().textContent).toBe("Couldn't stop “pnpm dev”");
  // An error line with the alert icon, and the stop offered again: it can be retried.
  expect(notice().querySelector("svg")).not.toBeNull();
  expect(buttons()).toEqual(["Stop and take over…"]);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await userEvent.click(within(strip()).getByRole("button", { name: "Stop and take over…" }));
  expect(stopConfirm()).toBeInTheDocument();
});

/** The server's clock, an hour behind this window's. */
const SKEW = 60 * 60_000;
const serverAgo = (ms: number) => new Date(Date.now() - SKEW - ms).toISOString();

test("the idle countdown runs on the server's clock, not this window's", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  await setup(<Viewport.Strip />);
  control({
    phase: "driving",
    driver: { ...me, since: serverAgo(9 * 60_000) },
    you: "driver",
    now: serverAgo(0),
    idleAt: serverAgo(-59_000),
  });
  expect(within(strip()).getByText("Handing back in 0:59 without input")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1_000));
  expect(within(strip()).getByText("Handing back in 0:58 without input")).toBeInTheDocument();
});

test("the pausing elapsed time counts on the server's clock, not this window's", async () => {
  await setup(<Viewport.Strip />);
  control({
    phase: "pausing",
    driver: { ...me, since: serverAgo(70_500) },
    you: "driver",
    now: serverAgo(0),
    pausingFor: "turn",
  });
  expect(within(strip()).getByText("Pausing Dev… stopping its turn · 1:10")).toBeInTheDocument();
});

test("a hand back the server couldn't do says so inline and keeps the drive", async () => {
  await setup(<Viewport.Strip />);
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Hand back" }));
  await userEvent.type(
    within(strip()).getByRole("textbox", { name: "Note for Dev (optional)" }),
    "{Enter}",
  );
  serve({ type: "error", code: "hand_back_failed" });
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  expect(notice()).toHaveTextContent("Couldn't hand back. Try again.");
  expect(notice().querySelector("svg")).not.toBeNull();
  expect(within(strip()).getByRole("button", { name: "Hand back" })).toBeInTheDocument();
});

// --- The designer's review of the PR 2 shots ---

test("the typing hint follows the frame's focus, and is gone with no browser", async () => {
  await setup(
    <>
      <Viewport.Strip />
      <Viewport.Frame />
    </>,
  );
  browser("awake");
  control({ phase: "driving", driver: { ...me, since: ago(1_000) }, you: "driver" });
  const frame = screen.getByRole("application", { name: "Dev's browser" });
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(within(strip()).getByText("Click the page to type")).toBeInTheDocument();
  // Only the frame's description says it: no visible hint claims the keys.
  expect(within(strip()).getAllByText("Typing goes to the browser · F6 to leave")).toHaveLength(1);
  act(() => frame.focus());
  // The visible hint, and the frame's own description (which says it whatever the hint shows).
  expect(within(strip()).getAllByText("Typing goes to the browser · F6 to leave")).toHaveLength(2);
  expect(within(strip()).queryByText("Click the page to type")).toBeNull();
  expect(frame).toHaveAccessibleDescription("Typing goes to the browser · F6 to leave");
  act(() => within(strip()).getByRole("button", { name: "Hand back" }).focus());
  expect(within(strip()).getByText("Click the page to type")).toBeInTheDocument();
  browser("unreachable");
  expect(within(strip()).queryByText("Click the page to type")).toBeNull();
  expect(within(strip()).getAllByText("Typing goes to the browser · F6 to leave")).toHaveLength(1);
});

test("on a phone the watchers open as a drawer with each name, and Escape closes it", async () => {
  const real = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === "(width < 48rem)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  try {
    await setup(<Viewport.Strip />);
    browser("awake");
    control({
      phase: "driving",
      driver: { ...me, since: ago(1_000) },
      you: "driver",
      viewers: { count: 2, names: ["Ada Lovelace", "Grace Hopper"] },
    });
    const trigger = within(strip()).getByRole("button", { name: "2 others watching" });
    await userEvent.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "2 others watching" });
    expect(
      within(drawer)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["AL" + "Ada Lovelace", "GH" + "Grace Hopper"]);
    await userEvent.keyboard("{Escape}");
    expect(drawer).toHaveAttribute("data-state", "closed");
    endAnimation(drawer);
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    window.matchMedia = real;
  }
});

test("the Stop confirm for one task speaks of it in the singular", async () => {
  await setup(<Viewport.Strip />, [LIVE[0] as LiveTask]);
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  const dialog = stopConfirm();
  expect(within(dialog).getByText("This stops and can't be restarted:")).toBeInTheDocument();
  expect(
    within(dialog).getByText("Dev is told you stopped it to take over its browser."),
  ).toBeInTheDocument();
  expect(
    within(dialog).getByText("If its browser was started by this task, the browser stops too."),
  ).toBeInTheDocument();
  expect(
    within(dialog).getByRole("button", { name: "Stop 1 task and take over" }),
  ).toBeInTheDocument();
});

test("the Stop confirm for several tasks speaks of them in the plural", async () => {
  await setup(<Viewport.Strip />, LIVE);
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  await userEvent.click(within(strip()).getByRole("button", { name: "Take over" }));
  const dialog = stopConfirm();
  expect(within(dialog).getByText("These stop and can't be restarted:")).toBeInTheDocument();
  expect(
    within(dialog).getByText("Dev is told you stopped them to take over its browser."),
  ).toBeInTheDocument();
});

// Design 7: the request line, while the agent's live summary has an open handoff request.
const setHandoff = (handoff: object | null) =>
  qc.setQueryData(agentDetailQueryOptions(agent.ref).queryKey, {
    agent: {
      ref: agent.ref,
      displayName: agent.name,
      background: { tasks: [], crons: 0 },
      handoff,
    },
  } as never);
/** The one element whose own text is `text` (the line spans several elements). */
const line = (text: string) =>
  screen.getByText((_, el) => el?.tagName === "P" && el.textContent === text);
const request = (o: object = {}) => ({
  reason: "Log in to X",
  to: { ref: me.ref, name: me.name },
  at: at(14, 32),
  ...o,
});
async function setupRequest(handoff: object | null, who: { ref: string; name: string } = agent) {
  qc = new QueryClient();
  const session: Session = {
    user: {
      id: "u1",
      name: me.name,
      handle: "or",
      email: "or@example.com",
      ref: me.ref,
      onboarding: "done",
      chiefOfStaff: null,
    },
  };
  qc.setQueryData(sessionQueryOptions.queryKey, session);
  setHandoff(handoff);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Viewport.Provider agent={who} available browserView>
          <Viewport.RequestLine />
          <Viewport.Strip />
        </Viewport.Provider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await minted();
  act(() => lastWs().open());
}

test("the strip shows '<agent> asked you · <time>: “<reason>”' while a request is open", async () => {
  await setupRequest(request());
  browser("awake");
  control({ phase: "watching", driver: null, you: "viewer" });
  // The time comes before the reason, so a clamp never hides it; it keeps its dot when the line wraps (a
  // no-break space before it). The reason is quoted.
  expect(line("Dev asked you\u00a0· 14:32: “Log in to X”")).toBeInTheDocument();
  // Inline text, never a toast or an alert; the strip and its reserved notice line are unchanged.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(buttons()).toEqual(["Take over"]);
  expect(notice()).toHaveTextContent(/^$/);
});

test("a request to someone else names them", async () => {
  await setupRequest(request({ to: ada }));
  expect(line("Dev asked Ada Lovelace\u00a0· 14:32: “Log in to X”")).toBeInTheDocument();
});

test("no request, no line; a status frame without the request removes it", async () => {
  await setupRequest(request());
  expect(screen.getByText("“Log in to X”")).toBeInTheDocument();
  // The hand-back's agent_status frame leaves the request out; React Query tells its observers on
  // the next tick.
  await act(async () => {
    applyStatusFrames(qc, [
      {
        type: "agent_status",
        agent: agent.ref,
        status: "idle",
        turnOpen: false,
        restartPending: false,
        restartWaitingOn: 0,
        restartChanges: [],
      },
    ]);
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(screen.queryByText("“Log in to X”")).toBeNull();
  expect(screen.queryByText(/asked you/)).toBeNull();
});

test("the agent's and the asked person's names are bidi-isolated: an RTL override can't reorder the line", async () => {
  const rtl = "\u202eRTL\u202c";
  await setupRequest(request({ to: { ref: "x", name: `Ada ${rtl}` } }), {
    ref: agent.ref,
    name: `Dev ${rtl}`,
  });
  const p = screen.getByText("“Log in to X”").closest("p") as HTMLElement;
  const agentName = within(p).getByText(`Dev ${rtl}`);
  const toName = within(p).getByText(`Ada ${rtl}`);
  for (const el of [agentName, toName]) {
    expect(el.tagName).toBe("BDI");
    expect(el).toHaveAttribute("dir", "auto");
  }
  // The words around them stay outside the isolates.
  expect(agentName.textContent).not.toMatch(/asked/);
  expect(p).toHaveTextContent(/asked Ada .*: “Log in to X”/);
});

test("the reason in the request line is plain, bidi-isolated text: markdown shows literally", async () => {
  const reason = "**Log in** to [X](https://evil.example) <@abc>";
  await setupRequest(request({ reason }));
  // Quoted inside the isolate: the quotes can't be reordered away from the words.
  const shown = screen.getByText(`“${reason}”`);
  expect(shown.tagName).toBe("BDI");
  expect(document.querySelector("strong, a[href*='evil']")).toBeNull();
});

test("an invisible or bidi control in the request line's reason shows as a token", async () => {
  await setupRequest(request({ reason: "Log in\u202e to X" }));
  expect(screen.getByText("“Log in⟨U+202E⟩ to X”").tagName).toBe("BDI");
});

test("a request from a previous day shows its date before the time; the full timestamp is its title", async () => {
  const d = new Date();
  d.setDate(d.getDate() - 3);
  d.setHours(11, 51, 0, 0);
  await setupRequest(request({ at: d.toISOString() }));
  const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const year = d.getFullYear() === new Date().getFullYear() ? "" : ` ${d.getFullYear()}`;
  const shown = `${d.getDate()} ${months[d.getMonth()]}${year}, 11:51`;
  expect(line(`Dev asked you\u00a0· ${shown}: “Log in to X”`)).toBeInTheDocument();
  expect(screen.getByText(shown)).toHaveAttribute("title", d.toLocaleString());
});

/** The line's box overflows its clamp (jsdom has no layout): what a long reason on a phone measures. */
function overflowing() {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.tagName === "P" ? 80 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.tagName === "P" ? 40 : 0;
  });
}

test("below md a long request line clamps to two lines with Show all, which expands it in place", async () => {
  overflowing();
  await setupRequest(request({ reason: "Log in to the vendor portal ".repeat(12).trim() }));
  const p = screen.getByText(/^“Log in to the vendor portal/).closest("p") as HTMLElement;
  // The clamp is below md only; from md up the line is whole.
  expect(p.className).toMatch(/(^|\s)max-md:line-clamp-2(\s|$)/);
  expect(p.className).not.toMatch(/(^|\s)line-clamp-2(\s|$)/);
  const more = screen.getByRole("button", { name: "Show all" });
  expect(more.className).toMatch(/md:hidden/);
  await userEvent.click(more);
  expect(p.className).not.toMatch(/line-clamp/);
  expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
});

test("a request line that fits has no Show all", async () => {
  await setupRequest(request());
  expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
});

// --- A setup that can't run the browser ---

/** The Browser view with the agent's summary cached, inside a router that knows the runner's page. */
async function setupUnsupported(runner?: { name: string; label: string }) {
  qc = new QueryClient();
  qc.setQueryData(sessionQueryOptions.queryKey, {
    user: {
      id: "u1",
      name: me.name,
      handle: "or",
      email: "or@example.com",
      ref: me.ref,
      onboarding: "done",
      chiefOfStaff: null,
    },
  } as Session);
  qc.setQueryData(agentDetailQueryOptions(agent.ref).queryKey, {
    agent: {
      ref: agent.ref,
      displayName: "Dev",
      browser: { state: "sleeping" },
      background: { tasks: [], crons: 0 },
      runner: runner ? { ...runner, status: "ready" } : null,
    },
  } as never);
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <Viewport.Provider agent={agent} available browserView>
            <BrowserView agentRef={agent.ref} />
          </Viewport.Provider>
        </TooltipProvider>
      </QueryClientProvider>
    ),
  });
  const stub = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null });
  const router = createRouter({
    routeTree: root.addChildren([stub("/settings/runners/$name")]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  await minted();
  act(() => lastWs().open());
  control({ phase: "watching", driver: null, you: "viewer" });
  browser("unsupported", { reason: "rootless", runner: "gpu-box" });
}

test("the frame shows only the heading and the reason when the browser can't run", async () => {
  await setupUnsupported({ name: "gpu-box", label: "gpu-box" });
  const frame = frameBox();
  expect(await within(frame).findByText("The browser can't run here")).toBeInTheDocument();
  expect(within(frame).getByText("gpu-box's Docker is rootless.")).toBeInTheDocument();
  expect(
    screen.queryByRole("link", { name: "Learn more about the built-in browser" }),
  ).not.toBeInTheDocument();
  expect(document.querySelector("[data-browser-chrome]")).toBeNull();
});

test("the browser-can't-run notice links to its runner", async () => {
  await setupUnsupported({ name: "gpu-box", label: "gpu-box" });
  const link = await within(frameBox()).findByRole("link", { name: "Open runner" });
  expect(link).toHaveAttribute("href", "/settings/runners/gpu-box");
});

test("the browser-can't-run notice has no Open runner link when the agent has no runner", async () => {
  await setupUnsupported();
  const frame = frameBox();
  expect(await within(frame).findByText("The browser can't run here")).toBeInTheDocument();
  expect(within(frame).queryByRole("link", { name: "Open runner" })).not.toBeInTheDocument();
});
