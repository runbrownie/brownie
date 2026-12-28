import type { ServerMessage } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { chatQueryOptions } from "@/features/chat/api";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { agentSummary, detail } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
// A short dwell, so the tests can wait it out for real.
vi.mock("@/lib/timing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/timing")>()),
  INBOX_DWELL_MS: 300,
}));
const ws = vi.hoisted(() => ({
  onMessage: undefined as undefined | ((m: ServerMessage) => void),
}));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: ServerMessage) => void; onOpen?: () => void }) => {
    ws.onMessage = o.onMessage;
    setTimeout(() => o.onOpen?.(), 0);
    return { close() {}, status: () => "open", send: (_: ServerMessage) => true };
  },
}));

const original = window.matchMedia;
const originalScroll = Element.prototype.scrollIntoView;
afterEach(() => {
  window.matchMedia = original;
  Element.prototype.scrollIntoView = originalScroll;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const at = (s: number) => new Date(Date.UTC(2026, 10, 23, 9, 0, s)).toISOString();
const msg = (handle: string, i: number, over: Record<string, unknown> = {}) => ({
  kind: "message",
  id: `${handle}-m${i}`,
  from: { kind: "agent", ref: `${handle}`.padEnd(8, "0") },
  body: `${handle} says ${i}`,
  recipients: [{ ref: "abcd2345" }],
  urgent: false,
  createdAt: at(i),
  state: "delivered",
  ...over,
});
const chatPage = (entries: unknown[]) => ({
  entries,
  nextCursor: null,
  newerCursor: null,
  working: null,
});
const row = (handle: string, name: string, unread: number) => ({
  agent: {
    ref: refFor(handle),
    handle: handle,
    displayName: name,
    avatarVersion: null,
    color: null,
    kind: "persistent",
    status: "idle",
    archivedAt: null,
  },
  unread,
  firstUnreadId: `${handle}-m3`,
  latest: {
    messageId: `${handle}-m3`,
    preview: `${handle} says 3`,
    createdAt: at(3),
    urgent: false,
  },
});

let api: MockApi;
let chats: ReturnType<typeof row>[];
let threads: Record<string, unknown[]>;
let unread: { count: number; byAgent: Record<string, number> };
const posts = () => api.calls.filter((c) => c.url.startsWith("/api/inbox/read-from/"));

beforeEach(() => {
  chats = [row("dev", "Dev agent", 2), row("ops", "Ops agent", 1)];
  threads = {
    dev: [msg("dev", 1), msg("dev", 2), msg("dev", 3)],
    ops: [msg("ops", 1), msg("ops", 2), msg("ops", 3)],
  };
  unread = { count: 3, byAgent: { [refFor("dev")]: 2, [refFor("ops")]: 1 } };
  Element.prototype.scrollIntoView = vi.fn();
  api = mockApi({
    "GET /api/inbox?": () => json({ chats, items: [], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json(unread),
    [`POST /api/inbox/read-from/${refFor("dev")}`]: () => json({ marked: 2, readAt: at(9) }),
    [`POST /api/inbox/read-from/${refFor("ops")}`]: () => json({ marked: 1, readAt: at(9) }),
    [`GET /api/agents/${refFor("dev")}`]: () => json(detail()),
    [`GET /api/agents/${refFor("ops")}`]: () =>
      json(detail({ handle: "ops", displayName: "Ops agent" })),
    [`GET /api/agents/${refFor("dev")}/chat?`]: () => json(chatPage(threads.dev ?? [])),
    [`GET /api/agents/${refFor("ops")}/chat?`]: () => json(chatPage(threads.ops ?? [])),
    [`GET /api/agents/${refFor("dev")}/events?`]: () =>
      json({ events: [], hasMore: { before: false, after: false } }),
    "GET /api/agents?": () =>
      json({
        agents: [agentSummary(), agentSummary({ handle: "ops", displayName: "Ops agent" })],
        more: false,
        running: { count: 0 },
      }),
  });
});

const pane = () => screen.getByRole("region", { name: "Reading pane" });
const listRow = (handle: string) =>
  document.querySelector<HTMLElement>(`a[data-inbox-id="chat:${refFor(handle)}"]`);
async function visit(path: string) {
  fakeMatchMedia.installWidth(1280);
  const app = renderApp(path, alice);
  await waitFor(() => expect(listRow("dev") ?? listRow("ops")).not.toBeNull());
  return app;
}

/** The arguments of each scrollIntoView call made on the given list row. */
const scrollsOf = (row: Element | null) => {
  const scroll = vi.mocked(Element.prototype.scrollIntoView);
  return scroll.mock.contexts.flatMap((el, i) => (el === row ? [scroll.mock.calls[i]] : []));
};

test("opening /inbox?item= scrolls the selected row to the middle of the list", async () => {
  await visit(`/inbox?item=chat:${refFor("ops")}`);
  await waitFor(() => expect(scrollsOf(listRow("ops"))).toEqual([[{ block: "center" }]]));
});

test("a row the list selects (a click) only scrolls as far as it must", async () => {
  await visit("/inbox");
  await userEvent.click(listRow("ops") as HTMLElement);
  await waitFor(() => expect(scrollsOf(listRow("ops"))).toEqual([[{ block: "nearest" }]]));
});

test("Forward back to a row the list once selected centres it: that arrival is not the list's", async () => {
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await userEvent.click(listRow("ops") as HTMLElement);
  await waitFor(() => expect(scrollsOf(listRow("ops"))).toEqual([[{ block: "nearest" }]]));
  await act(async () => app.router.history.back());
  await waitFor(() => expect(scrollsOf(listRow("dev"))).toHaveLength(2));
  await act(async () => app.router.history.forward());
  await waitFor(() =>
    expect(scrollsOf(listRow("ops"))).toEqual([[{ block: "nearest" }], [{ block: "center" }]]),
  );
});

test("the pane shows the Chat under a compact strip, with no ⋯, Agent details or ]", async () => {
  await visit(`/inbox?item=chat:${refFor("dev")}`);
  const p = pane();
  expect(await within(p).findByText("dev says 2")).toBeInTheDocument();
  expect(await within(p).findByRole("combobox", { name: "Message to Dev agent" })).toBeVisible();
  const strip = p.querySelector("[data-chat-strip]") as HTMLElement;
  expect(within(strip).getByText("Dev agent")).toBeInTheDocument();
  expect(within(strip).getByRole("link", { name: "Open chat" })).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/chat`,
  );
  expect(within(strip).getByRole("link", { name: "Session" })).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/session`,
  );
  expect(within(p).queryByRole("button", { name: /Agent details|Actions for/ })).toBeNull();
  expect(within(p).queryByRole("complementary")).toBeNull();
});

test("selecting keeps focus in the list; the composer takes focus only on Enter or r", async () => {
  await visit("/inbox");
  await userEvent.click(listRow("dev") as HTMLElement);
  const box = await within(pane()).findByRole("combobox", { name: "Message to Dev agent" });
  expect(box).not.toHaveFocus();
  expect(listRow("dev")).toHaveFocus();
  // Enter on a row selects it and moves focus to its composer.
  (listRow("ops") as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const opsBox = await within(pane()).findByRole("combobox", { name: "Message to Ops agent" });
  await waitFor(() => expect(opsBox).toHaveFocus());
  // `r` does the same without following the link.
  (listRow("dev") as HTMLElement).focus();
  await userEvent.keyboard("r");
  const devBox = await within(pane()).findByRole("combobox", { name: "Message to Dev agent" });
  await waitFor(() => expect(devBox).toHaveFocus());
});

test("retargeting swaps the thread at once: nothing of the old one stays, nothing fades", async () => {
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await within(pane()).findByText("dev says 3");
  await app.router.navigate({ to: "/inbox", search: { item: `chat:${refFor("ops")}` } });
  await within(pane()).findByText("ops says 3");
  expect(within(pane()).queryByText("dev says 3")).toBeNull();
  expect(
    within(pane().querySelector("[data-chat-strip]") as HTMLElement).getByText("Ops agent"),
  ).toBeInTheDocument();
});

test("retargeting never puts a fading row (data-live) on screen, not even for a frame", async () => {
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await within(pane()).findByText("dev says 3");
  const seen: string[] = [];
  const watch = new MutationObserver((records) => {
    for (const r of records) {
      const nodes = [...r.addedNodes].filter((n): n is Element => n instanceof Element);
      if (r.type === "attributes" && (r.target as Element).hasAttribute("data-live"))
        seen.push("attribute");
      for (const n of nodes)
        if (n.matches("[data-live]") || n.querySelector("[data-live]")) seen.push("node");
    }
  });
  watch.observe(pane(), { subtree: true, childList: true, attributes: true });
  await app.router.navigate({ to: "/inbox", search: { item: `chat:${refFor("ops")}` } });
  await within(pane()).findByText("ops says 3");
  watch.disconnect();
  expect(seen).toEqual([]);
});

test("a thread cached before the row's newest message puts the divider on the right message", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(400);
  fakeMatchMedia.installWidth(1280);
  const app = renderApp("/inbox", alice);
  await waitFor(() => expect(listRow("dev")).not.toBeNull());
  // A prefetch from before the third message: two entries, both older than the unread ones' end.
  app.queryClient.setQueryData(chatQueryOptions(refFor("dev")).queryKey, {
    pages: [chatPage([msg("dev", 1), msg("dev", 2)]) as never],
    pageParams: [""],
  });
  await app.router.navigate({ to: "/inbox", search: { item: `chat:${refFor("dev")}` } });
  await within(pane()).findByText("dev says 3");
  const divider = await waitFor(() => {
    const el = pane().querySelector<HTMLElement>("[data-new-divider]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(divider.nextElementSibling).toHaveTextContent("dev says 2");
});

test("Mark all read and then Undo before the dwell is up does not make the pane read the chat", async () => {
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await within(pane()).findByText("dev says 3");
  act(() =>
    app.queryClient.setQueryData(["inbox-unread"], { count: 1, byAgent: { [refFor("ops")]: 1 } }),
  );
  await new Promise((r) => setTimeout(r, 60));
  act(() =>
    app.queryClient.setQueryData(["inbox-unread"], {
      count: 3,
      byAgent: { [refFor("dev")]: 2, [refFor("ops")]: 1 },
    }),
  );
  await new Promise((r) => setTimeout(r, 700));
  expect(posts()).toHaveLength(0);
});

test("it opens at the first unread message, marked New, when the unread are taller than the pane", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(400);
  await visit(`/inbox?item=chat:${refFor("dev")}`);
  const divider = await waitFor(() => {
    const el = pane().querySelector<HTMLElement>("[data-new-divider]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  // Two unread: the divider sits before the second message, not the first.
  expect(divider).toHaveTextContent("New");
  expect(divider.nextElementSibling).toHaveTextContent("dev says 2");
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
});

// #352 §2.3: when the first unread message starts a day, its day divider comes first, "New" 4px under it, and the pane
// opens at the day divider so the first unread message never shows without its date.
test("a day divider over New: day first, 4px apart, and the pane opens at the day divider", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(400);
  // All three unread: "New" sits on the first message, which the top day divider also dates.
  chats = [row("dev", "Dev agent", 3), row("ops", "Ops agent", 1)];
  unread = { count: 4, byAgent: { [refFor("dev")]: 3, [refFor("ops")]: 1 } };
  await visit(`/inbox?item=chat:${refFor("dev")}`);
  const fresh = await waitFor(() => {
    const el = pane().querySelector<HTMLElement>("[data-new-divider]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  const day = fresh.previousElementSibling as HTMLElement;
  expect(day).toHaveAttribute("data-day-divider");
  expect(day).toHaveAttribute("role", "separator");
  expect(fresh).toHaveAttribute("aria-label", "New messages");
  expect(day).toHaveClass("mb-1");
  expect(fresh).toHaveClass("mt-0");
  const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts;
  expect(scrolled).toContain(day);
  expect(scrolled).not.toContain(fresh);
});

test("when the unread are shorter than the pane it stays pinned at the bottom", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(900);
  await visit(`/inbox?item=chat:${refFor("dev")}`);
  await waitFor(() => expect(pane().querySelector("[data-new-divider]")).not.toBeNull());
  // Nothing in the pane scrolled (the list's selected row may).
  const scrolled = vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[];
  expect(scrolled.filter((el) => pane().contains(el))).toEqual([]);
});

test("the pane reads the chat after the dwell, and a selection that moves cancels it", async () => {
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await within(pane()).findByText("dev says 3");
  expect(posts()).toHaveLength(0);
  await app.router.navigate({ to: "/inbox", search: { item: `chat:${refFor("ops")}` } });
  await within(pane()).findByText("ops says 3");
  await waitFor(() => expect(posts()).toHaveLength(1), { timeout: 2000 });
  // Only ops was shown for the dwell: dev was passed over.
  expect(posts()[0]?.url).toBe(`/api/inbox/read-from/${refFor("ops")}`);
  expect(posts()[0]?.body).toEqual({ upTo: at(3) });
});

test("the Chat page reads at once", async () => {
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() => expect(posts()).toHaveLength(1), { timeout: 250 });
  expect(posts()[0]?.body).toEqual({ upTo: at(3) });
});

test(`a reload with ?item=chat:${refFor("dev")} shows that chat even with nothing unread`, async () => {
  chats = [];
  unread = { count: 0, byAgent: {} };
  fakeMatchMedia.installWidth(1280);
  renderApp(`/inbox?item=chat:${refFor("dev")}`, alice);
  await screen.findByRole("region", { name: "Reading pane" });
  expect(await within(pane()).findByText("dev says 3")).toBeInTheDocument();
  const selected = await waitFor(() => {
    const el = listRow("dev");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(selected).toHaveAttribute("aria-current", "true");
  expect(selected).not.toHaveTextContent("new");
  expect(posts()).toHaveLength(0);
});

test("the unread count coming back without a newer message (Undo of Mark all read) is not read again", async () => {
  const app = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() => expect(posts()).toHaveLength(1));
  await waitFor(() =>
    expect(app.queryClient.getQueryData(["inbox-unread"])).toMatchObject({ count: 1 }),
  );
  act(() =>
    app.queryClient.setQueryData(["inbox-unread"], { count: 3, byAgent: { [refFor("dev")]: 2 } }),
  );
  await new Promise((r) => setTimeout(r, 1300));
  expect(posts()).toHaveLength(1);
});

test("your message in the pane is the chat cache's own entry, keyed by its clientMessageId", async () => {
  api.on("POST /api/messages", () => new Promise<Response>(() => {}));
  const app = await visit(`/inbox?item=chat:${refFor("dev")}`);
  await within(pane()).findByText("dev says 3");
  const box = await within(pane()).findByRole("combobox", { name: "Message to Dev agent" });
  await userEvent.type(box, "hello pane{Enter}");
  const block = (await within(pane()).findByText("hello pane")).closest(
    "[data-row]",
  ) as HTMLElement;
  const id = block.getAttribute("data-row") as string;
  expect(within(pane()).getAllByText("hello pane")).toHaveLength(1);
  const cached = app.queryClient.getQueryData<{
    pages: { entries: { clientMessageId?: string }[] }[];
  }>(chatQueryOptions(refFor("dev")).queryKey);
  expect(
    cached?.pages.flatMap((p) => p.entries).filter((e) => e.clientMessageId === id),
  ).toHaveLength(1);
  fireEvent.keyDown(box, { key: "Escape" });
});

// Chief of Staff design §10.4, spec §9.8: a form request's pane is the FormRequest card, read from the request itself.
describe("a form request", () => {
  const today = (h: number, m: number) => {
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.toISOString();
  };
  const request = (o: Record<string, unknown> = {}) => ({
    id: "fr1",
    kind: "form",
    capability: null,
    outcome: null,
    blocker: null,
    resolvedBy: null,
    deleting: null,
    title: "Release setup",
    reason: "To prepare the v2 release",
    fields: [{ name: "branch", label: "Release branch", type: "text", required: true }],
    state: "open",
    answers: null,
    declineNote: null,
    createdAt: today(11, 51),
    resolvedAt: null,
    agentRef: refFor("dev"),
    ...o,
  });
  const formItem = (o: Record<string, unknown> = {}, about: unknown = "dev") => ({
    id: "f1",
    messageId: "m-f1",
    kind: "notice",
    read: false,
    from: { kind: "system" },
    about,
    to: "@alice",
    preview: `<@${refFor("dev")}> asked you for some details.`,
    urgent: false,
    createdAt: today(11, 51),
    notice: "form_requested",
    form: {
      id: "fr1",
      kind: "form",
      capability: null,
      outcome: null,
      reason: null,
      projectName: null,
      state: "open",
      title: "Release setup",
      fieldCount: 1,
      secretFieldCount: 0,
      resolvedAt: null,
      ...o,
    },
    link: { kind: "session", agentRef: refFor("dev") },
  });
  let current: Record<string, unknown>;
  let items: unknown[];
  beforeEach(() => {
    current = request();
    items = [formItem()];
    chats = [];
    api.on("GET /api/inbox?", () => json({ chats, items, nextCursor: null }));
    api.on("GET /api/form-requests/fr1", () => json({ request: current }));
    api.on("GET /api/form-requests/fr1/secrets", () => json({ secrets: [], fields: {} }));
  });
  const cardOpen = async () =>
    within(await screen.findByRole("region", { name: "Reading pane" })).findByRole("textbox", {
      name: "Release branch",
    });

  test("its pane shows the card, focuses the first field on a fine pointer, and links to the requester's chat", async () => {
    fakeMatchMedia.installWidth(1280);
    renderApp("/inbox?item=f1", alice);
    const field = await cardOpen();
    await waitFor(() => expect(field).toHaveFocus());
    expect(within(pane()).getByText("Release setup")).toBeInTheDocument();
    expect(within(pane()).getByRole("link", { name: "Open chat with @dev" })).toHaveAttribute(
      "href",
      `/agents/${refFor("dev")}/chat`,
    );
    // The row's own link opens this pane at every width.
    expect(document.querySelector('a[data-inbox-id="f1"]')).toHaveAttribute(
      "href",
      "/inbox?item=f1",
    );
  });

  // Review I2: a j/k sweep never moves focus into a form; a deliberate open (click, Enter, deep link) does.
  test("j onto a form row keeps focus on the list row; clicking the row then focuses the first field", async () => {
    fakeMatchMedia.installWidth(1280);
    api.on("GET /api/form-requests/fr0", () =>
      json({ request: request({ id: "fr0", state: "declined", resolvedAt: today(11, 53) }) }),
    );
    items = [
      {
        ...formItem({ id: "fr0", state: "declined", resolvedAt: today(11, 53) }),
        id: "f0",
        messageId: "m-f0",
        createdAt: today(11, 52),
      },
      formItem(),
    ];
    renderApp("/inbox?item=f0", alice);
    const rowOf = async (id: string) =>
      waitFor(() => {
        const el = document.querySelector<HTMLElement>(`a[data-inbox-id="${id}"]`);
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
    (await rowOf("f0")).focus();
    const user = userEvent.setup();
    await user.keyboard("j");
    const field = await cardOpen();
    const target = await rowOf("f1");
    expect(target).toHaveFocus();
    // Past the rest that a sweep waits for, the field still hasn't taken focus.
    await new Promise((r) => setTimeout(r, 400));
    expect(field).not.toHaveFocus();
    expect(target).toHaveFocus();
    await user.click(target);
    await waitFor(() => expect(field).toHaveFocus());
  });

  // Review M2: focus follows how this pane was reached, not the list's last action.
  describe("focus follows how the pane was reached", () => {
    beforeEach(() => {
      api.on("GET /api/form-requests/fr0", () =>
        json({ request: request({ id: "fr0", state: "declined", resolvedAt: today(11, 53) }) }),
      );
      items = [
        {
          ...formItem({ id: "fr0", state: "declined", resolvedAt: today(11, 53) }),
          id: "f0",
          messageId: "m-f0",
          createdAt: today(11, 52),
        },
        formItem(),
      ];
    });
    const rowOf = async (id: string) =>
      waitFor(() => {
        const el = document.querySelector<HTMLElement>(`a[data-inbox-id="${id}"]`);
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });

    test("a jump to /inbox?item= after a j sweep (the palette, a deep link) focuses the first field", async () => {
      fakeMatchMedia.installWidth(1280);
      const app = renderApp("/inbox?item=f0", alice);
      (await rowOf("f0")).focus();
      const user = userEvent.setup();
      await user.keyboard("j");
      await cardOpen();
      await user.keyboard("k");
      await waitFor(() => expect(app.router.state.location.search).toEqual({ item: "f0" }));
      await act(async () => {
        await app.router.navigate({ to: "/inbox", search: { item: "f1" } });
      });
      const field = await cardOpen();
      await waitFor(() => expect(field).toHaveFocus());
    });

    test("Back to an entry a sweep selected doesn't take focus, even after a click", async () => {
      fakeMatchMedia.installWidth(1280);
      const app = renderApp("/inbox?item=f0", alice);
      (await rowOf("f0")).focus();
      const user = userEvent.setup();
      await user.keyboard("j");
      await cardOpen();
      // A click opens f0 deliberately (a push); Back returns to the f1 entry the sweep chose.
      await user.click(await rowOf("f0"));
      await waitFor(() => expect(app.router.state.location.search).toEqual({ item: "f0" }));
      const f0 = await rowOf("f0");
      f0.focus();
      await act(async () => app.router.history.back());
      const field = await cardOpen();
      await new Promise((r) => setTimeout(r, 400));
      expect(field).not.toHaveFocus();
    });
  });

  test("below 1024px the row opens the card full-width at /inbox?item=, with Back", async () => {
    fakeMatchMedia.installWidth(375);
    renderApp("/inbox?item=f1", alice);
    await cardOpen();
    expect(screen.getByRole("link", { name: "Back" })).toHaveAttribute("href", "/inbox");
    expect(screen.getByRole("link", { name: "Open chat with @dev" })).toBeInTheDocument();
  });

  test("answering in the pane turns it into its answered entry and refetches the Inbox and its unread count", async () => {
    fakeMatchMedia.installWidth(1280);
    const answered = request({
      state: "answered",
      answers: { branch: { value: "main" } },
      resolvedAt: today(11, 53),
    });
    api.on("POST /api/form-requests/fr1/answer", () => {
      current = answered;
      items = [formItem({ state: "answered", resolvedAt: today(11, 53) })];
      return json({ request: answered });
    });
    renderApp("/inbox?item=f1", alice);
    const user = userEvent.setup();
    const field = await cardOpen();
    const before = {
      list: api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length,
      unread: api.calls.filter((c) => c.url === "/api/inbox/unread-count").length,
    };
    await user.type(field, "main");
    await user.click(within(pane()).getByRole("button", { name: "Submit" }));
    expect(
      await within(pane()).findByRole("group", { name: /Answered Release setup/ }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector('a[data-inbox-id="f1"]')).toHaveTextContent("Answered · 11:53"),
    );
    expect(api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length).toBeGreaterThan(
      before.list,
    );
    expect(api.calls.filter((c) => c.url === "/api/inbox/unread-count").length).toBeGreaterThan(
      before.unread,
    );
  });

  test.each([
    ["answered", { answers: { branch: { value: "main" } } }, /Answered Release setup · 11:53/],
    ["expired", {}, /Expired · Release setup wasn't answered in time/],
    ["withdrawn", {}, /Withdrawn · .* no longer needs Release setup/],
  ])("a deep link to an %s request opens as its entry, with no field", async (state, o, name) => {
    fakeMatchMedia.installWidth(1280);
    current = request({ state, resolvedAt: today(11, 53), ...o });
    items = [formItem({ state, resolvedAt: today(11, 53) })];
    renderApp("/inbox?item=f1", alice);
    expect(await screen.findByRole("group", { name })).toBeInTheDocument();
    expect(within(pane()).queryByRole("textbox")).toBeNull();
  });

  // Answered elsewhere (another tab, the chat): the item's effective state moves first; the pane follows it.
  test("an open pane shows the answered entry once inbox_changed brings the item's new state", async () => {
    fakeMatchMedia.installWidth(1280);
    renderApp("/inbox?item=f1", alice);
    await cardOpen();
    current = request({
      state: "answered",
      answers: { branch: { value: "main" } },
      resolvedAt: today(11, 53),
    });
    items = [formItem({ state: "answered", resolvedAt: today(11, 53) })];
    act(() => ws.onMessage?.({ type: "inbox_changed" }));
    expect(
      await within(pane()).findByRole("group", { name: /Answered Release setup/ }),
    ).toBeInTheDocument();
    expect(within(pane()).queryByRole("textbox")).toBeNull();
  });

  test("an open pane stays open when inbox_changed leaves the item open", async () => {
    fakeMatchMedia.installWidth(1280);
    renderApp("/inbox?item=f1", alice);
    const field = await cardOpen();
    const user = userEvent.setup();
    await user.type(field, "rel");
    const fetches = () => api.calls.filter((c) => c.url === "/api/form-requests/fr1").length;
    const before = fetches();
    const lists = api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length;
    act(() => ws.onMessage?.({ type: "inbox_changed" }));
    await waitFor(() =>
      expect(api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length).toBeGreaterThan(
        lists,
      ),
    );
    expect(fetches()).toBe(before);
    expect(within(pane()).getByRole("textbox", { name: "Release branch" })).toHaveValue("rel");
  });

  test("a hidden Chief of Staff's request names its owner and offers no chat link", async () => {
    fakeMatchMedia.installWidth(1280);
    // Unreachable today (a request goes to its requester's first human up, and a Chief's is its owner, who sees it),
    // but if it happens the card names the requester the way the row does, never by handle.
    items = [formItem({}, { ref: refFor("dev"), private: { ownerLabel: "Or's Chief of Staff" } })];
    api.on("GET /api/principals", () =>
      json({
        principals: [
          { ref: refFor("dev"), kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
        ],
      }),
    );
    renderApp("/inbox?item=f1", alice);
    await cardOpen();
    expect(within(pane()).queryByRole("link", { name: /Open chat with/ })).toBeNull();
    expect(screen.getAllByText("Or's Chief of Staff").length).toBeGreaterThan(0);
    await waitFor(() =>
      expect(within(pane()).getByText(/Your answers go to/)).toHaveTextContent(
        "Your answers go to Or's Chief of Staff",
      ),
    );
    expect(pane()).not.toHaveTextContent("@dev");
  });
});
