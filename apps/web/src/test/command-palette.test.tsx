import { type TaskSummary, taskListQuerySchema } from "@brownie/shared";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { agentPageOf } from "@/features/palette/command-palette";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import { hostGroup, library, skill, source, sourceGroup } from "@/features/skills/fixtures";
import { useShortcut } from "@/lib/shortcuts";
import type { WsOptions } from "@/lib/ws";
import { credential } from "@/test/agent-screens-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, type MockApi, mockApi, validQuery } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, conversation, detail } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: (_opts: WsOptions) => ({ close() {}, status: () => "connecting", send: () => true }),
}));

const task = (key: string, title: string, status: TaskSummary["status"] = "open"): TaskSummary => ({
  key,
  title,
  status,
  assignee: null,
  blockedBy: [],
  createdBy: { kind: "human", ref: refFor("alice"), handle: "alice" },
  updatedAt: "2026-11-18T10:00:00.000Z",
});

const live = [
  agentSummary({ handle: "dev", displayName: "Dev agent" }),
  agentSummary({
    handle: "devops",
    displayName: "Ops",
    reportsTo: { kind: "agent", ref: refFor("dev"), handle: "dev" },
  }),
];
const ended = [
  agentSummary({
    handle: "dev-old",
    displayName: "Old dev",
    terminatedAt: "2026-11-01T00:00:00.000Z",
  }),
];

let api: MockApi;
let lib = library([]);
let search: (url: string) => Response | Promise<Response>;
beforeEach(() => {
  localStorage.clear();
  search = () => json({ tasks: [], nextCursor: null });
  lib = library([hostGroup([skill("tdd"), skill("brainstorming")])]);
  api = mockApi({
    "GET /api/library/skills": () => json(lib),
    "GET /api/agents?ended=exclude": () => json({ agents: live, running: { count: 0 } }),
    "GET /api/agents?ended=only": () => json({ agents: ended, more: false, running: { count: 0 } }),
    "GET /api/tasks?": validQuery(taskListQuerySchema, (_b, url) => {
      const q = new URL(url, "http://x").searchParams;
      if (q.get("keys"))
        return json({
          tasks: q.get("keys") === "T-42" ? [task("T-42", "Fix the deploy", "done")] : [],
          nextCursor: null,
        });
      return search(url);
    }),
    [`GET /api/agents/${refFor("dev")}`]: () => json(detail()),
    [`GET /api/agents/${refFor("dev")}/events?`]: () => json(conversation()),
  });
});
afterEach(() => vi.useRealTimers());

/** Binds the single key "x" while mounted. */
function Probe({ on }: { on: () => void }) {
  useShortcut("x", on);
  return null;
}

const searchCalls = () => api.calls.filter((c) => /[?&]q=/.test(c.url)).map((c) => c.url);

async function openFromInput() {
  const r = renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  const outside = document.createElement("input");
  document.body.append(outside);
  outside.focus();
  fireEvent.keyDown(outside, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  outside.remove();
  return { ...r, dialog, input: within(dialog).getByRole("combobox") };
}

const options = (dialog: HTMLElement) =>
  within(dialog)
    .queryAllByRole("option")
    .map((o) => o.textContent);
const highlighted = (dialog: HTMLElement) =>
  dialog.querySelector('[role="option"][aria-selected="true"]');

test("⌘K opens from inside an input; overlay and content carry data-instant", async () => {
  const { dialog, input } = await openFromInput();
  expect(dialog).toHaveAttribute("data-instant");
  const overlay = document.querySelector("[data-slot='palette-overlay']");
  expect(overlay).toHaveAttribute("data-instant");
  expect(input).toHaveFocus();
  // A modal is open: a single-key shortcut doesn't fire behind it.
  const fired = vi.fn();
  render(<Probe on={fired} />);
  fireEvent.keyDown(document.body, { key: "x" });
  expect(fired).not.toHaveBeenCalled();
  // Esc closes it.
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
});

test("'T-42' shows 'Open T-42' first at once; Enter navigates; title fills in without moving the highlight", async () => {
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, " T-42 ");
  const first = within(dialog).getAllByRole("option")[0];
  expect(first).toHaveTextContent("Open T-42");
  expect(highlighted(dialog)).toBe(first);
  await within(dialog).findByText("Fix the deploy");
  expect(highlighted(dialog)).toHaveTextContent("Open T-42");
  expect(api.calls.some((c) => c.url.includes("keys=T-42") && c.url.includes("status=all"))).toBe(
    true,
  );
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/tasks/T-42"));
  expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
});

test("title search fires once after 150ms debounce with status=all&limit=20; Tasks group is last; stale rows can't be committed", async () => {
  search = () => json({ tasks: [task("T-7", "Deploy the docs")], nextCursor: null });
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, "depl");
  expect(searchCalls()).toEqual([]);
  await within(dialog).findByText("Deploy the docs");
  await new Promise((r) => setTimeout(r, 300));
  expect(searchCalls()).toHaveLength(1);
  const params = new URL(searchCalls()[0] as string, "http://x").searchParams;
  expect(params.get("q")).toBe("depl");
  expect(params.get("status")).toBe("all");
  expect(params.get("limit")).toBe("20");
  const groups = dialog.querySelectorAll("[cmdk-group-heading]");
  expect(groups[groups.length - 1]).toHaveTextContent("Tasks");

  // The next query never answers: its rows are the old ones, muted and not committable.
  search = () => new Promise<Response>(() => {});
  await userEvent.type(input, "zz");
  await waitFor(() => expect(searchCalls()).toHaveLength(2));
  const stale = within(dialog).getByRole("option", { name: /Deploy the docs/ });
  expect(stale).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(stale);
  await userEvent.keyboard("{Enter}");
  expect(router.state.location.pathname).toBe("/inbox");
});

test("agents: live first, ended after with 'Ended'; Enter opens the chat; ⇧Enter focuses the composer", async () => {
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, "dev");
  await waitFor(() =>
    expect(options(dialog).slice(0, 3)).toEqual([
      expect.stringContaining("@dev"),
      expect.stringContaining("@devops"),
      expect.stringMatching(/@dev-old.*Ended/),
    ]),
  );
  expect(options(dialog)[0]).not.toContain("Ended");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/chat`));

  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const again = await screen.findByRole("dialog", { name: "Search" });
  await userEvent.type(within(again).getByRole("combobox"), "dev");
  await waitFor(() => expect(highlighted(again)).toHaveTextContent("@dev"));
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Message to Dev agent" })).toHaveFocus(),
  );
  // The palette remembers the opened agent as recent: an empty query lists it.
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const third = await screen.findByRole("dialog", { name: "Search" });
  expect(options(third)[0]).toContain("@dev");
});

test("the recent agents are read once per opening, not on each keystroke", async () => {
  localStorage.setItem("bwn-recent-agents", JSON.stringify([refFor("devops")]));
  const getItem = vi.spyOn(Storage.prototype, "getItem");
  const recentReads = () => getItem.mock.calls.filter(([k]) => k === "bwn-recent-agents").length;
  try {
    const { dialog, input } = await openFromInput();
    // The empty query lists them.
    await waitFor(() => expect(options(dialog)[0]).toContain("@devops"));
    const atOpen = recentReads();
    expect(atOpen).toBeGreaterThan(0);
    await userEvent.type(input, "dev");
    await waitFor(() => expect(options(dialog)[0]).toContain("@dev"));
    expect(recentReads()).toBe(atOpen);
  } finally {
    getItem.mockRestore();
  }
});

test("Actions: no 'Mark all read'; 'Agent details' and the view actions only on agent pages", async () => {
  const { dialog } = await openFromInput();
  const actions = within(dialog).getByRole("group", { name: "Actions" });
  const names = within(actions)
    .getAllByRole("option")
    .map((o) => o.textContent);
  expect(names).toEqual(expect.arrayContaining(["New agent", "New task", "New schedule"]));
  expect(names).not.toContain("Mark all read");
  expect(names).not.toContain("Agent details");
  // Off an agent page neither view action is offered.
  expect(names).not.toContain("Open session");
  expect(names).not.toContain("Open chat");
});

test("New project opens its sheet", async () => {
  const { input } = await openFromInput();
  await userEvent.type(input, "new project");
  await userEvent.click(await screen.findByRole("option", { name: "New project" }));
  expect(await screen.findByRole("dialog", { name: "New project" })).toBeInTheDocument();
  act(() => closeSheet());
});

test("'Agent details' is offered on a session page", async () => {
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  await screen.findByRole("combobox", { name: "Message to Dev agent" });
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  const actions = within(dialog).getByRole("group", { name: "Actions" });
  expect(within(actions).getByRole("option", { name: "Agent details" })).toBeInTheDocument();
});

async function openOn(path: string, composer: string) {
  const app = renderApp(path, alice);
  await screen.findByRole("combobox", { name: composer });
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  return {
    dialog,
    router: app.router,
    actions: within(dialog).getByRole("group", { name: "Actions" }),
  };
}

test.each(["chat", "session"] as const)(
  "on the %s the palette offers 'Configure @dev'; it goes to the Configuration page, with no sheet opened",
  async (view) => {
    const { actions, router } = await openOn(
      `/agents/${refFor("dev")}/${view}`,
      "Message to Dev agent",
    );
    expect(within(actions).queryByRole("option", { name: /Edit/ })).toBeNull();
    await userEvent.click(within(actions).getByRole("option", { name: "Configure @dev" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/config`),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

test.each(["chat", "session"] as const)(
  "on the %s the palette offers 'Save @dev as profile', which opens the Save as profile sheet for that agent",
  async (view) => {
    const { actions } = await openOn(`/agents/${refFor("dev")}/${view}`, "Message to Dev agent");
    await userEvent.click(within(actions).getByRole("option", { name: "Save @dev as profile" }));
    await waitFor(() =>
      expect(getSheetState().parent).toMatchObject({
        kind: "save-as-profile",
        agentRef: refFor("dev"),
      }),
    );
    act(() => closeSheet());
  },
);

// A Chief of Staff's role is built in, so it can't be saved as a profile (the server refuses it with 409).
test.each(["chat", "session"] as const)(
  "on a Chief of Staff's %s the palette doesn't offer Save as profile",
  async (view) => {
    const chief = { handle: "dev", displayName: "Dev agent", chiefOfStaff: true };
    api.on("GET /api/agents?ended=exclude", () =>
      json({ agents: [agentSummary(chief)], running: { count: 0 } }),
    );
    api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(chief)));
    const { actions } = await openOn(`/agents/${refFor("dev")}/${view}`, "Message to Dev agent");
    expect(within(actions).getByRole("option", { name: "Configure @dev" })).toBeInTheDocument();
    expect(within(actions).queryByRole("option", { name: /Save .* as profile/ })).toBeNull();
  },
);

const sessionOn = (over: Parameters<typeof agentSummary>[0] = {}) => ({
  handle: "dev",
  displayName: "Dev agent",
  sessions: "offered" as const,
  ...over,
});
const parentSummary = () => agentSummary({ handle: "of-cpo", displayName: "Factory CPO" });
const sessionSummary = () =>
  sessionOn({
    kind: "session",
    session: {
      name: "pricing",
      firstLine: "look at pricing",
      parentRef: refFor("of-cpo"),
      startedAt: "2026-12-10T10:00:00.000Z",
      parentArchived: false,
    },
  });

test("the palette offers New session for @dev… on the open agent, which opens the New session sheet", async () => {
  const a = sessionOn();
  api.on("GET /api/agents?ended=exclude", () =>
    json({ agents: [agentSummary(a)], running: { count: 0 } }),
  );
  api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(a)));
  const { actions } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  await userEvent.click(within(actions).getByRole("option", { name: "New session for @dev…" }));
  await waitFor(() =>
    expect(getSheetState().parent).toMatchObject({
      kind: "new-session",
      sourceRef: refFor("dev"),
      parentRef: refFor("dev"),
    }),
  );
  act(() => closeSheet());
});

// The server owns who can start sessions (no `sessions` on a Chief of Staff or a spawned agent); the client draws only
// what it is given, so these carry none. An archived page has no composer here to open the palette on; the header and menu tests cover the archived rule.
test.each([
  ["a Chief of Staff", { chiefOfStaff: true, sessions: undefined }],
  ["a spawned agent", { kind: "ephemeral" as const, sessions: undefined }],
])("the palette offers no Session on %s", async (_n, over) => {
  const a = sessionOn(over);
  api.on("GET /api/agents?ended=exclude", () =>
    json({ agents: [agentSummary(a)], running: { count: 0 } }),
  );
  api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(a)));
  const { actions } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  expect(within(actions).queryByRole("option", { name: /^Session/ })).toBeNull();
});

test("the palette lists no sessions and offers New session for @agent…", async () => {
  const a = sessionSummary();
  const ended = agentSummary({
    ...a,
    handle: "of-cpo-old-b2c3d",
    displayName: "Factory CPO · pricing old",
    archivedAt: "2026-12-11T00:00:00.000Z",
  });
  api.on("GET /api/agents?ended=exclude", () =>
    json({ agents: [agentSummary(a), parentSummary()], running: { count: 0 } }),
  );
  api.on("GET /api/agents?ended=only", () =>
    json({ agents: [ended], more: false, running: { count: 0 } }),
  );
  api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(a)));
  const { dialog, actions } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  // On a session's page the command names the agent, not the session.
  expect(
    within(actions).getByRole("option", { name: "New session for @of-cpo…" }),
  ).toBeInTheDocument();
  const input = within(dialog).getByRole("combobox");
  await userEvent.type(input, "pricing");
  await userEvent.clear(input);
  await userEvent.type(input, "of-cpo");
  await waitFor(() => expect(options(dialog).some((o) => o?.includes("@of-cpo"))).toBe(true));
  // Neither the live session nor the ended one is a row: "dev" is the live session's handle, "of-cpo-old" the ended's.
  expect(options(dialog)).toEqual([
    "Factory CPO@of-cpo@of-cpo",
    "Configure @of-cpo",
    "New session for @of-cpo…",
  ]);
});

test("the palette's Configure on a session reads Configure @of-cpo and opens @of-cpo's Configure", async () => {
  const a = sessionSummary();
  api.on("GET /api/agents?ended=exclude", () =>
    json({ agents: [agentSummary(a), parentSummary()], running: { count: 0 } }),
  );
  api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(a)));
  const { actions, router } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  expect(within(actions).queryByRole("option", { name: "Configure @dev" })).toBeNull();
  await userEvent.click(within(actions).getByRole("option", { name: "Configure @of-cpo" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("of-cpo")}/config`),
  );
});

test("the palette's Configure on a session falls back to the ended list for an archived parent", async () => {
  const a = sessionSummary();
  api.on("GET /api/agents?ended=exclude", () =>
    json({ agents: [agentSummary(a)], running: { count: 0 } }),
  );
  api.on("GET /api/agents?ended=only", () =>
    json({ agents: [parentSummary()], more: false, running: { count: 0 } }),
  );
  api.on(`GET /api/agents/${refFor("dev")}`, () => json(detail(a)));
  const { actions } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  await waitFor(() =>
    expect(within(actions).getByRole("option", { name: "Configure @of-cpo" })).toBeInTheDocument(),
  );
});

async function openOnPage(path: string) {
  renderApp(path, alice);
  await waitFor(() => expect(document.body.textContent).not.toBe(""));
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  return within(dialog).getByRole("group", { name: "Actions" });
}

test.each(["chat", "session", "config", "usage"] as const)(
  "Files is offered on the %s page",
  async (view) => {
    const actions = await openOnPage(`/agents/${refFor("dev")}/${view}`);
    expect(within(actions).getByRole("option", { name: "Files" })).toBeInTheDocument();
  },
);

test("Files isn't offered on the Files page", async () => {
  const actions = await openOnPage(`/agents/${refFor("dev")}/files/`);
  expect(within(actions).queryByRole("option", { name: "Files" })).toBeNull();
});

test("a path below the Files page is still the Files page of its agent", () => {
  expect(agentPageOf("/agents/dev/files/notes/a.md")).toEqual({ agentRef: "dev", view: "files" });
});

test("Files goes to the agent's Files page", async () => {
  const app = renderApp(`/agents/${refFor("dev")}/usage`, alice);
  await waitFor(() => expect(document.body.textContent).not.toBe(""));
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  const actions = within(dialog).getByRole("group", { name: "Actions" });
  await userEvent.click(within(actions).getByRole("option", { name: "Files" }));
  await waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/agents/${refFor("dev")}/files`),
  );
});

test.each(["usage", "files"] as const)(
  "the %s page doesn't offer Save as profile",
  async (view) => {
    const actions = await openOnPage(`/agents/${refFor("dev")}/${view}`);
    expect(within(actions).queryByRole("option", { name: /Save .* as profile/ })).toBeNull();
  },
);

test("off an agent page the palette has no Save as profile action", async () => {
  const { dialog } = await openFromInput();
  const actions = within(dialog).getByRole("group", { name: "Actions" });
  expect(within(actions).queryByRole("option", { name: /Save .* as profile/ })).toBeNull();
});

test("off an agent page the palette has no Configure action", async () => {
  const { dialog } = await openFromInput();
  const actions = within(dialog).getByRole("group", { name: "Actions" });
  expect(within(actions).queryByRole("option", { name: /^Configure/ })).toBeNull();
});

test("in the Chat the palette offers 'Open session' and not 'Open chat'; it goes to the session", async () => {
  const { actions, router } = await openOn(`/agents/${refFor("dev")}/chat`, "Message to Dev agent");
  expect(within(actions).queryByRole("option", { name: "Open chat" })).toBeNull();
  expect(within(actions).getByRole("option", { name: "Agent details" })).toBeInTheDocument();
  await userEvent.click(within(actions).getByRole("option", { name: "Open session" }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/session`),
  );
});

test("in the Session the palette offers 'Open chat' and not 'Open session'; it goes to the chat", async () => {
  const { actions, router } = await openOn(
    `/agents/${refFor("dev")}/session`,
    "Message to Dev agent",
  );
  expect(within(actions).queryByRole("option", { name: "Open session" })).toBeNull();
  await userEvent.click(within(actions).getByRole("option", { name: "Open chat" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/chat`));
});

test("Go to includes Library and its three lists, Usage and each Settings page", async () => {
  const { dialog, router } = await openFromInput();
  const goTo = within(dialog).getByRole("group", { name: "Go to" });
  const names = within(goTo)
    .getAllByRole("option")
    .map((o) => o.textContent);
  expect(names).toEqual(
    expect.arrayContaining([
      "Inbox",
      "Agents",
      "Tasks",
      "Projects",
      "Library",
      "Profiles",
      "Kits",
      "Skills",
      "Schedules",
      "Usage",
      "Settings: Credentials",
      "Settings: Secrets",
      "Settings: Runners",
      "Settings: Users",
      "Settings: Team",
    ]),
  );
  expect(new Set(names).size).toBe(names.length);
});

const cos = refFor("alice-cos");
test.each([
  [
    "Chief of Staff",
    { ...alice.user, chiefOfStaff: { ref: cos, displayName: "Chief of Staff" } },
    `/agents/${cos}/chat`,
    {},
  ],
  [
    "Meet your Chief of Staff",
    { ...alice.user, onboarding: "skipped" as const },
    "/onboarding",
    { step: 2 },
  ],
])("the palette offers it under Go to: %s", async (label, user, path, search) => {
  api.on("GET /api/credentials", () => json({ credentials: [credential("work")] }));
  const { router } = renderApp("/inbox", { user });
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  const dialog = await screen.findByRole("dialog", { name: "Search" });
  await userEvent.type(within(dialog).getByRole("combobox"), "chief");
  const goTo = within(dialog).getByRole("group", { name: "Go to" });
  expect(
    within(goTo)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual([label]);
  await userEvent.click(within(goTo).getByRole("option", { name: label }));
  await waitFor(() => expect(router.state.location.pathname).toBe(path));
  expect(router.state.location.search).toMatchObject(search);
});

test("the Search row opens it and shows the platform key hint", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  renderApp("/inbox", alice);
  const row = await screen.findByRole("button", { name: /Search/ });
  expect(row).toHaveTextContent("Ctrl");
  expect(row).toHaveTextContent("K");
  expect(row).not.toHaveAttribute("aria-current");
  // Hovering it warms the ended list.
  fireEvent.pointerEnter(row);
  await waitFor(() => expect(api.calls.some((c) => c.url === "/api/agents?ended=only")).toBe(true));
  await userEvent.click(row);
  expect(await screen.findByRole("dialog", { name: "Search" })).toBeInTheDocument();
});

test("rows are a snapshot of the query: a list change while it's open moves nothing until the next keystroke", async () => {
  const { dialog, input, queryClient } = await openFromInput();
  await userEvent.type(input, "dev");
  await waitFor(() => expect(options(dialog)[0]).toContain("@dev"));
  const before = options(dialog);
  act(() =>
    queryClient.setQueryData(
      ["agents", "exclude"],
      [agentSummary({ handle: "devbox", displayName: "Devbox" }), ...live],
    ),
  );
  expect(options(dialog)).toEqual(before);
  await userEvent.type(input, "b");
  await waitFor(() => expect(options(dialog)[0]).toContain("@devbox"));
});

// The whole peek range, edges included (768–1023px).
test.each([768, 900, 1023])(
  "Agent details from the palette at %ipx leaves focus inside the sheet",
  async (width) => {
    const original = window.matchMedia;
    fakeMatchMedia.installWidth(width);
    try {
      renderApp(`/agents/${refFor("dev")}/session`, alice);
      // Opened from the composer: the dialog's focus return would send focus back there.
      const box = await screen.findByRole("combobox", { name: "Message to Dev agent" });
      box.focus();
      fireEvent.keyDown(box, { key: "k", ctrlKey: true });
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      await userEvent.type(within(dialog).getByRole("combobox"), "details");
      await waitFor(() => expect(highlighted(dialog)).toHaveTextContent("Agent details"));
      await userEvent.keyboard("{Enter}");
      await waitFor(() => expect(document.getElementById("agent-details")).not.toBeNull());
      // Past the closing dialog's own focus return (a timer).
      await new Promise((r) => setTimeout(r, 50));
      expect(document.getElementById("agent-details")).toContainElement(
        document.activeElement as HTMLElement,
      );
    } finally {
      window.matchMedia = original;
    }
  },
);

test("a short query renders a capped agent list, keeping every strong match", async () => {
  const many = Array.from({ length: 80 }, (_, i) =>
    agentSummary({ handle: `agent-${i}`, displayName: `Agent ${i}` }),
  );
  api.on("GET /api/agents?ended=exclude", () => json({ agents: many, running: { count: 0 } }));
  api.on("GET /api/agents?ended=only", () =>
    json({
      agents: [
        agentSummary({ handle: "g", displayName: "Gee", terminatedAt: "2026-11-01T00:00:00.000Z" }),
      ],
      more: false,
      running: { count: 0 },
    }),
  );
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "g");
  await waitFor(() => expect(options(dialog).some((o) => o?.includes("@g"))).toBe(true));
  const agentRows = within(within(dialog).getByRole("group", { name: "Agents" })).getAllByRole(
    "option",
  );
  expect(agentRows.length).toBeLessThanOrEqual(51);
  expect(within(dialog).getByText("Keep typing to narrow the agents.")).toBeInTheDocument();
});

test("the ended-more note is shown outside the list box", async () => {
  api.on("GET /api/agents?ended=only", () =>
    json({ agents: ended, more: true, running: { count: 0 } }),
  );
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "dev");
  const note = await within(dialog).findByText("Showing the 200 most recently ended");
  expect(note.closest("[role=listbox]")).toBeNull();
});

test("⇧Enter to an agent whose session isn't open yet focuses its composer once it mounts", async () => {
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, "dev");
  await waitFor(() => expect(highlighted(dialog)).toHaveTextContent("@dev"));
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/session`),
  );
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Message to Dev agent" })).toHaveFocus(),
  );
});

test("Esc returns focus to the field it was opened from", async () => {
  renderApp("/inbox", alice);
  await screen.findByRole("heading", { level: 1, name: "Inbox" });
  const field = document.createElement("input");
  document.body.append(field);
  try {
    field.focus();
    fireEvent.keyDown(field, { key: "k", ctrlKey: true });
    await screen.findByRole("dialog", { name: "Search" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
    await waitFor(() => expect(field).toHaveFocus());
  } finally {
    field.remove();
  }
});

test("ties keep the sidebar tree's order, not the server's", async () => {
  api.on("GET /api/agents?ended=exclude", () =>
    json({
      agents: [
        agentSummary({ handle: "zed-x", displayName: "Zed" }),
        agentSummary({ handle: "amy-x", displayName: "Amy" }),
        agentSummary({
          handle: "kid-x",
          displayName: "Kid",
          reportsTo: { kind: "agent", ref: refFor("zed-x"), handle: "zed-x" },
        }),
      ],
      running: { count: 0 },
    }),
  );
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "x");
  await waitFor(() =>
    expect(options(dialog).slice(0, 3)).toEqual([
      expect.stringContaining("@amy-x"),
      expect.stringContaining("@zed-x"),
      expect.stringContaining("@kid-x"),
    ]),
  );
});

test("on a phone, closing the palette opened from the nav drawer's Search row returns focus to the menu button", async () => {
  const original = window.matchMedia;
  fakeMatchMedia.installWidth(390);
  try {
    renderApp("/inbox", alice);
    const menu = await screen.findByRole("button", { name: "Toggle Sidebar" });
    await userEvent.click(menu);
    const drawer = await screen.findByRole("dialog");
    await userEvent.click(within(drawer).getByRole("button", { name: /Search/ }));
    await screen.findByRole("dialog", { name: "Search" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull());
    await waitFor(() => expect(menu).toHaveFocus());
  } finally {
    window.matchMedia = original;
    document.body.style.pointerEvents = "";
  }
});

test("⌘K 'account' finds 'Your account', which opens the account sheet; 'profile' doesn't offer it (DR19)", async () => {
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "profile");
  expect(within(dialog).queryByRole("option", { name: "Your account" })).toBeNull();
  await userEvent.clear(input);
  await userEvent.type(input, "account");
  await userEvent.click(await within(dialog).findByRole("option", { name: "Your account" }));
  await waitFor(() => expect(getSheetState().parent).toMatchObject({ kind: "your-account" }));
  act(() => closeSheet());
});

const skillsGroup = (dialog: HTMLElement) => within(dialog).findByRole("group", { name: "Skills" });

test("Skills: typing a name lists the skill with its group label, and Enter opens it", async () => {
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, "td");
  const group = await skillsGroup(dialog);
  const row = within(group).getByRole("option", { name: /tdd/ });
  expect(row).toHaveTextContent("Host");
  await userEvent.click(row);
  await waitFor(() => expect(router.state.location.pathname).toBe("/skills/host/tdd"));
});

test("Skills: an empty query shows no Skills group", async () => {
  const { dialog } = await openFromInput();
  await waitFor(() =>
    expect(api.calls.some((c) => c.url.includes("/api/library/skills"))).toBe(true),
  );
  expect(within(dialog).queryByRole("group", { name: "Skills" })).toBeNull();
});

test("Skills: seven matches show five", async () => {
  lib = library([hostGroup(Array.from({ length: 7 }, (_, i) => skill(`lint-${i}`)))]);
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "lint");
  const group = await skillsGroup(dialog);
  expect(within(group).getAllByRole("option")).toHaveLength(5);
});

test("Skills: the groups run Agents, Go to, Actions, Skills, Tasks", async () => {
  lib = library([hostGroup([skill("ag-skill")])]);
  search = () => json({ tasks: [task("T-7", "Ag task")], nextCursor: null });
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "ag");
  await within(dialog).findByText("Ag task");
  await skillsGroup(dialog);
  const headings = [...dialog.querySelectorAll("[cmdk-group-heading]")].map((h) => h.textContent);
  expect(headings).toEqual(["Agents", "Go to", "Actions", "Skills", "Tasks"]);
});

test("Skills: a hostile name shows its bidi control as a visible token", async () => {
  lib = library([hostGroup([skill("evil\u202Ename")])]);
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "evil");
  const group = await skillsGroup(dialog);
  expect(within(group).getByText("evil⟨U+202E⟩name")).toBeInTheDocument();
});

test("Skills: a source row is labelled with its source", async () => {
  lib = library([sourceGroup(source("s1"), [skill("deploy")])]);
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "deploy");
  const group = await skillsGroup(dialog);
  expect(within(group).getByText("acme/s1")).toBeInTheDocument();
});

test("Skills: a profile-bundled row is labelled 'profile dev' and Enter opens its encoded group", async () => {
  lib = library([
    { group: "profile:dev", kind: "profile", profile: "dev", skills: [skill("bundled")] },
  ]);
  const { dialog, input, router } = await openFromInput();
  await userEvent.type(input, "bundled");
  const group = await skillsGroup(dialog);
  expect(within(group).getByText("profile dev")).toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.href).toBe("/skills/profile%3Adev/bundled"));
});

test("Skills: a kit-bundled row is labelled 'kit k1'", async () => {
  lib = library([{ group: "kit:k1", kind: "kit", kit: "k1", skills: [skill("kitty")] }]);
  const { dialog, input } = await openFromInput();
  await userEvent.type(input, "kitty");
  const group = await skillsGroup(dialog);
  expect(within(group).getByText("kit k1")).toBeInTheDocument();
});
