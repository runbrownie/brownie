import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startInstallWatch } from "@/features/install/install-state";
import { resetSheets } from "@/features/sheets/sheet-store";
import type { WsOptions } from "@/lib/ws";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";
import { embedShell } from "@/test/render-embedded";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: (_opts: WsOptions) => ({ close() {}, status: () => "connecting", send: () => true }),
}));

// The install prompt the menu offers in its own tab.
class InstallPrompt extends Event {
  prompt = async () => {};
  userChoice = Promise.resolve({ outcome: "dismissed" as const, platform: "web" });
}

beforeEach(() => {
  localStorage.clear();
  startInstallWatch();
  fakeMatchMedia.install(false);
  mockApi({
    "GET /api/agents?ended=exclude": () => json({ agents: [], running: { count: 0 } }),
    "GET /api/agents?ended=only": () => json({ agents: [], more: false, running: { count: 0 } }),
    "GET /api/shell": () =>
      json({
        contract: { version: 1, min: 1 },
        server: { version: "0.0.1" },
        origin: location.origin,
        team: { name: "mindmount", iconUrl: null, maskableIconUrl: null },
        push: { key: "k" },
        allowed: true,
        apps: { origins: [] },
      }),
  });
});
afterEach(() => {
  cleanup();
  resetSheets();
});

async function openUserMenu() {
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.click(screen.getByRole("button", { name: /Alice/ }));
  return screen.findByRole("menu");
}

test("in its own tab the user menu has Theme and Notifications", async () => {
  const menu = await openUserMenu();
  expect(within(menu).getByText("Theme")).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: /Notifications/ })).toBeInTheDocument();
  expect(within(menu).getByRole("menuitem", { name: "Sign out" })).toBeInTheDocument();
});

test("in its own tab the menu offers Install app when the browser can install", async () => {
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  act(() => {
    window.dispatchEvent(new InstallPrompt("beforeinstallprompt"));
  });
  await userEvent.click(screen.getByRole("button", { name: /Alice/ }));
  expect(await screen.findByRole("menuitem", { name: "Install app" })).toBeInTheDocument();
});

test("embedded, the user menu has no Install app or Theme, and Notifications opens the app's sheet", async () => {
  const shell = embedShell({ notifications: "off" });
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  act(() => {
    window.dispatchEvent(new InstallPrompt("beforeinstallprompt"));
  });
  await userEvent.click(screen.getByRole("button", { name: /Alice/ }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).queryByRole("menuitem", { name: "Install app" })).toBeNull();
  expect(within(menu).queryByText("Theme")).toBeNull();
  expect(within(menu).getByRole("menuitem", { name: "Sign out" })).toBeInTheDocument();
  await userEvent.click(within(menu).getByRole("menuitem", { name: /Notifications/ }));
  expect(shell.sent().map((m) => m.type)).toContain("open-notifications");
  expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
});

test.each([
  ["on", "On"],
  ["off", "Off"],
  ["blocked", "Blocked"],
  ["install-first", "Install first"],
] as const)("the Notifications item shows the app's state: %s", async (state, label) => {
  embedShell({ notifications: state });
  const menu = await openUserMenu();
  expect(within(menu).getByRole("menuitem", { name: /Notifications/ })).toHaveTextContent(label);
});

test("an unsupported device shows no state beside Notifications", async () => {
  embedShell({ notifications: "unsupported" });
  const menu = await openUserMenu();
  expect(within(menu).getByRole("menuitem", { name: /Notifications/ })).toHaveTextContent(
    /^Notifications$/,
  );
});

test("embedded, the sidebar header shows the team name, not the wordmark link", async () => {
  embedShell();
  renderApp("/inbox", alice);
  expect(await screen.findByText("mindmount")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Brownie" })).toBeNull();
});

test("in its own tab the header is the Brownie wordmark link", async () => {
  renderApp("/inbox", alice);
  expect(await screen.findByRole("link", { name: "Brownie" })).toBeInTheDocument();
  expect(screen.queryByText("mindmount")).toBeNull();
});

test("the phone team row opens the switcher and shows others' unread", async () => {
  fakeMatchMedia.install(true);
  const shell = embedShell({ othersUnread: 3 });
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.click(screen.getByRole("button", { name: /Open navigation/ }));
  const row = await screen.findByRole("button", { name: /switch workspace/i });
  expect(row).toHaveAccessibleName(/mindmount.*switch workspace.*3\s*unread in other workspaces/i);
  expect(row).toHaveTextContent("3");
  expect(row).toHaveTextContent("mindmount");
  await userEvent.click(row);
  expect(shell.sent().map((m) => m.type)).toContain("open-switcher");
});

test("on a phone with no unread the switcher row shows no count", async () => {
  fakeMatchMedia.install(true);
  embedShell({ othersUnread: 0 });
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  const row = await screen.findByRole("button", { name: /switch workspace/i });
  expect(row).not.toHaveTextContent(/\d/);
  expect(row).not.toHaveAccessibleName(/unread/i);
});

test("on a desktop the team row is not a button", async () => {
  embedShell({ othersUnread: 3 });
  renderApp("/inbox", alice);
  await screen.findByText("mindmount");
  expect(screen.queryByRole("button", { name: /Switch workspace/ })).toBeNull();
});

test("the page header's navigation button says other workspaces have unread", async () => {
  fakeMatchMedia.install(true);
  embedShell({ othersUnread: 1 });
  renderApp("/inbox", alice);
  expect(
    await screen.findByRole("button", { name: "Open navigation, other workspaces have unread" }),
  ).toBeInTheDocument();
});

test("the phone team row caps the unread count at 99+", async () => {
  fakeMatchMedia.install(true);
  embedShell({ othersUnread: 150 });
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await userEvent.click(screen.getByRole("button", { name: /Open navigation/ }));
  const row = await screen.findByRole("button", { name: /switch workspace/i });
  expect(row).toHaveTextContent("99+");
  expect(row).not.toHaveTextContent("150");
});

test("on a desktop the navigation button has no unread dot or label", async () => {
  fakeMatchMedia.install(false);
  embedShell({ othersUnread: 3 });
  renderApp("/inbox", alice);
  expect(await screen.findByRole("button", { name: "Toggle Sidebar" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /other workspaces have unread/ })).toBeNull();
});

test("with nothing unread elsewhere the navigation button keeps its name", async () => {
  fakeMatchMedia.install(true);
  embedShell({ othersUnread: 0 });
  renderApp("/inbox", alice);
  expect(await screen.findByRole("button", { name: "Toggle Sidebar" })).toBeInTheDocument();
});

const shellWithApps = (origins: string[]) => () =>
  json({
    contract: { version: 1, min: 1 },
    server: { version: "0.0.1" },
    origin: location.origin,
    team: { name: "mindmount", iconUrl: null, maskableIconUrl: null },
    push: { key: "k" },
    allowed: true,
    apps: { origins },
  });

test("with no allowed apps the user menu has no Open in the Brownie app", async () => {
  const menu = await openUserMenu();
  expect(within(menu).queryByRole("menuitem", { name: "Open in the Brownie app" })).toBeNull();
});

test("in its own tab, with allowed apps, the menu opens the minted link in a new tab", async () => {
  const api = mockApi({
    "GET /api/agents?ended=exclude": () => json({ agents: [], running: { count: 0 } }),
    "GET /api/agents?ended=only": () => json({ agents: [], more: false, running: { count: 0 } }),
    "GET /api/shell": shellWithApps(["https://web.runbrownie.com"]),
    "POST /api/shell/codes": () =>
      json({ url: "https://web.runbrownie.com/add#code=c1", expiresAt: "x" }, 201),
  });
  const tab = { opener: {} as unknown, close: vi.fn(), location: { replace: vi.fn() } };
  vi.stubGlobal(
    "open",
    vi.fn(() => tab),
  );
  const menu = await openUserMenu();
  await userEvent.click(
    await within(menu).findByRole("menuitem", { name: "Open in the Brownie app" }),
  );
  await vi.waitFor(() =>
    expect(tab.location.replace).toHaveBeenCalledWith("https://web.runbrownie.com/add#code=c1"),
  );
  expect(api.calls.some((c) => c.method === "POST" && c.url === "/api/shell/codes")).toBe(true);
});

test("embedded, the menu has no Open in the Brownie app", async () => {
  mockApi({
    "GET /api/agents?ended=exclude": () => json({ agents: [], running: { count: 0 } }),
    "GET /api/agents?ended=only": () => json({ agents: [], more: false, running: { count: 0 } }),
    "GET /api/shell": shellWithApps(["https://web.runbrownie.com"]),
  });
  embedShell();
  const menu = await openUserMenu();
  expect(within(menu).queryByRole("menuitem", { name: "Open in the Brownie app" })).toBeNull();
});

/** Opens the phone's nav drawer on `path` and returns its Main nav. */
async function openPhoneNav(path: string) {
  fakeMatchMedia.install(true);
  const utils = renderApp(path, alice);
  await userEvent.click(await screen.findByRole("button", { name: "Toggle Sidebar" }));
  const drawer = await screen.findByRole("dialog");
  return { ...utils, drawer, nav: within(drawer).getByRole("navigation", { name: "Main" }) };
}

const hrefs = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .map((l) => l.getAttribute("href"));

const MORE_PAGES = ["/library", "/schedules", "/usage", "/settings"];

test("on a phone the nav shows Inbox, Tasks and Projects, and More discloses the rest, remembered per browser", async () => {
  const first = await openPhoneNav("/inbox");
  const more = within(first.nav).getByRole("button", { name: "More" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  expect(hrefs(first.nav)).toEqual(["/inbox", "/tasks", "/projects"]);

  await userEvent.click(more);
  expect(more).toHaveAttribute("aria-expanded", "true");
  expect(hrefs(first.nav)).toEqual(["/inbox", "/tasks", "/projects", ...MORE_PAGES]);

  // A later visit in the same browser finds it open.
  cleanup();
  const again = await openPhoneNav("/tasks");
  expect(within(again.nav).getByRole("button", { name: "More" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  expect(hrefs(again.nav)).toEqual(["/inbox", "/tasks", "/projects", ...MORE_PAGES]);
});

test("on a phone More is open for the visit while one of its pages is current, without remembering it", async () => {
  const { nav, router } = await openPhoneNav("/skills");
  const more = within(nav).getByRole("button", { name: "More" });
  expect(more).toHaveAttribute("aria-expanded", "true");
  expect(within(nav).getByRole("link", { name: "Library" })).toHaveAttribute(
    "aria-current",
    "page",
  );

  // Closed by hand, it stays closed on this page.
  await userEvent.click(more);
  expect(more).toHaveAttribute("aria-expanded", "false");
  expect(within(nav).queryByRole("link", { name: "Library" })).toBeNull();

  // Another of its pages opens it again for that visit.
  await act(() => router.navigate({ to: "/usage" }));
  expect(more).toHaveAttribute("aria-expanded", "true");
  expect(within(nav).getByRole("link", { name: "Usage" })).toHaveAttribute("aria-current", "page");

  // Leaving its pages closes it again: the visit was never remembered.
  await act(() => router.navigate({ to: "/inbox" }));
  expect(more).toHaveAttribute("aria-expanded", "false");
  expect(hrefs(nav)).toEqual(["/inbox", "/tasks", "/projects"]);
});

test("on a phone More reopened by hand after closing it on one of its pages stays open after leaving", async () => {
  const { nav, router } = await openPhoneNav("/skills");
  const more = within(nav).getByRole("button", { name: "More" });
  await userEvent.click(more);
  expect(more).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(more);
  expect(more).toHaveAttribute("aria-expanded", "true");

  await act(() => router.navigate({ to: "/inbox" }));
  expect(more).toHaveAttribute("aria-expanded", "true");
  expect(hrefs(nav)).toEqual(["/inbox", "/tasks", "/projects", ...MORE_PAGES]);
});

test("on a phone Search is one icon button with no key hint, and it opens the palette", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  const { drawer } = await openPhoneNav("/inbox");
  const search = within(drawer).getByRole("button", { name: "Search" });
  expect(search).toHaveTextContent(/^$/);
  await userEvent.click(search);
  expect(await screen.findByRole("dialog", { name: "Search" })).toBeInTheDocument();
});

test("on a desktop the nav has no More: all seven sections are rows", async () => {
  renderApp("/inbox", alice);
  const nav = await screen.findByRole("navigation", { name: "Main" });
  expect(within(nav).queryByRole("button", { name: "More" })).toBeNull();
  expect(hrefs(nav)).toEqual(["/inbox", "/tasks", "/projects", ...MORE_PAGES]);
});
