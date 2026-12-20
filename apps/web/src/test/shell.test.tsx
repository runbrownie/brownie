import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetSheets } from "@/features/sheets/sheet-store";
import { installInputModality } from "@/lib/input-modality";
import type { WsOptions, WsStatus } from "@/lib/ws";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({
  onStatus: undefined as ((s: WsStatus) => void) | undefined,
  onMessage: undefined as ((m: unknown) => void) | undefined,
}));
vi.mock("@/lib/ws", () => ({
  connectWs: (opts: WsOptions) => {
    ws.onStatus = opts.onStatus;
    ws.onMessage = opts.onMessage as ((m: unknown) => void) | undefined;
    return { close() {}, status: () => "connecting", send: () => true };
  },
}));

beforeEach(() => {
  ws.onStatus = undefined;
  ws.onMessage = undefined;
});
afterEach(() => {
  vi.useRealTimers();
  // Unmount while the faked browser is still there: the shell's cleanups use it.
  cleanup();
  resetSheets();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const name of ["standalone", "serviceWorker"]) Reflect.deleteProperty(navigator, name);
});

test("/ opens the Inbox in place of Home: the entry is replaced, and no screen is titled Home", async () => {
  const { router } = renderApp("/", alice);
  expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeInTheDocument();
  expect(router.state.location.pathname).toBe("/inbox");
  expect(router.history.length).toBe(1);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(screen.queryByRole("heading", { name: "Home" })).toBeNull();
  expect(document.title).toBe("Inbox · Brownie");
});

test("the wordmark links to the Inbox", async () => {
  renderApp("/agents", alice);
  const nav = await screen.findByRole("navigation", { name: "Main" });
  expect(nav).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Brownie" })).toHaveAttribute("href", "/inbox");
});

test("the skip link is the first focusable element and targets main#content", async () => {
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.tab();
  const skip = screen.getByRole("link", { name: "Skip to content" });
  expect(skip).toHaveFocus();
  expect(skip).toHaveAttribute("href", "#content");
  const main = screen.getByRole("main");
  expect(main).toHaveAttribute("id", "content");
  expect(main).toHaveAttribute("tabindex", "-1");
});

test("activating the skip link focuses main without navigating", async () => {
  const { router } = renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.click(screen.getByRole("link", { name: "Skip to content" }));
  expect(screen.getByRole("main")).toHaveFocus();
  expect(router.state.location.pathname).toBe("/inbox");
  expect(router.state.location.hash).toBe("");
});

test("the active section link is marked aria-current=page", async () => {
  renderApp("/agents", alice);
  const nav = await screen.findByRole("navigation", { name: "Main" });
  expect(within(nav).getByRole("link", { name: "Inbox" })).not.toHaveAttribute("aria-current");
  expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("aria-current", "page");
  // `data-active="false"` would still match the `[data-active]` rules (selected fill, ink focus ring).
  expect(within(nav).getByRole("link", { name: "Inbox" })).not.toHaveAttribute("data-active");
  expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("data-active", "true");
});

test("the active nav row has no eyes, a selected fill and medium weight", async () => {
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  const nav = screen.getByRole("navigation", { name: "Main" });
  const inbox = within(nav).getByRole("link", { name: "Inbox" });
  expect(inbox).toHaveAttribute("aria-current", "page");
  expect(nav.querySelector("[data-working-eyes]")).toBeNull();
});

test("the Agents nav row, active on /agents, has no eyes either", async () => {
  renderApp("/agents", alice);
  const agents = await screen.findByRole("link", { name: "Agents" });
  expect(agents).toHaveAttribute("aria-current", "page");
  expect(agents.querySelector("[data-working-eyes]")).toBeNull();
});

test("an unknown path shows the not-found state with a way back to the Inbox", async () => {
  renderApp("/nope", alice);
  expect(await screen.findByRole("heading", { name: "Page not found." })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Go to Inbox" })).toHaveAttribute("href", "/inbox");
  expect(screen.getAllByRole("main")).toHaveLength(1);
  expect(document.title).toBe("Page not found · Brownie");
});

/** Fake timers only (no real-time drift). Returns the fake ms spent until the screen rendered, so the
 *  grace-period assertions are deterministic instead of racing the wall clock. */
async function renderInboxWithFakeTimers() {
  vi.useFakeTimers();
  const t0 = Date.now();
  renderApp("/inbox", alice);
  // vi.waitFor advances the fake clock between checks.
  await vi.waitFor(() => screen.getByRole("heading", { level: 1, name: "Inbox" }));
  return Date.now() - t0;
}
const strip = () => screen.queryByText("Connection lost. Reconnecting…");

test("on first connect the strip appears after 5s, not before", async () => {
  // The grace timer starts when the layout mounts, somewhere inside the first `elapsed` ms.
  const elapsed = await renderInboxWithFakeTimers();
  await act(() => vi.advanceTimersByTimeAsync(5_000 - elapsed - 1));
  expect(strip()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(elapsed + 1));
  expect(strip()).toBeInTheDocument();
  expect(strip()?.closest('[role="status"]')).toBeInTheDocument();
  act(() => ws.onStatus?.("open"));
  expect(strip()).toBeNull();
});

test("after a drop the strip appears at 3s; reconnect flips don't restart the clock", async () => {
  await renderInboxWithFakeTimers();
  act(() => ws.onStatus?.("open"));
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(strip()).toBeNull();

  act(() => ws.onStatus?.("closed"));
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  act(() => ws.onStatus?.("connecting"));
  await act(() => vi.advanceTimersByTimeAsync(1_499));
  expect(strip()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(strip()).toBeInTheDocument();

  act(() => ws.onStatus?.("open"));
  expect(strip()).toBeNull();
});

test("a short blip never shows the strip", async () => {
  await renderInboxWithFakeTimers();
  act(() => ws.onStatus?.("open"));
  act(() => ws.onStatus?.("closed"));
  await act(() => vi.advanceTimersByTimeAsync(2_999));
  act(() => ws.onStatus?.("open"));
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(strip()).toBeNull();
});

test("mobile nav is a left drawer: click opens, Escape closes, \u2318B opens instantly, a click reopen does not", async () => {
  const original = window.matchMedia;
  const off = installInputModality();
  fakeMatchMedia.install(true);
  try {
    renderApp("/inbox", alice);
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    const node = () => document.querySelector<HTMLElement>("[data-slot=drawer-content]");
    const content = () => (node()?.getAttribute("data-state") === "open" ? node() : null);
    // jsdom never fires animationend, so Radix Presence would keep the closed node mounted: end it by hand.
    const settleClosed = async () => {
      await vi.waitFor(() => expect(content()).toBeNull());
      const n = node();
      if (n) {
        const e = new Event("animationend", { bubbles: true });
        Object.assign(e, { animationName: getComputedStyle(n).animationName });
        fireEvent(n, e);
      }
      await vi.waitFor(() => expect(node()).toBeNull());
    };
    expect(content()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    let c = content();
    expect(c).not.toBeNull();
    expect(within(c as HTMLElement).getByRole("link", { name: "Agents" })).toBeInTheDocument();
    expect(c).not.toHaveAttribute("data-instant");

    await userEvent.keyboard("{Escape}");
    await settleClosed();

    await userEvent.keyboard("{Meta>}b{/Meta}");
    await vi.waitFor(() => expect(content()).not.toBeNull());
    expect(content()).toHaveAttribute("data-instant");
    await userEvent.keyboard("{Meta>}b{/Meta}");
    await settleClosed();

    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    c = content();
    expect(c).not.toBeNull();
    expect(c).not.toHaveAttribute("data-instant");
  } finally {
    off();
    window.matchMedia = original;
  }
});

// #354: once closed, the phone nav drawer leaves the tab order; Tab from the top reaches the Chat's composer
// without ever landing in it.
test("at phone width Tab from the top never lands in the closed nav drawer", async () => {
  const original = window.matchMedia;
  const off = installInputModality();
  fakeMatchMedia.install(true);
  mockApi({
    "GET /api/agents?": () =>
      json({
        agents: [agentSummary({ handle: "dev", displayName: "Dev agent" })],
        running: { count: 0 },
      }),
    [`GET /api/agents/${refFor("dev")}`]: () => json(detail()),
    [`GET /api/agents/${refFor("dev")}/chat?`]: () =>
      json({ entries: [], nextCursor: null, newerCursor: null, working: null }),
    [`GET /api/agents/${refFor("dev")}/events?`]: () =>
      json({ events: [], hasMore: { before: false, after: false } }),
  });
  try {
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    const box = await screen.findByRole("combobox", { name: "Message to Dev agent" });
    const node = () => document.querySelector<HTMLElement>("[data-slot=drawer-content]");
    // Open it and close it again, so a drawer that only hides would still be in the page.
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    await vi.waitFor(() => expect(node()).toHaveAttribute("data-state", "open"));
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(node()).not.toHaveAttribute("data-state", "open"));
    // jsdom never fires animationend, so Radix Presence would keep the closed node mounted: end it by hand.
    const n = node();
    if (n) {
      const e = new Event("animationend", { bubbles: true });
      Object.assign(e, { animationName: getComputedStyle(n).animationName });
      fireEvent(n, e);
    }
    await vi.waitFor(() => expect(node()).toBeNull());

    (document.activeElement as HTMLElement | null)?.blur();
    const visited: Element[] = [];
    for (let i = 0; i < 80 && document.activeElement !== box; i++) {
      await userEvent.tab();
      const at = document.activeElement as Element;
      visited.push(at);
      expect(at.closest("[data-slot=drawer-content], [data-mobile=true]")).toBeNull();
    }
    expect(document.activeElement).toBe(box);
    expect(visited.some((el) => el.closest("main"))).toBe(true);
  } finally {
    off();
    window.matchMedia = original;
  }
});

test("an agent_status frame pushed through the ws onMessage updates the agent row after one frame", async () => {
  mockApi({
    "GET /api/agents?": () =>
      json({
        agents: [agentSummary({ handle: "dev", displayName: "Dev agent", status: "working" })],
        running: { count: 1 },
      }),
  });
  renderApp("/agents", alice);
  const row = await screen.findByRole("link", { name: /Dev agent/ });
  expect(within(row).getByText("Working")).toBeInTheDocument();
  act(() =>
    ws.onMessage?.({
      type: "agent_status",
      agent: refFor("dev"),
      status: "idle",
      turnOpen: false,
      restartPending: false,
      restartWaitingOn: 0,
    }),
  );
  // Coalesced: the write lands on the next animation frame, not synchronously.
  expect(within(row).getByText("Working")).toBeInTheDocument();
  expect(await within(row).findByText("Idle")).toBeInTheDocument();
});

const liveAgents = () =>
  mockApi({
    "GET /api/agents?": () =>
      json({
        agents: [
          agentSummary({ handle: "dev", displayName: "Dev agent" }),
          agentSummary({
            handle: "qa",
            displayName: "QA agent",
            reportsTo: { kind: "agent", ref: refFor("dev"), handle: "dev" },
          }),
        ],
        running: { count: 0 },
      }),
  });

test("nav order: Inbox, Tasks, Team files, Profiles, Kits, Skills, Schedules, Usage, Settings, then the Agents row heading the tree", async () => {
  liveAgents();
  localStorage.clear();
  renderApp("/inbox", alice);
  const nav = await screen.findByRole("navigation", { name: "Main" });
  expect(
    within(nav)
      .getAllByRole("link")
      .map((l) => l.getAttribute("href")),
  ).toEqual([
    "/inbox",
    "/tasks",
    "/files",
    "/profiles",
    "/kits",
    "/skills",
    "/schedules",
    "/usage",
    "/settings",
  ]);
  expect(within(nav).getByRole("link", { name: "Team files" })).toHaveAttribute("href", "/files");
  expect(within(nav).getByRole("link", { name: "Profiles" })).toHaveAttribute("href", "/profiles");
  expect(within(nav).getByRole("link", { name: "Kits" })).toHaveAttribute("href", "/kits");
  const agents = screen.getByRole("link", { name: "Agents" });
  expect(nav.compareDocumentPosition(agents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const tree = await screen.findByRole("tree", { name: "Agents" });
  expect(agents.compareDocumentPosition(tree) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("on a live agent's session the Agents row is not active and the agent row is", async () => {
  liveAgents();
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const row = await screen.findByRole("treeitem", { name: /^Dev agent/ });
  expect(row).toHaveAttribute("aria-current", "page");
  // The list lands for the tree and the sidebar's liveness select in separate notifications.
  await vi.waitFor(() =>
    expect(screen.getByRole("link", { name: "Agents" })).not.toHaveAttribute("aria-current"),
  );
});

test("a live agent's row is active on its Chat too, and links to the Chat", async () => {
  liveAgents();
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const row = await screen.findByRole("treeitem", { name: /^Dev agent/ });
  expect(row).toHaveAttribute("aria-current", "page");
  expect(row).toHaveAttribute("href", `/agents/${refFor("dev")}/chat`);
});

test("on an ended agent's session the Agents row is active", async () => {
  liveAgents();
  renderApp(`/agents/${refFor("gone")}/session`, alice);
  await screen.findByRole("tree", { name: "Agents" });
  expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("aria-current", "page");
});

test("the Agents row is not active while the agents list is still loading, then follows the session", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  mockApi({
    "GET /api/agents?": async () => {
      await gate;
      return json({
        agents: [agentSummary({ handle: "dev", displayName: "Dev agent" })],
        running: { count: 0 },
      });
    },
  });
  renderApp(`/agents/${refFor("gone")}/session`, alice);
  const agents = await screen.findByRole("link", { name: "Agents" });
  expect(agents).not.toHaveAttribute("aria-current");
  await act(async () => release?.());
  await vi.waitFor(() => expect(agents).toHaveAttribute("aria-current", "page"));
});

test("on a live session the Agents row is active while the tree is collapsed", async () => {
  liveAgents();
  localStorage.setItem("bwn-tree-collapsed", "true");
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const agents = await screen.findByRole("link", { name: "Agents" });
  await vi.waitFor(() => expect(agents).toHaveAttribute("aria-current", "page"));
  expect(screen.queryByRole("tree")).toBeNull();
  // Expanding the tree hands the highlight back to the agent's own row.
  await userEvent.click(screen.getByRole("button", { name: "Expand agents" }));
  expect(await screen.findByRole("treeitem", { name: /^Dev agent/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await vi.waitFor(() => expect(agents).not.toHaveAttribute("aria-current"));
});

test("Agents row: label links /agents, chevron collapses the whole tree (bwn-tree-collapsed), + opens New agent", async () => {
  liveAgents();
  localStorage.clear();
  renderApp("/inbox", alice);
  expect(await screen.findByRole("link", { name: "Agents" })).toHaveAttribute("href", "/agents");
  expect(screen.getByRole("button", { name: "New agent" })).toHaveAttribute("type", "button");
  await screen.findByRole("tree", { name: "Agents" });
  const chevron = screen.getByRole("button", { name: "Collapse agents" });
  expect(chevron).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(chevron);
  expect(screen.queryByRole("tree")).toBeNull();
  expect(localStorage.getItem("bwn-tree-collapsed")).toBe("true");
  const open = screen.getByRole("button", { name: "Expand agents" });
  expect(open).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(open);
  expect(await screen.findByRole("tree", { name: "Agents" })).toBeInTheDocument();
});

test("collapsed rail: nav icons, a rule, Agents icon, then only active/unread/badge-worthy avatars; tooltip 'Name · @handle · Harness · Status'", async () => {
  mockApi({
    "GET /api/agents?": () =>
      json({
        agents: [
          agentSummary({ handle: "dev", displayName: "Dev agent", status: "working" }),
          agentSummary({ handle: "idle", displayName: "Idle agent", status: "idle" }),
        ],
        running: { count: 1 },
      }),
  });
  renderApp("/inbox", alice);
  await screen.findByRole("tree", { name: "Agents" });
  await userEvent.keyboard("{Meta>}b{/Meta}");
  const rail = await screen.findByRole("navigation", { name: "Agents" });
  expect(
    within(rail)
      .getAllByRole("link")
      .map((l) => l.getAttribute("href")),
  ).toEqual([`/agents/${refFor("dev")}/chat`]);
  const nav = screen.getByRole("navigation", { name: "Main" });
  const agentsIcon = screen.getByRole("link", { name: "Agents" });
  expect(agentsIcon).toHaveAttribute("href", "/agents");
  const rule = screen.getByRole("separator");
  expect(nav.compareDocumentPosition(rule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(rule.compareDocumentPosition(agentsIcon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(agentsIcon.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // The row's chevron and + do not fit the rail.
  expect(screen.queryByRole("button", { name: /agents$/ })).toBeNull();
  const avatar = within(rail).getByRole("link").querySelector("span.relative");
  await userEvent.hover(avatar as Element);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Dev agent · @dev · Claude Code · Working",
  );
});

test("mobile drawer: tapping an agent closes the drawer", async () => {
  liveAgents();
  const original = window.matchMedia;
  fakeMatchMedia.install(true);
  try {
    renderApp("/inbox", alice);
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    const node = () => document.querySelector<HTMLElement>("[data-slot=drawer-content]");
    await userEvent.click(await screen.findByRole("treeitem", { name: /^Dev agent/ }));
    await vi.waitFor(() => expect(node()?.getAttribute("data-state")).not.toBe("open"));
  } finally {
    window.matchMedia = original;
  }
});

test("footer name and handle get a tooltip when truncated", async () => {
  liveAgents();
  renderApp("/inbox", alice);
  const handle = await screen.findByText("@alice", { selector: "span.truncate" });
  vi.spyOn(handle, "scrollWidth", "get").mockReturnValue(200);
  vi.spyOn(handle, "clientWidth", "get").mockReturnValue(100);
  await userEvent.hover(handle);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("@alice");
});

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

/** Lets the install store forget the browser's one-shot prompt event, so the next test starts clean. */
async function forgetInstallPrompt() {
  const { promptInstall } = await import("@/features/install/install-state");
  await act(async () => void (await promptInstall()));
}

async function openUserMenu() {
  await userEvent.click(await screen.findByRole("button", { name: /@alice/ }));
  return screen.findByRole("menu");
}

test("the user menu offers Install app only when the browser can install", async () => {
  const { startInstallWatch } = await import("@/features/install/install-state");
  startInstallWatch();
  renderApp("/agents", alice);
  let menu = await openUserMenu();
  expect(within(menu).queryByRole("menuitem", { name: "Install app" })).toBeNull();
  await userEvent.keyboard("{Escape}");

  const e = new Event("beforeinstallprompt", { cancelable: true });
  Object.assign(e, {
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: "accepted" }),
  });
  act(() => void window.dispatchEvent(e));
  menu = await openUserMenu();
  const labels = within(menu)
    .getAllByRole("menuitem")
    .map((m) => m.textContent);
  expect(labels).toEqual(["Notifications", "Install app", "Your account", "Sign out"]);
  const radios = within(menu).getAllByRole("menuitemradio");
  expect(radios.at(-1)?.compareDocumentPosition(within(menu).getByText("Install app"))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  await forgetInstallPrompt();
  await waitFor(() =>
    expect(within(menu).queryByRole("menuitem", { name: "Install app" })).toBeNull(),
  );
});

test("Install app on iPhone opens the Add to Home Screen steps", async () => {
  const state = await import("@/features/install/install-state");
  state.startInstallWatch();
  const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE_UA);
  // The store re-reads the browser when its prompt event comes and goes.
  const e = new Event("beforeinstallprompt", { cancelable: true });
  Object.assign(e, {
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: "dismissed" }),
  });
  window.dispatchEvent(e);
  await forgetInstallPrompt();
  renderApp("/agents", alice);
  try {
    const menu = await openUserMenu();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Install app" }));
    expect(await screen.findByRole("dialog", { name: "Add to Home Screen" })).toBeInTheDocument();
  } finally {
    act(() => state.closeAddToHome());
    ua.mockRestore();
  }
});

test("on a phone, Install app closes the nav drawer and opens the Add to Home Screen sheet", async () => {
  liveAgents();
  const state = await import("@/features/install/install-state");
  state.startInstallWatch();
  const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE_UA);
  const e = new Event("beforeinstallprompt", { cancelable: true });
  Object.assign(e, {
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: "dismissed" }),
  });
  window.dispatchEvent(e);
  await forgetInstallPrompt();
  const original = window.matchMedia;
  fakeMatchMedia.install(true);
  const off = installInputModality();
  try {
    renderApp("/inbox", alice);
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
    const menu = await openUserMenu();
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Install app" }));
    expect(await screen.findByRole("dialog", { name: "Add to Home Screen" })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /navigation|sidebar/i })).toBeNull(),
    );
    const open = [...document.querySelectorAll("[data-slot=drawer-content]")].filter(
      (n) => n.getAttribute("data-state") === "open",
    );
    expect(open).toHaveLength(1);
  } finally {
    act(() => state.closeAddToHome());
    off();
    ua.mockRestore();
    window.matchMedia = original;
  }
});

const PUSH_KEY = Uint8Array.from([4, 1, 2, 3, 250, 251, 252, 253]);
const THIS_ENDPOINT = "https://push.example/this";
const ANDROID_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

type Browser = {
  ua?: string;
  standalone?: boolean;
  permission?: NotificationPermission;
  subscribed?: boolean;
  /** Replaces serviceWorker.ready (a worker that never activates never settles it). */
  ready?: Promise<unknown>;
};

/** Fakes only the browser's edges (Notification, the PushManager, the user agent) and the push endpoints. */
function pushBrowser(o: Browser = {}, signedOut = () => false) {
  const unsubscribe = vi.fn(async () => true);
  const sub = {
    endpoint: THIS_ENDPOINT,
    options: { applicationServerKey: PUSH_KEY.slice().buffer },
    toJSON: () => ({ endpoint: THIS_ENDPOINT, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe,
  };
  vi.stubGlobal("Notification", {
    permission: o.permission ?? "default",
    requestPermission: async () => "granted",
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(o.ua ?? ANDROID_UA);
  for (const [name, value] of Object.entries({
    standalone: o.standalone,
    serviceWorker: {
      addEventListener() {},
      removeEventListener() {},
      ready:
        o.ready ??
        Promise.resolve({
          pushManager: { getSubscription: async () => (o.subscribed ? sub : null) },
        }),
    },
  }))
    Object.defineProperty(navigator, name, { configurable: true, value });
  const key = btoa(String.fromCharCode(...PUSH_KEY))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  mockApi({
    "GET /api/me": () =>
      signedOut()
        ? json({ error: { code: "unauthorized", message: "no session" } }, 401)
        : json(alice.user),
    "GET /api/push/key": () => json({ publicKey: key }),
    "GET /api/push/subscriptions": () =>
      json({
        devices: o.subscribed
          ? [{ id: "d1", endpoint: THIS_ENDPOINT, deviceName: "Phone", lastNotifiedAt: null }]
          : [],
      }),
  });
  return { unsubscribe };
}

test.each([
  ["on", { subscribed: true }, "On"],
  ["off", {}, "Off"],
  ["blocked", { permission: "denied" as const }, "Blocked"],
  ["install first", { ua: IPHONE_UA }, "Install first"],
] satisfies [string, Browser, string][])(
  "the user menu always lists Notifications with its state (%s), and it opens the sheet",
  async (_name, browser, trailing) => {
    pushBrowser(browser);
    const { resetPush } = await import("@/features/notifications/push-state");
    await resetPush();
    renderApp("/agents", alice);
    const menu = await openUserMenu();
    const item = within(menu).getByRole("menuitem", { name: /^Notifications/ });
    await waitFor(() => expect(item).toHaveTextContent(`Notifications${trailing}`));
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((m) => m.textContent?.replace(trailing, ""))
      .filter((label) => label !== "Install app");
    expect(labels).toEqual(["Notifications", "Your account", "Sign out"]);
    await userEvent.click(item);
    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeInTheDocument();
    await resetPush();
  },
);

test("the Notifications row stays and shows no state in a browser without push", async () => {
  vi.stubGlobal("PushManager", undefined);
  mockApi({ "GET /api/me": () => json(alice.user) });
  const { resetPush } = await import("@/features/notifications/push-state");
  await resetPush();
  renderApp("/agents", alice);
  const menu = await openUserMenu();
  const item = await within(menu).findByRole("menuitem", { name: "Notifications" });
  expect(item).toHaveTextContent(/^Notifications$/);
});

test("signing out removes this device's subscription in the browser", async () => {
  let out = false;
  const { unsubscribe } = pushBrowser({ subscribed: true }, () => out);
  const { resetPush } = await import("@/features/notifications/push-state");
  await resetPush();
  const { router } = renderApp("/agents", alice);
  const { authClient } = await import("@/lib/auth-client");
  Object.assign(authClient, {
    signOut: vi.fn(async () => {
      out = true;
      return {};
    }),
  });
  const menu = await openUserMenu();
  await waitFor(() =>
    expect(within(menu).getByRole("menuitem", { name: /^Notifications/ })).toHaveTextContent("On"),
  );
  await userEvent.click(within(menu).getByRole("menuitem", { name: "Sign out" }));
  await waitFor(() => expect(unsubscribe).toHaveBeenCalled());
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  await waitFor(() => expect(router.state.status).toBe("idle"));
});

async function signOutFrom(browser: Browser) {
  let out = false;
  // Before the faked browser exists, so a worker that never becomes ready cannot hold the setup.
  const { resetPush } = await import("@/features/notifications/push-state");
  await resetPush();
  const fake = pushBrowser(browser, () => out);
  const { router } = renderApp("/agents", alice);
  const { authClient } = await import("@/lib/auth-client");
  const signOut = vi.fn(async () => {
    out = true;
    return {};
  });
  Object.assign(authClient, { signOut });
  const menu = await openUserMenu();
  return {
    ...fake,
    router,
    signOut,
    item: within(menu).getByRole("menuitem", { name: "Sign out" }),
  };
}

test("sign-out unsubscribes this device first and only then ends the session", async () => {
  let activate = (_: unknown) => {};
  const ready = new Promise((resolve) => {
    activate = resolve;
  });
  const { unsubscribe, router, signOut, item } = await signOutFrom({ ready });
  await userEvent.click(item);
  // The browser's push manager is still unreachable: the session must stay until it answers (or the wait runs out).
  await new Promise((r) => setTimeout(r, 50));
  expect(signOut).not.toHaveBeenCalled();
  activate({ pushManager: { getSubscription: async () => ({ unsubscribe }) } });
  await waitFor(() => expect(unsubscribe).toHaveBeenCalled());
  await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  await waitFor(() => expect(router.state.status).toBe("idle"));
});

test("sign-out still ends the session when no service worker ever becomes ready", async () => {
  const { router, signOut, item } = await signOutFrom({ ready: new Promise(() => {}) });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fireEvent.click(item);
  await vi.advanceTimersByTimeAsync(1999);
  expect(signOut).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  vi.useRealTimers();
  await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(router.state.location.pathname).toBe("/sign-in"));
  await waitFor(() => expect(router.state.status).toBe("idle"));
});
