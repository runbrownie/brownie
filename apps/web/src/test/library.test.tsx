import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hostGroup, library, skill } from "@/features/skills/fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { alice, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

const KIT = {
  name: "github",
  displayName: "GitHub",
  description: "GitHub access",
  valid: true,
  issues: 0,
  carriedBy: { agents: 0, profiles: 0 },
};

const PROFILE = {
  name: "dev",
  issues: [],
  avatar: { version: null, tooLarge: false },
  spawnableBy: [],
  config: {
    displayName: "Dev",
    description: "Develops",
    runner: "this-machine-host",
    harness: "claude",
    permissionMode: "auto",
    skills: [],
    kits: [],
    secrets: {},
    env: {},
  },
  files: [
    { file: "profile.yaml", content: "name: dev\ndisplay_name: Dev\n", hash: "h1" },
    { file: "AGENTS.md", content: "# Dev\n", hash: "h2" },
    { file: "settings.json", content: null, hash: null },
    { file: "mcp.json", content: null, hash: null },
  ],
};

let api: ReturnType<typeof mockApi>;

beforeEach(() => {
  localStorage.clear();
  fakeMatchMedia.install(false);
  api = mockApi({
    "GET /api/agents?": () => json({ agents: [], more: false, running: { count: 0 } }),
    "GET /api/profiles": () => json({ dir: "/d", profiles: [] }),
    "GET /api/profiles/dev": () => json({ profile: PROFILE }),
    "GET /api/profiles/dev/config": () => json({ error: { code: "internal", message: "no" } }, 500),
    "GET /api/kits": () => json({ kits: [KIT] }),
    "GET /api/kits/github": () =>
      json({
        kit: {
          ...KIT,
          files: [
            { file: "kit.yaml", content: "display_name: GitHub\n", hash: "h1" },
            { file: "mcp.json", content: null, hash: null },
          ],
          issues: [],
          config: { display_name: "GitHub" },
          bundledSkills: [],
          carriers: { agents: [], profiles: [] },
        },
      }),
    "GET /api/library/skills": () => json(library([hostGroup([skill("lint")])])),
    "GET /api/host": () => json({ platform: "linux", hostname: "box", home: "/home/me", sep: "/" }),
  });
});
afterEach(() => vi.restoreAllMocks());

const tabs = () => screen.findByRole("navigation", { name: "Library" });
const row = async () =>
  within(await screen.findByRole("navigation", { name: "Main" })).getByRole("link", {
    name: "Library",
  });

test.each([
  ["/profiles", "Profiles", ["Import", "New profile"]],
  ["/kits", "Kits", ["Import", "New kit"]],
  ["/skills", "Skills", ["Check for updates", "Add skills"]],
])("%s is the Library page on its tab, with that tab's actions", async (path, tab, actions) => {
  renderApp(path, alice);
  await screen.findByRole("heading", { level: 1, name: "Library" });
  const links = within(await tabs()).getAllByRole("link");
  expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
    ["Profiles", "/profiles"],
    ["Kits", "/kits"],
    ["Skills", "/skills"],
  ]);
  expect(
    links.filter((l) => l.getAttribute("aria-current") === "page").map((l) => l.textContent),
  ).toEqual([tab]);
  const header = screen.getByRole("heading", { level: 1 }).closest("header") as HTMLElement;
  // The sidebar's toggle comes first on every page.
  const names = within(header)
    .getAllByRole("button")
    .slice(1)
    .map((b) => b.getAttribute("aria-label") ?? b.textContent);
  expect(names).toEqual(actions);
  expect(document.title).toBe(`${tab} · Library · Brownie`);
  expect(await row()).toHaveAttribute("aria-current", "page");
});

test("a tab chosen from the keyboard keeps focus on it", async () => {
  const { router } = renderApp("/profiles", alice);
  const kits = within(await tabs()).getByRole("link", { name: "Kits" });
  kits.focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe("/kits"));
  await screen.findByText("GitHub");
  const focused = within(await tabs()).getByRole("link", { name: "Kits" });
  expect(focused).toHaveFocus();
  expect(focused).toHaveAttribute("aria-current", "page");
});

test("while a tab's list is still loading, exactly one tab is current and the strip stays usable", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  api.on("GET /api/library/skills", async () => {
    await gate;
    return json(library([hostGroup([skill("lint")])]));
  });
  renderApp("/profiles", alice);
  const strip = await tabs();
  await userEvent.click(within(strip).getByRole("link", { name: "Skills" }));
  const current = () =>
    within(strip)
      .getAllByRole("link")
      .filter((l) => l.getAttribute("aria-current") === "page")
      .map((l) => l.textContent);
  await waitFor(() => expect(current()).toEqual(["Skills"]));
  // The header's actions stay those of the list still on screen.
  expect(screen.getAllByRole("button", { name: "New profile" })[0]).toBeInTheDocument();
  release();
  await screen.findByRole("button", { name: "Add skills" });
  expect(current()).toEqual(["Skills"]);
});

test.each([
  ["/kits/github", "← Kits", "/kits", "GitHub"],
  ["/profiles/dev", "← Profiles", "/profiles", "Dev"],
])(
  "%s keeps the Library row current, shows no tabs, and its back link opens its own tab",
  async (path, label, list, title) => {
    // Skills was used last: the back link still goes to the page's own list.
    localStorage.setItem("bwn-library-tab", "skills");
    const { router } = renderApp(path, alice);
    const back = await screen.findByRole("link", { name: label });
    expect(await row()).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("navigation", { name: "Library" })).toBeNull();
    await waitFor(() => expect(document.title).toBe(`${title} · Library · Brownie`));
    await userEvent.click(back);
    await waitFor(() => expect(router.state.location.pathname).toBe(list));
  },
);

test.each([
  ["/kits/github", "GET /api/kits/github", "Couldn't load this kit.", "← Kits"],
  ["/profiles/dev", "GET /api/profiles/dev", "Couldn't load this profile.", "← Profiles"],
])("%s that fails to load still has its way back", async (path, call, line, label) => {
  api.on(call, () => json({ error: { code: "internal", message: "boom" } }, 500));
  renderApp(path, alice);
  expect(await screen.findByText(line)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
});

test("/library opens the tab used last in this browser, on a later visit too", async () => {
  const first = renderApp("/kits", alice);
  await tabs();
  first.unmount();
  const { router } = renderApp("/library", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/kits"));
});

test("opening a detail page doesn't change the last tab", async () => {
  localStorage.setItem("bwn-library-tab", "skills");
  const { router } = renderApp("/kits/github", alice);
  await screen.findByRole("link", { name: "← Kits" });
  await act(() => router.navigate({ to: "/library" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills"));
});

test.each([
  ["nothing stored", null],
  ["an unknown value", "plugins"],
  ["an object's own key", "constructor"],
])("/library opens Profiles with %s", async (_name, stored) => {
  if (stored !== null) localStorage.setItem("bwn-library-tab", stored);
  const { router } = renderApp("/library", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/profiles"));
});

test("/library works while browser storage is blocked", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  const { router } = renderApp("/library", alice);
  await waitFor(() => expect(router.state.location.pathname).toBe("/profiles"));
  await screen.findByRole("heading", { level: 1, name: "Library" });
});

test("the Library row replaces itself with the last tab, so Back returns to the page before it", async () => {
  localStorage.setItem("bwn-library-tab", "kits");
  const { router } = renderApp("/inbox", alice);
  await userEvent.click(await row());
  await waitFor(() => expect(router.state.location.pathname).toBe("/kits"));
  await tabs();
  act(() => router.history.back());
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  expect(router.state.location.pathname).toBe("/inbox");
});

test("g l opens Library on its last tab", async () => {
  localStorage.setItem("bwn-library-tab", "skills");
  const { router } = renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  fireEvent.keyDown(document.body, { key: "g" });
  fireEvent.keyDown(document.body, { key: "l" });
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills"));
});

const palette = async () => {
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  await userEvent.click(within(dialog).getByRole("option", { name: "Library" }));
};

test("the palette's Library opens the last tab", async () => {
  localStorage.setItem("bwn-library-tab", "kits");
  const { router } = renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await palette();
  await waitFor(() => expect(router.state.location.pathname).toBe("/kits"));
});

test.each([
  ["the sidebar row", async () => userEvent.click(await row())],
  [
    "g l",
    async () => {
      fireEvent.keyDown(document.body, { key: "g" });
      fireEvent.keyDown(document.body, { key: "l" });
    },
  ],
  ["the palette", palette],
])("opening Library from one of its tabs with %s adds no Back step", async (_name, open) => {
  const { router } = renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  await act(() => router.navigate({ to: "/kits" }));
  await tabs();
  const visited: string[] = [];
  const stop = router.subscribe("onBeforeNavigate", (e) => visited.push(e.toLocation.pathname));
  await open();
  await waitFor(() => expect(visited).toContain("/library"));
  await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe("/kits"));
  stop();
  act(() => router.history.back());
  await waitFor(() => expect(router.state.location.pathname).toBe("/inbox"));
});
