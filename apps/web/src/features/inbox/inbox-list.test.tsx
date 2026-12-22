import type { ServerMessage } from "@brownie/shared";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup as rtlCleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { formatInboxTime } from "@/features/session/format";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, aliceWithChief, renderApp } from "@/test/render-app";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({
  onMessage: undefined as undefined | ((m: ServerMessage) => void),
}));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onMessage?: (m: ServerMessage) => void; onOpen?: () => void }) => {
    ws.onMessage = o.onMessage;
    setTimeout(() => o.onOpen?.(), 0);
    return { close() {}, status: () => "open", send: () => true };
  },
}));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 19, 15, 0));
});
const originalMatchMedia = window.matchMedia;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.matchMedia = originalMatchMedia;
});

const item = (n: number, o: Record<string, unknown> = {}) => ({
  id: `i${n}`,
  messageId: `m${n}`,
  kind: "notice",
  read: true,
  from: { kind: "agent", ref: refFor("dev"), handle: "dev" },
  to: "@bob",
  preview: `preview ${n}`,
  urgent: false,
  createdAt: new Date(2026, 10, 19, 14, 32).toISOString(),
  link: { kind: "session", agentRef: refFor("dev"), seq: 40 + n },
  ...o,
});

test("rows link to the sender's call with an accessible name; the preview is the description", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({ chats: [], items: [item(1, { urgent: true })], nextCursor: null }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: "From @dev to @bob, urgent, 14:32" });
  expect(link).toHaveAttribute("href", `/agents/${refFor("dev")}/session?event=41`);
  expect(link).toHaveAccessibleDescription("preview 1");
  expect(screen.getByRole("list", { name: "Inbox" })).toBeInTheDocument();
});

test("a Brownie item names what it is about; a row without seq links to the chat", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [
          item(1, {
            from: { kind: "system" },
            about: "ops",
            link: { kind: "session", agentRef: refFor("ops") },
          }),
        ],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", {
    name: "From Brownie about @ops to @bob, 14:32",
  });
  expect(link).toHaveAttribute("href", `/agents/${refFor("ops")}/chat`);
});

test("empty state", async () => {
  mockApi({ "GET /api/inbox?": () => json({ chats: [], items: [], nextCursor: null }) });
  renderApp("/inbox", aliceWithChief);
  expect(await screen.findByText("Nothing in your inbox.")).toBeInTheDocument();
});

test("fetch error shows one line and Retry, which refetches", async () => {
  const api = mockApi({
    "GET /api/inbox?": () => json({ error: { code: "x", message: "x" } }, 500),
  });
  renderApp("/inbox", alice);
  expect(await screen.findByText("Couldn't load the inbox.")).toBeInTheDocument();
  api.on("GET /api/inbox?", () => json({ chats: [], items: [item(1)], nextCursor: null }));
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("link", { name: /From @dev/ })).toBeInTheDocument();
});

test("Load earlier fetches the next page, merges by id and moves focus to the first new row", async () => {
  mockApi({
    "GET /api/inbox?": (_b, url) =>
      url.includes("before=c1")
        ? json({ chats: [], items: [item(1), item(0)], nextCursor: null })
        : json({ chats: [], items: [item(2), item(1)], nextCursor: "c1" }),
  });
  renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Load earlier" }));
  await waitFor(() => expect(screen.getAllByRole("link", { name: /^From @dev/ })).toHaveLength(3));
  expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();
  expect(
    screen.getByRole("link", { name: /From @dev.*14:32/, description: "preview 0" }),
  ).toHaveFocus();
});

test("a page of only already-shown rows focuses the last row, and a later refetch steals no focus", async () => {
  let items = [item(1)];
  mockApi({
    "GET /api/inbox?": (_b, url) =>
      url.includes("before=c1")
        ? json({ chats: [], items: [item(1)], nextCursor: null })
        : json({ chats: [], items, nextCursor: "c1" }),
  });
  renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Load earlier" }));
  const row = await screen.findByRole("link", { name: /From @dev/ });
  await waitFor(() => expect(row).toHaveFocus());
  (document.activeElement as HTMLElement).blur();
  items = [item(2), item(1)];
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() => expect(screen.getAllByRole("link", { name: /^From @dev/ })).toHaveLength(2));
  expect(document.body).toHaveFocus();
});

test("a failed page load says so inline and Retry loads it", async () => {
  let fail = true;
  mockApi({
    "GET /api/inbox?": (_b, url) =>
      url.includes("before=c1")
        ? fail
          ? json({ error: { code: "x", message: "x" } }, 500)
          : json({ chats: [], items: [item(0)], nextCursor: null })
        : json({ chats: [], items: [item(1)], nextCursor: "c1" }),
  });
  renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Load earlier" }));
  expect(await screen.findByText("Couldn't load earlier messages.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /From @dev/ })).toBeInTheDocument(); // loaded rows stay
  expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus(); // not lost to the body
  fail = false;
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getAllByRole("link", { name: /^From @dev/ })).toHaveLength(2));
});

test("inbox_changed refetches and a new row appears at the top", async () => {
  let items = [item(1)];
  mockApi({ "GET /api/inbox?": () => json({ chats: [], items, nextCursor: null }) });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /From @dev/ });
  items = [item(2), item(1)];
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() => expect(screen.getAllByRole("link", { name: /^From @dev/ })).toHaveLength(2));
  expect(
    within(screen.getByRole("list", { name: "Inbox" })).getAllByRole("link")[0],
  ).toHaveAttribute("href", `/agents/${refFor("dev")}/session?event=42`);
});

test("arrow keys move focus between rows; Home and End jump", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({ chats: [], items: [item(3), item(2), item(1)], nextCursor: null }),
  });
  renderApp("/inbox", alice);
  const links = await screen.findAllByRole("link", { name: /^From @dev/ });
  links[0]?.focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(links[1]).toHaveFocus();
  await userEvent.keyboard("{End}");
  expect(links[2]).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}{Home}");
  expect(links[0]).toHaveFocus();
});

test("past times: today, yesterday, this year, another year", () => {
  const now = new Date(2026, 10, 19, 15, 0);
  expect(formatInboxTime(new Date(2026, 10, 19, 9, 5), now)).toBe("09:05");
  expect(formatInboxTime(new Date(2026, 10, 18, 23, 59), now)).toBe("Yesterday 23:59");
  expect(formatInboxTime(new Date(2026, 8, 27, 9, 10), now)).toBe("27 Sep 09:10");
  expect(formatInboxTime(new Date(2025, 10, 27, 9, 10), now)).toBe("27 Nov 2025 09:10");
});

test("a row shows the preview as plain text, the context on its own line and the time", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [
          item(1, {
            read: false,
            kind: "mention",
            to: "@bob",
            preview: "see **the** [PR](https://x/y) `now`",
            task: { key: "T-6", title: "Ship it" },
            link: { kind: "task", key: "T-6" },
          }),
        ],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: /mentioned you/ });
  expect(link).toHaveAccessibleDescription("see the PR now");
  const row = within(link);
  expect(row.getByText("T-6")).toBeInTheDocument();
  expect(row.getByText("Ship it")).toBeInTheDocument();
  expect(row.getByText("14:32")).toBeInTheDocument();
});

test("a message row's context line names the recipient unless it is the viewer; the sender is an agent chip", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({ chats: [], items: [item(1), item(2, { to: "@alice" })], nextCursor: null }),
  });
  renderApp("/inbox", alice);
  const [link, mine] = await screen.findAllByRole("link", { name: /From @dev/ });
  expect(within(link as HTMLElement).getByText("→ @bob")).toBeInTheDocument();
  expect(within(mine as HTMLElement).queryByText("→ @alice")).toBeNull();
  expect((link as HTMLElement).querySelector("[data-agent-avatar]")).not.toBeNull();
});

test("unread rows have an 'Unread, ' name; read rows have none", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [item(1, { read: true }), item(2, { read: false })],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const read = await screen.findByRole("link", { name: /^From @dev/, description: "preview 1" });
  expect(read).not.toHaveAccessibleName(/Unread/);
  expect(screen.getByRole("link", { name: /^Unread, From @dev/ })).toHaveAccessibleDescription(
    "preview 2",
  );
});

const at = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();
const chat = (handle: string, name: string, o: Record<string, unknown> = {}) => ({
  agent: {
    ref: refFor(handle),
    handle: handle,
    displayName: name,
    avatarVersion: null,
    color: null,
    kind: "persistent",
    status: "idle",
    archivedAt: null,
    ...((o.agent as object) ?? {}),
  },
  unread: 3,
  firstUnreadId: `${handle}-m`,
  latest: {
    messageId: `${handle}-m`,
    preview: `${name} says hi`,
    createdAt: at(14, 20),
    urgent: false,
    ...((o.latest as object) ?? {}),
  },
  ...(o.unread !== undefined ? { unread: o.unread } : {}),
});
const hrefs = () =>
  within(screen.getByRole("list", { name: "Inbox" }))
    .getAllByRole("link")
    .map((a) => a.getAttribute("href"));
const rowOf = (handle: string) =>
  document.querySelector<HTMLElement>(`a[data-inbox-id="chat:${refFor(handle)}"]`);

test("a chat row: the agent chip, '· 3 new', Urgent, the time, the preview as its description", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [chat("ada", "Ada", { latest: { urgent: true } })],
        items: [],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: "Unread, Ada, 3 new, urgent, 14:20" });
  expect(link).toHaveAttribute("href", `/agents/${refFor("ada")}/chat`);
  expect(link).toHaveAccessibleDescription("Ada says hi");
  expect(within(link).getByText("· 3 new")).toBeInTheDocument();
  expect(within(link).getByText("Urgent")).toBeInTheDocument();
  expect(within(link).getByText("14:20")).toBeInTheDocument();
  // The handle is in the name's tooltip.
  await userEvent.hover(within(link).getByText("Ada"));
  expect((await screen.findAllByText("Ada @ada")).length).toBeGreaterThan(0);
});

test("a spawned agent keeps its suffix; an ended agent says archived or terminated; counts are formatted", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [
          chat("ada-1", "Ada · ab12", { agent: { kind: "ephemeral" }, unread: 1200 }),
          chat("old", "Old", {
            agent: { archivedAt: at(9, 0) },
            latest: { createdAt: at(14, 10) },
          }),
          chat("gone", "Gone", {
            agent: { status: "terminated" },
            latest: { createdAt: at(14, 5) },
          }),
        ],
        items: [],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const spawned = await screen.findByRole("link", { name: /^Unread, Ada · ab12, 1,200 new/ });
  expect(within(spawned).getByText("· 1,200 new")).toBeInTheDocument();
  expect(within(rowOf("old") as HTMLElement).getByText("archived")).toBeInTheDocument();
  expect(within(rowOf("gone") as HTMLElement).getByText("terminated")).toBeInTheDocument();
});

test("chats and items are interleaved by time", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [chat("ada", "Ada", { latest: { createdAt: at(14, 20) } })],
        items: [item(1), item(2, { createdAt: at(14, 10) })],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  expect(hrefs()).toEqual([
    `/agents/${refFor("dev")}/session?event=41`,
    `/agents/${refFor("ada")}/chat`,
    `/agents/${refFor("dev")}/session?event=42`,
  ]);
});

test("a chat older than the oldest loaded item waits until a page reaches it", async () => {
  mockApi({
    "GET /api/inbox?": (_b, url) =>
      url.includes("before=c1")
        ? json({ items: [item(2, { createdAt: at(12, 0) })], nextCursor: null })
        : json({
            chats: [chat("ada", "Ada"), chat("bo", "Bo", { latest: { createdAt: at(13, 0) } })],
            items: [item(1, { createdAt: at(14, 0) })],
            nextCursor: "c1",
          }),
  });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  expect(rowOf("bo")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Load earlier" }));
  await waitFor(() => expect(rowOf("bo")).not.toBeNull());
  expect(hrefs()).toEqual([
    `/agents/${refFor("ada")}/chat`,
    `/agents/${refFor("dev")}/session?event=41`,
    `/agents/${refFor("bo")}/chat`,
    `/agents/${refFor("dev")}/session?event=42`,
  ]);
});

test("the Inbox is empty only with no chats and no items", async () => {
  mockApi({
    "GET /api/inbox?": () => json({ chats: [chat("ada", "Ada")], items: [], nextCursor: null }),
  });
  renderApp("/inbox", aliceWithChief);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  expect(screen.queryByText("Nothing in your inbox.")).toBeNull();
});

test("a read chat stays, read and with no count, while the pointer is in the list, and leaves once it is out", async () => {
  let chats = [chat("ada", "Ada"), chat("bo", "Bo", { latest: { createdAt: at(14, 10) } })];
  mockApi({ "GET /api/inbox?": () => json({ chats, items: [], nextCursor: null }) });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  const list = screen.getByRole("list", { name: "Inbox" });
  await userEvent.hover(list);
  chats = [chats[1] as (typeof chats)[number]];
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() => expect(screen.getByRole("link", { name: "Ada, 14:20" })).toBeInTheDocument());
  expect(screen.getByRole("link", { name: "Ada, 14:20" })).not.toHaveTextContent("new");
  expect(rowOf("bo")).not.toBeNull();
  await userEvent.unhover(list);
  await waitFor(() => expect(rowOf("ada")).toBeNull());
  expect(rowOf("bo")).not.toBeNull();
});

test("a new message re-sorts a chat only after the pointer and the focus have left", async () => {
  let chats = [
    chat("ada", "Ada", { latest: { createdAt: at(14, 10) } }),
    chat("bo", "Bo", { latest: { createdAt: at(14, 20) } }),
  ];
  mockApi({ "GET /api/inbox?": () => json({ chats, items: [], nextCursor: null }) });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  expect(hrefs()).toEqual([`/agents/${refFor("bo")}/chat`, `/agents/${refFor("ada")}/chat`]);
  const list = screen.getByRole("list", { name: "Inbox" });
  await userEvent.hover(list);
  act(() => (rowOf("bo") as HTMLElement).focus());
  chats = [
    chat("ada", "Ada", { unread: 4, latest: { createdAt: at(14, 40) } }),
    chats[1] as (typeof chats)[number],
  ];
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  // The count is live; the order waits.
  await waitFor(() =>
    expect(within(rowOf("ada") as HTMLElement).getByText("· 4 new")).toBeVisible(),
  );
  expect(hrefs()).toEqual([`/agents/${refFor("bo")}/chat`, `/agents/${refFor("ada")}/chat`]);
  // The pointer leaves, the focus is still in: still held.
  await userEvent.unhover(list);
  expect(hrefs()).toEqual([`/agents/${refFor("bo")}/chat`, `/agents/${refFor("ada")}/chat`]);
  act(() => (rowOf("bo") as HTMLElement).blur());
  await waitFor(() =>
    expect(hrefs()).toEqual([`/agents/${refFor("ada")}/chat`, `/agents/${refFor("bo")}/chat`]),
  );
});

test("j and k keep the list held: a chat that was read stays until the focus leaves", async () => {
  fakeMatchMedia.installWidth(1280);
  let chats = [
    chat("ada", "Ada", { latest: { createdAt: at(14, 20) } }),
    chat("bo", "Bo", { latest: { createdAt: at(14, 10) } }),
  ];
  mockApi({ "GET /api/inbox?": () => json({ chats, items: [], nextCursor: null }) });
  renderApp("/inbox", alice);
  await screen.findByRole("link", { name: /^Unread, Ada/ });
  act(() => (rowOf("ada") as HTMLElement).focus());
  chats = [chats[0] as (typeof chats)[number]];
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() => expect(screen.getByRole("link", { name: "Bo, 14:10" })).toBeInTheDocument());
  await userEvent.keyboard("j");
  expect(rowOf("bo")).not.toBeNull();
  act(() => (document.activeElement as HTMLElement).blur());
  await waitFor(() => expect(rowOf("bo")).toBeNull());
});

test("resting the pointer on a chat row warms its chat", async () => {
  fakeMatchMedia.installWidth(1280);
  const api = mockApi({
    "GET /api/inbox?": () => json({ chats: [chat("ada", "Ada")], items: [], nextCursor: null }),
    [`GET /api/agents/${refFor("ada")}/chat?`]: () =>
      json({ entries: [], nextCursor: null, newerCursor: null, working: null }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: /^Unread, Ada/ });
  const warmed = () => api.calls.some((c) => c.url.startsWith(`/api/agents/${refFor("ada")}/chat`));
  await userEvent.hover(link);
  await userEvent.unhover(link);
  await new Promise((r) => setTimeout(r, 300));
  expect(warmed()).toBe(false);
  await userEvent.hover(link);
  await waitFor(() => expect(warmed()).toBe(true));
});

test("below 1024px a click on a chat row navigates to its chat", async () => {
  fakeMatchMedia.installWidth(800);
  mockApi({
    "GET /api/inbox?": () => json({ chats: [chat("ada", "Ada")], items: [], nextCursor: null }),
  });
  const app = renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("link", { name: /^Unread, Ada/ }));
  await waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/agents/${refFor("ada")}/chat`),
  );
});

test("at 1024px and up a click selects the chat (?item=chat:<handle>) and marks nothing read", async () => {
  fakeMatchMedia.installWidth(1280);
  const api = mockApi({
    "GET /api/inbox?": () => json({ chats: [chat("ada", "Ada")], items: [], nextCursor: null }),
  });
  const app = renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("link", { name: /^Unread, Ada/ }));
  await waitFor(() =>
    expect(app.router.state.location.search).toEqual({ item: `chat:${refFor("ada")}` }),
  );
  expect(rowOf("ada")).toHaveAttribute("aria-current", "true");
  expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
});

const credItem = (c: { name: string; expiresAt: string | null; current: boolean }, o = {}) =>
  item(1, {
    kind: "credential",
    read: false,
    from: { kind: "system" },
    to: "@alice",
    credential: c,
    link: { kind: "credential", name: c.name },
    ...o,
  });

test("credential row: 'Brownie about work' then the live state; the accessible name names the expiry", async () => {
  // Now is 19 Nov 2026 15:00 local; 9 days on.
  const expiresAt = new Date(2026, 10, 28, 12, 0).toISOString();
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [credItem({ name: "work", expiresAt, current: true })],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", {
    name: "Unread, Brownie, work expires in 9 days, 14:32",
  });
  expect(link).toHaveTextContent(/^Brownie\s*about work/);
  expect(link).toHaveTextContent("Expires in 9 days");
  // The stored body ("preview 1") is not rendered or described: the live line is the only state.
  expect(link).not.toHaveTextContent("preview 1");
  expect(link).not.toHaveAttribute("aria-describedby");
});

test("credential row below 1024px links to /settings/credentials?credential=work", async () => {
  fakeMatchMedia.installWidth(800);
  const expiresAt = new Date(2026, 10, 28, 12, 0).toISOString();
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [credItem({ name: "work", expiresAt, current: true })],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: /Brownie, work expires/ });
  expect(link).toHaveAttribute("href", "/settings/credentials?credential=work");
});

test("a lost ChatGPT sign-in's row says which sign-in expired and links to Settings → Credentials", async () => {
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [
          credItem(
            { name: "work", expiresAt: null, current: true },
            {
              notice: "chatgpt_sign_in_lost",
              preview: "3 agents can't run Codex until you sign in again.",
            },
          ),
        ],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", {
    name: "Unread, Brownie, ChatGPT sign-in for work expired, 14:32",
  });
  expect(link).toHaveTextContent("ChatGPT sign-in for work expired");
  expect(link).toHaveAttribute("href", "/settings/credentials?credential=work");
});

test("a credential that was signed in again reads 'Signed in again'; never a session link", async () => {
  const expiresAt = new Date(2026, 10, 12).toISOString();
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [credItem({ name: "work", expiresAt, current: false }, { read: true })],
        nextCursor: null,
      }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: "Brownie, work signed in again, 14:32" });
  expect(link).toHaveTextContent("Signed in again");
  expect(link.getAttribute("href")).not.toMatch(/\/agents\//);
});

test("the row's expiry text follows the now prop, not the wall clock (memo contract)", async () => {
  const { InboxRow } = await import("./inbox-row");
  const { render } = await import("@testing-library/react");
  const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import(
    "@tanstack/react-router"
  );
  const expiresAt = new Date(2026, 10, 28, 12, 0).toISOString();
  const row = credItem({ name: "work", expiresAt, current: true }) as never;
  // A row reads the principals cache for mentions in its preview.
  const qc = createQueryClient({ queries: { retry: false } });
  const rows = (now: number) => (
    <QueryClientProvider client={qc}>
      <InboxRow item={row} now={now} onOpen={() => {}} />
    </QueryClientProvider>
  );
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <ul>{rows(Date.UTC(2026, 10, 19, 12))}</ul> }),
    history: createMemoryHistory(),
  });
  // The system clock stays on 19 Nov; the prop says 27 Nov.
  const { findByText } = render(<RouterProvider router={router} />);
  expect(await findByText("Expires in 9 days")).toBeInTheDocument();
  const later = createRouter({
    routeTree: createRootRoute({ component: () => <ul>{rows(Date.UTC(2026, 10, 27, 12))}</ul> }),
    history: createMemoryHistory(),
  });
  const second = render(<RouterProvider router={later} />);
  expect(await second.findByText("Expires tomorrow")).toBeInTheDocument();
});

/** A phone on its second day of use, with the browser able to install. */
async function dueInstall() {
  localStorage.setItem(
    "bwn-install-hint",
    JSON.stringify({ days: ["2026-11-18", "2026-11-19"], dismissals: 0 }),
  );
  fakeMatchMedia.installWidth(390);
  const { startInstallWatch, promptInstall } = await import("@/features/install/install-state");
  startInstallWatch();
  const e = new Event("beforeinstallprompt", { cancelable: true });
  Object.assign(e, {
    prompt: async () => {},
    userChoice: Promise.resolve({ outcome: "dismissed" }),
  });
  window.dispatchEvent(e);
  return async () => {
    await act(async () => void (await promptInstall()));
    localStorage.clear();
  };
}

test("on a phone, a second day of use puts the install suggestion above the rows", async () => {
  const cleanup = await dueInstall();
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [item(1)], nextCursor: null }),
  });
  renderApp("/inbox", alice);
  try {
    const region = await screen.findByRole("region", { name: "Suggestion" });
    const list = await screen.findByRole("list", { name: "Inbox" });
    expect(region.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    await cleanup();
  }
});

test("on a phone, an empty Inbox shows the install suggestion above the empty line", async () => {
  const cleanup = await dueInstall();
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [], nextCursor: null }),
  });
  renderApp("/inbox", aliceWithChief);
  try {
    const region = await screen.findByRole("region", { name: "Suggestion" });
    const empty = await screen.findByText("Nothing in your inbox.");
    expect(region.compareDocumentPosition(empty)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    await cleanup();
  }
});

/** The installed app on a launch where notifications have not been asked about. */
const pushRoutes = {
  "GET /api/push/key": () => json({ publicKey: "BAECA_r7_P0" }),
  "GET /api/push/subscriptions": () => json({ devices: [] }),
};
function dueNotify() {
  fakeMatchMedia.installWidth(390);
  localStorage.setItem("bwn-notify-hint", JSON.stringify({ days: ["2026-11-19"], dismissals: 0 }));
  vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => "denied" });
  vi.stubGlobal("PushManager", class {});
  const serviceWorker = {
    addEventListener() {},
    removeEventListener() {},
    ready: Promise.resolve({ pushManager: { getSubscription: async () => null } }),
  };
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: serviceWorker });
  Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
  return () => {
    // Unmount while the faked browser is still there: the shell's cleanups use it.
    rtlCleanup();
    Reflect.deleteProperty(navigator, "standalone");
    Reflect.deleteProperty(navigator, "serviceWorker");
    vi.unstubAllGlobals();
    localStorage.clear();
  };
}

test("in the installed app, the notify suggestion sits above the rows", async () => {
  const cleanup = dueNotify();
  mockApi({
    ...pushRoutes,
    "GET /api/inbox?": () => json({ chats: [], items: [item(1)], nextCursor: null }),
  });
  renderApp("/inbox", alice);
  try {
    const region = await screen.findByRole("region", { name: "Suggestion" });
    expect(region).toHaveTextContent("Get notified when an agent writes to you");
    const list = await screen.findByRole("list", { name: "Inbox" });
    expect(region.compareDocumentPosition(list)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    cleanup();
  }
});

test("in the installed app, an empty Inbox shows the notify suggestion above the empty line", async () => {
  const cleanup = dueNotify();
  mockApi({
    ...pushRoutes,
    "GET /api/inbox?": () => json({ chats: [], items: [], nextCursor: null }),
  });
  renderApp("/inbox", aliceWithChief);
  try {
    const region = await screen.findByRole("region", { name: "Suggestion" });
    const empty = await screen.findByText("Nothing in your inbox.");
    expect(region.compareDocumentPosition(empty)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  } finally {
    cleanup();
  }
});

const itemLinks = () =>
  within(screen.getByRole("list", { name: "Inbox" }))
    .getAllByRole("link")
    .map((a) => a.getAttribute("data-inbox-id"));

/** Items by number: later numbers are newer. Unread ones are in the live list; the server drops a read one. */
function liveInbox(rows: ReturnType<typeof item>[]) {
  const state = new Map(rows.map((r) => [r.id, { ...r, read: false }]));
  const api = mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [...state.values()]
          .filter((r) => !r.read)
          .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
        nextCursor: null,
      }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
  });
  for (const r of rows)
    api.on(`POST /api/inbox/${r.id}/read`, () => {
      state.set(r.id, { ...r, read: true });
      return json({ readAt: at(15, 0) });
    });
  return { api, state };
}
const itemAt = (n: number, h: number, m: number) => item(n, { createdAt: at(h, m) });

test("the selected item stays after it is read and the refetch drops it, with the pointer outside the list; it leaves once another row is selected", async () => {
  fakeMatchMedia.installWidth(1280);
  const { api } = liveInbox([itemAt(1, 14, 10), itemAt(2, 14, 20), itemAt(3, 14, 30)]);
  const app = renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("link", { name: /^Unread, From @dev.*14:20/ }));
  await waitFor(() => expect(app.router.state.location.search).toEqual({ item: "i2" }));
  await waitFor(() => expect(api.calls.some((c) => c.url.endsWith("/i2/read"))).toBe(true));
  await userEvent.unhover(screen.getByRole("list", { name: "Inbox" }));
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() =>
    expect(api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length).toBeGreaterThan(1),
  );
  await act(async () => {});
  expect(itemLinks()).toEqual(["i3", "i2", "i1"]);
  expect(screen.getByRole("link", { name: /From @dev.*14:20/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await userEvent.click(screen.getByRole("link", { name: /^Unread, From @dev.*14:30/ }));
  await userEvent.unhover(screen.getByRole("list", { name: "Inbox" }));
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  await waitFor(() => expect(itemLinks()).toEqual(["i3", "i1"]));
});

test("selecting the next row from the pane drops the previously selected, read row, and the new row is current and scrolled into view", async () => {
  fakeMatchMedia.installWidth(1280);
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  const { api } = liveInbox([itemAt(1, 14, 10), itemAt(2, 14, 20), itemAt(3, 14, 30)]);
  const app = renderApp("/inbox", alice);
  await userEvent.click(await screen.findByRole("link", { name: /^Unread, From @dev.*14:20/ }));
  await waitFor(() => expect(api.calls.some((c) => c.url.endsWith("/i2/read"))).toBe(true));
  await userEvent.unhover(screen.getByRole("list", { name: "Inbox" }));
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() =>
    expect(api.calls.filter((c) => c.url.startsWith("/api/inbox?")).length).toBeGreaterThan(1),
  );
  await act(async () => {});
  expect(itemLinks()).toContain("i2");
  scroll.mockClear();
  // The pane's own next: a navigation the list did not make.
  await act(() => app.router.navigate({ to: "/inbox", search: { item: "i1" } }));
  await waitFor(() => expect(itemLinks()).not.toContain("i2"));
  const row = screen.getByRole("link", { name: /From @dev.*14:10/ });
  expect(row).toHaveAttribute("aria-current", "true");
  await waitFor(() => expect(scroll.mock.contexts).toContain(row));
  scroll.mockRestore();
});

test("a deep link to a hidden item shows its row, read, in its time slot", async () => {
  fakeMatchMedia.installWidth(1280);
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [],
        items: [itemAt(3, 14, 30), itemAt(1, 14, 10)].map((r) => ({ ...r, read: false })),
        nextCursor: null,
      }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
    "GET /api/inbox/i2": () => json({ item: itemAt(2, 14, 20) }),
  });
  renderApp("/inbox?item=i2", alice);
  const row = await screen.findByRole("link", { name: /^From @dev.*14:20/ });
  expect(row).toHaveAttribute("aria-current", "true");
  expect(screen.queryByRole("link", { name: /^Unread, From @dev.*14:20/ })).toBeNull();
  expect(itemLinks()).toEqual(["i3", "i2", "i1"]);
});

test("the selected item's fallback row does not move the paging cutoff: a chat between the oldest loaded item and the fallback still shows", async () => {
  fakeMatchMedia.installWidth(1280);
  mockApi({
    "GET /api/inbox?": () =>
      json({
        chats: [chat("bo", "Bo", { latest: { createdAt: at(14, 15) } })],
        items: [itemAt(3, 14, 30), itemAt(1, 14, 10)].map((r) => ({ ...r, read: false })),
        nextCursor: "c1",
      }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
    "GET /api/inbox/i2": () => json({ item: itemAt(2, 14, 20) }),
  });
  renderApp("/inbox?item=i2", alice);
  await screen.findByRole("link", { name: /^From @dev.*14:20/ });
  expect(rowOf("bo")).not.toBeNull();
  expect(itemLinks()).toEqual(["i3", "i2", `chat:${refFor("bo")}`, "i1"]);
});

test("an inbox with only read items says it's all caught up and links to Show read", async () => {
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [], nextCursor: null, hasHidden: true }),
  });
  renderApp("/inbox", aliceWithChief);
  expect(await screen.findByText("You're all caught up.")).toBeInTheDocument();
  expect(screen.getByText(/Read items are hidden\./)).toBeInTheDocument();
  expect(screen.queryByText("Nothing in your inbox.")).toBeNull();
  const link = await screen.findByRole("link", { name: "Show read" });
  expect(link).toHaveAttribute("href", "/inbox?read=true");
});

test("following the link turns the toggle on and moves focus to it", async () => {
  mockApi({
    "GET /api/inbox?": (_b, url) =>
      json({
        chats: [],
        items: url.includes("all=true") ? [item(1)] : [],
        nextCursor: null,
        hasHidden: true,
      }),
  });
  renderApp("/inbox", aliceWithChief);
  await userEvent.click(await screen.findByRole("link", { name: "Show read" }));
  const toggle = await screen.findByRole("button", { name: "Show read" });
  await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "true"));
  expect(toggle).toHaveFocus();
});

test("an inbox that never had anything keeps 'Nothing in your inbox.'", async () => {
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [], nextCursor: null, hasHidden: false }),
  });
  renderApp("/inbox", aliceWithChief);
  expect(await screen.findByText("Nothing in your inbox.")).toBeInTheDocument();
  expect(screen.queryByText("You're all caught up.")).toBeNull();
});
