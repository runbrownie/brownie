import type { ChatEntry, ServerMessage } from "@brownie/shared";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mergePrincipals } from "@/features/principals/api";
import type { Session } from "@/lib/session";
import {
  ALICE_REF,
  chatMsg,
  DEV_REF,
  json,
  mine,
  page,
  principal,
  stubChatApi,
} from "@/test/chat-fixtures";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { onChatChanged } from "./use-chat";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({
  onMessage: undefined as undefined | ((m: ServerMessage) => void),
}));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: {
    onStatus?: (s: string) => void;
    onOpen?: () => void;
    onMessage?: (m: ServerMessage) => void;
  }) => {
    ws.onMessage = o.onMessage;
    setTimeout(() => {
      o.onStatus?.("open");
      o.onOpen?.();
    }, 0);
    return { close() {}, status: () => "open", send: () => true };
  },
}));
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => {}) },
  });
});

const QA_REF = "0qa00000";
const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `Paragraph ${i + 1}`).join("\n\n");
const row = (key: string) => document.querySelector<HTMLElement>(`[data-row="${key}"]`);
const openMenu = async (r: HTMLElement | null) => {
  const wrap = r?.closest("[data-row-wrap]") as HTMLElement;
  fireEvent.pointerDown(within(wrap).getByRole("button", { name: "Row actions" }), {
    button: 0,
    pointerType: "mouse",
  });
  return screen.findByRole("menu");
};

test("your message is unboxed under its speaker line 'You' and clamped at 40 lines", async () => {
  stubChatApi({ chat: () => page([mine(1, { body: paragraphs(60) })]) });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const r = (await waitFor(() => {
    const el = row("m1");
    expect(el).not.toBeNull();
    return el;
  })) as HTMLElement;
  expect(r.querySelector("[data-message-block]")).toBeNull();
  expect(within(r).getByText("You")).toBeInTheDocument();
  expect(within(r).getByRole("button", { name: "Show all" })).toBeInTheDocument();
  expect(within(r).queryByText("Paragraph 60")).toBeNull();
  fireEvent.click(within(r).getByRole("button", { name: "Show all" }));
  expect(await within(r).findByText("Paragraph 60")).toBeInTheDocument();
});

test("a human message keeps its urgent badge, attachments and Also-to", async () => {
  stubChatApi({
    principals: [principal(QA_REF, "qa")],
    chat: () =>
      page([
        mine(1, {
          urgent: true,
          recipients: [{ ref: DEV_REF }, { ref: QA_REF }],
          body: "see this\n\n[attached: .brownie/uploads/20261123-0a1b2c3d-0000-4000-8000-000000000001-notes.txt]",
          attachments: [
            {
              uploadId: "0a1b2c3d-0000-4000-8000-000000000001",
              name: "notes.txt",
              kind: "text",
              bytes: 12,
            },
          ],
        }),
      ]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const r = (await waitFor(() => {
    const el = row("m1");
    expect(el).not.toBeNull();
    return el;
  })) as HTMLElement;
  expect(within(r).getByText("Urgent")).toBeInTheDocument();
  expect(await within(r).findByRole("group", { name: "Also to @qa" })).toBeInTheDocument();
  const files = within(r).getByRole("list", { name: "Attached files" });
  expect(
    (await within(files).findByRole("link", { name: /notes\.txt/ })).getAttribute("href"),
  ).toMatch(
    new RegExp(
      `^/api/agents/${refFor("dev")}/uploads/0a1b2c3d-0000-4000-8000-000000000001\\?uid=u1&sid=s1&exp=\\d+&sig=sig\\d+$`,
    ),
  );
  expect(within(r).queryByText(/\[attached:/)).toBeNull();
});

const outcome = (key: string, endedAt: string) =>
  ({
    kind: "turn_outcome",
    key,
    turnId: `t-${key}`,
    endedAt,
    eventSeq: null,
    outcome: "no_reply",
  }) as const;
const speakerLines = () => document.querySelectorAll("[data-speaker-line]").length;

test.each([
  ["the same sender within five minutes shares one speaker line", [mine(1), mine(2)], 1],
  [
    "a gap over five minutes starts a new speaker line",
    [mine(1), mine(2, { createdAt: "2026-11-23T09:06:00.000Z" })],
    2,
  ],
  ["a different sender starts a new speaker line", [mine(1), chatMsg(2)], 2],
  [
    "an item between the messages starts a new speaker line",
    [mine(1), outcome("m1", "2026-11-23T09:00:01.500Z"), mine(2)],
    2,
  ],
  ["an urgent message keeps its own speaker line", [mine(1), mine(2, { urgent: true })], 2],
] as const)("grouping: %s", async (_name, entries, lines) => {
  stubChatApi({ chat: () => page([...entries]) });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Ask 1");
  expect(speakerLines()).toBe(lines);
  // Every message still has its time on screen (a grouped one shows it on hover or focus).
  expect(document.querySelectorAll("[data-row] time")).toHaveLength(
    entries.filter((e) => e.kind === "message").length,
  );
});

test("after principal_updated, a chat speaker line shows the new handle", async () => {
  stubChatApi({ chat: () => page([chatMsg(1)]) });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Reply 1");
  const line = () => row("m1")?.querySelector("[data-speaker-line]") as HTMLElement;
  await waitFor(() => expect(queryClient.getQueryData(["principals"])).toBeDefined());
  expect(within(line()).getByText("@dev")).toBeInTheDocument();
  // The frame's handler merges the renamed principal like this.
  act(() => mergePrincipals(queryClient, [principal(DEV_REF, "builder")]));
  expect(await within(line()).findByText("@builder")).toBeInTheDocument();
  expect(within(line()).queryByText("@dev")).toBeNull();
});

test("a principal_updated frame relabels a mention chip in a message body with no principals fetch", async () => {
  stubChatApi({
    principals: [principal(QA_REF, "qa")],
    chat: () => page([chatMsg(1, { body: `ask <@${QA_REF}> about it` })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText(/about it/);
  const chip = () => document.querySelector<HTMLElement>(`[data-bwn-mention="${QA_REF}"]`);
  await waitFor(() => expect(chip()).toHaveTextContent("@qa"));
  const principalFetches = () =>
    vi.mocked(fetch).mock.calls.filter((c) => String(c[0]).startsWith("/api/principals")).length;
  const before = principalFetches();
  await waitFor(() => expect(ws.onMessage).toBeDefined());
  act(() => ws.onMessage?.({ type: "principal_updated", principal: principal(QA_REF, "quality") }));
  await waitFor(() => expect(chip()).toHaveTextContent("@quality"));
  expect(principalFetches()).toBe(before);
});

test("the agent's reply is unboxed prose and never clamped", async () => {
  stubChatApi({ chat: () => page([chatMsg(1, { body: paragraphs(60) })]) });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText("Paragraph 60")).toBeInTheDocument();
  const r = row("m1") as HTMLElement;
  expect(r.querySelector("[data-message-block]")).toBeNull();
  expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
});

test("'also to' counts the rest, and the full list is the accessible name and the menu's Recipients", async () => {
  const handles = ["qa", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8"];
  const others = handles.map((h) => `@${h}`);
  const refs = handles.map((_, i) => `0ther00${i}`);
  stubChatApi({
    principals: handles.map((h, i) => principal(refs[i] as string, h)),
    chat: () =>
      page([chatMsg(1, { recipients: [{ ref: ALICE_REF }, ...refs.map((ref) => ({ ref }))] })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const group = await screen.findByRole("group", { name: `Also to ${others.join(", ")}` });
  expect(group).toHaveTextContent("also to");
  expect(group).toHaveTextContent("and 8 others");
  const menu = await openMenu(row("m1"));
  expect(within(menu).getByText("Recipients")).toBeInTheDocument();
  expect(menu).toHaveTextContent(["@alice", ...others].join(", "));
});

test("one other recipient reads 'also to @qa', with no count", async () => {
  stubChatApi({
    principals: [principal(QA_REF, "qa")],
    chat: () => page([mine(1, { recipients: [{ ref: DEV_REF }, { ref: QA_REF }] })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const group = await screen.findByRole("group", { name: "Also to @qa" });
  expect(group).toHaveTextContent("also to");
  expect(group).not.toHaveTextContent("others");
});

test("a recipient the cache can't name yet reads '@…', and '@unknown' only once the server says nobody has it", async () => {
  const GHOST = "0gh00000";
  stubChatApi({
    principals: [principal(QA_REF, "qa")],
    chat: () =>
      page([mine(1, { recipients: [{ ref: DEV_REF }, { ref: GHOST }, { ref: QA_REF }] })]),
  });
  const base = fetch as unknown as (u: string, i?: RequestInit) => Promise<Response>;
  let answer: (r: Response) => void = () => {};
  let asked = false;
  vi.stubGlobal("fetch", (u: string, i?: RequestInit) =>
    u.includes(`/api/principals?refs=`)
      ? new Promise<Response>((r) => {
          asked = true;
          answer = r;
        })
      : base(u, i),
  );
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  // Once the list has loaded (it names @qa), the ghost is still only pending.
  await screen.findByRole("group", { name: "Also to @…, @qa" });
  expect(document.body).not.toHaveTextContent("@unknown");
  await waitFor(() => expect(asked).toBe(true));
  await act(async () => answer(json({ principals: [] })));
  await screen.findByRole("group", { name: "Also to @unknown, @qa" });
});

test("the row menu: Copy text, Copy link to ?message=, View in session; no Recipients without others", async () => {
  stubChatApi({ chat: () => page([chatMsg(1)]) });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Reply 1");
  const menu = await openMenu(row("m1"));
  const items = within(menu)
    .getAllByRole("menuitem")
    .map((i) => i.textContent);
  expect(items).toEqual(["Copy text", "Copy link", "View in session"]);
  expect(screen.queryByText("Recipients")).toBeNull();
  const session = within(menu).getByText("View in session").closest("a");
  expect(session).toHaveAttribute("href", `/agents/${refFor("dev")}/session?message=m1`);
  fireEvent.click(within(menu).getByText("Copy link"));
  await waitFor(() =>
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      `${location.origin}/agents/${refFor("dev")}/chat?message=m1`,
    ),
  );
});

test("a pending message waits for the agent's step and cancels in place, with Undo", async () => {
  const calls: string[] = [];
  stubChatApi({
    chat: () => page([mine(1, { state: "pending" })]),
    other: (url, init) => {
      if (!url.includes("/queue/")) return undefined;
      calls.push(`${init?.method} ${url}`);
      return init?.method === "DELETE"
        ? json({
            item: {
              id: "m1",
              kind: "message",
              from: "@alice",
              fromKind: "human",
              createdAt: "2026-11-23T09:00:00.000Z",
            },
          })
        : json({});
    },
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const status = await screen.findByText("Waiting for Dev agent's current step");
  const r = row("m1") as HTMLElement;
  // The status replaces the time in the speaker line and describes the message.
  expect(r.querySelector("[data-speaker-line] time")).toHaveAttribute("aria-hidden", "true");
  expect(r).toHaveAccessibleDescription("Waiting for Dev agent's current step");
  expect(status.closest("[data-speaker-line]")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("Message cancelled.")).toBeInTheDocument();
  expect(screen.queryByText("Ask 1")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(await screen.findByText("Ask 1")).toBeInTheDocument();
  expect(calls).toEqual([
    `DELETE /api/agents/${refFor("dev")}/queue/m1`,
    `POST /api/agents/${refFor("dev")}/queue/m1/restore`,
  ]);
});

test("a pending message to a paused agent waits for the browser's hand-back (spec §8.5)", async () => {
  stubChatApi({
    chat: () => page([mine(1, { state: "pending" })]),
    agent: {
      status: "paused",
      takeover: {
        by: "<@0ada0000|ada>",
        name: "Ada Lovelace",
        since: "2026-11-23T09:00:00.000Z",
        phase: "held",
      },
    },
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const held = "Waits until the browser is handed back";
  expect(await screen.findByText(held, { selector: "[data-speaker-line] *" })).toBeInTheDocument();
  expect(row("m1")).toHaveAccessibleDescription(held);
  expect(screen.queryByText("Waiting for Dev agent's current step")).toBeNull();
});

test("a rejected message shows 'Not delivered: <reason>' and no Retry", async () => {
  stubChatApi({
    chat: () => page([mine(1, { state: "rejected", rejectReason: "the agent was terminated" })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText("Not delivered: the agent was terminated")).toBeInTheDocument();
  expect(row("m1")).toHaveAccessibleDescription("Not delivered: the agent was terminated");
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
});

test("a held message's status becomes its time once delivered, announced politely", async () => {
  let state: "pending" | "delivered" = "pending";
  stubChatApi({ chat: () => page([mine(1, { state })]) });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Waiting for Dev agent's current step");
  state = "delivered";
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await waitFor(() =>
    expect(screen.queryByText("Waiting for Dev agent's current step")).toBeNull(),
  );
  const r = row("m1") as HTMLElement;
  expect(r.querySelector("[data-speaker-line] time")).not.toHaveAttribute("aria-hidden");
  expect(r).not.toHaveAccessibleDescription("Waiting for Dev agent's current step");
  const region = document
    .querySelector("[data-chat-view]")
    ?.parentElement?.querySelector("[role=status]");
  expect(region).toHaveTextContent("Delivered to Dev agent.");
});

test("the empty thread says so", async () => {
  stubChatApi({ chat: () => page([]) });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText("No messages with Dev agent yet.")).toBeInTheDocument();
});

test("a failed load says so; Retry shows the skeleton, then the thread", async () => {
  let fail = true;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const requests = stubChatApi({
    chat: async () => {
      if (fail) return json({ error: { code: "internal" } }, 500);
      await gate;
      return page([chatMsg(1)]);
    },
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText("Couldn't load this chat.")).toBeInTheDocument();
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(document.querySelector("[data-chat-skeleton]")).not.toBeNull());
  expect(screen.queryByText("Couldn't load this chat.")).toBeNull();
  release();
  expect(await screen.findByText("Reply 1")).toBeInTheDocument();
  expect(requests).toHaveLength(2);
});

test("?message= lands on the message with the arrival tint, and Jump to latest leaves the window", async () => {
  const requests = stubChatApi({
    chat: (url) =>
      url.includes("around=m2")
        ? page([chatMsg(1), chatMsg(2), chatMsg(3)], { newerCursor: "n" })
        : page([chatMsg(1), chatMsg(2), chatMsg(3), chatMsg(4)]),
  });
  const { router } = renderApp(`/agents/${refFor("dev")}/chat?message=m2`, alice);
  await screen.findByText("Reply 2");
  await waitFor(() => expect(row("m2")).toHaveAttribute("data-arrived"));
  expect(row("m1")).not.toHaveAttribute("data-arrived");
  const jump = screen.getByRole("button", { name: /Jump to latest/ });
  expect(jump.closest("[inert]")).toBeNull();
  fireEvent.click(jump);
  await waitFor(() => expect(router.state.location.search).toEqual({}));
  expect(await screen.findByText("Reply 4")).toBeInTheDocument();
  expect(requests).toContain(`/api/agents/${refFor("dev")}/chat?around=m2`);
});

test("a terminated agent's composer place is a read-only line", async () => {
  stubChatApi({ chat: () => page([chatMsg(1)]), agent: { status: "terminated" } });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(
    await screen.findByText("This agent was terminated. The chat is read-only."),
  ).toBeInTheDocument();
});

test("an archived agent's composer place is the archived notice", async () => {
  stubChatApi({
    chat: () => page([chatMsg(1)]),
    agent: { archivedAt: "2026-11-22T10:00:00.000Z" },
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText(/^This agent is archived\./)).toBeInTheDocument();
});

test("a working line is the last row; the outcome takes its place in the same node", async () => {
  let working = true;
  stubChatApi({
    chat: () =>
      working
        ? page([mine(1)], { working: { key: "m1", since: new Date().toISOString() } })
        : page([
            mine(1),
            {
              kind: "turn_outcome",
              key: "m1",
              turnId: "t1",
              endedAt: "2026-11-23T09:05:00.000Z",
              eventSeq: 7,
              outcome: "no_reply",
            },
          ]),
  });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Ask 1");
  const line = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-status-line]");
    expect(el).toHaveAttribute("data-status-line", "working");
    return el as HTMLElement;
  });
  expect(line).toHaveTextContent(/^\d+s · .*is working · Open session$/);
  expect(line).not.toHaveAttribute("data-live");
  expect(line.nextElementSibling).toBeNull();
  working = false;
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await waitFor(() =>
    expect(document.querySelector("[data-status-line]")).toHaveAttribute(
      "data-status-line",
      "no_reply",
    ),
  );
  // The same element, no fade.
  expect(document.querySelector("[data-status-line]")).toBe(line);
  expect(line).not.toHaveAttribute("data-live");
  expect(line).toHaveTextContent(/finished without replying · Open session$/);
  expect(within(line).getByRole("link")).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/session?event=7`,
  );
  expect(
    within(line).getByRole("link", { name: /^Open session at \d\d:\d\d$/ }),
  ).toBeInTheDocument();
});

test.each([
  ["stopped", "Dev agent was stopped before replying · Open session"],
  ["error", "Dev agent hit an error before replying · Open session"],
] as const)("the %s outcome line", async (outcome, text) => {
  stubChatApi({
    chat: () =>
      page([
        mine(1),
        {
          kind: "turn_outcome",
          key: "m1",
          turnId: "t1",
          endedAt: "2026-11-23T09:05:00.000Z",
          eventSeq: null,
          outcome,
        },
      ]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const line = await waitFor(() => {
    const el = document.querySelector<HTMLElement>("[data-status-line]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(line).toHaveTextContent(text);
  expect(within(line).getByRole("link")).toHaveAttribute(
    "href",
    `/agents/${refFor("dev")}/session`,
  );
});

test("a live message fades in; what was loaded does not", async () => {
  let thread = [chatMsg(1), chatMsg(2)];
  const { queryClient } =
    (stubChatApi({ chat: () => page(thread) }), renderApp(`/agents/${refFor("dev")}/chat`, alice));
  await screen.findByText("Reply 2");
  expect(document.querySelector("[data-live]")).toBeNull();
  thread = [...thread, chatMsg(3)];
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await screen.findByText("Reply 3");
  expect(row("m3")?.closest("[data-row-wrap]")).toHaveAttribute("data-live");
  expect(row("m2")?.closest("[data-row-wrap]")).not.toHaveAttribute("data-live");
});

test("a live reply and an outcome are announced politely; a load announces nothing", async () => {
  let thread = [chatMsg(1)];
  const { queryClient } =
    (stubChatApi({ chat: () => page(thread) }), renderApp(`/agents/${refFor("dev")}/chat`, alice));
  await screen.findByText("Reply 1");
  const status = () => document.querySelector<HTMLElement>('[data-chat-view] ~ [role="status"]');
  expect(status()).toHaveAttribute("aria-live", "polite");
  expect(status()).toHaveTextContent("");
  thread = [...thread, chatMsg(2)];
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await waitFor(() => expect(status()).toHaveTextContent("Dev agent: Reply 2"));
});

test("Load earlier adds older messages above the loaded ones", async () => {
  stubChatApi({
    chat: (url) =>
      url.includes("before=c")
        ? page([chatMsg(1), chatMsg(2)])
        : page([chatMsg(3), chatMsg(4)], { nextCursor: "c" }),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  fireEvent.click(await screen.findByRole("button", { name: "Load earlier" }));
  await screen.findByText("Reply 1");
  const order = [...document.querySelectorAll("[data-row]")].map((r) => r.getAttribute("data-row"));
  expect(order).toEqual(["m1", "m2", "m3", "m4"]);
  expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();
});

/** jsdom has no layout: a scroll position per element, and a 1000px tall content in a 100px box. */
function stubScrolling() {
  const store = new WeakMap<object, number>();
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const saved = ["scrollTop", "scrollHeight", "clientHeight"].map(
    (k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const,
  );
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get() {
      return store.get(this) ?? 0;
    },
    set(v: number) {
      store.set(this, v);
    },
  });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 1000 });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 100 });
  return () => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(proto, k, d);
      else Reflect.deleteProperty(proto, k);
    }
  };
}

test("stick to the bottom; a reader who looked up gets Jump to latest with the count", async () => {
  const restore = stubScrolling();
  try {
    let thread = [chatMsg(1), chatMsg(2)];
    const { queryClient } =
      (stubChatApi({ chat: () => page(thread) }),
      renderApp(`/agents/${refFor("dev")}/chat`, alice));
    await screen.findByText("Reply 2");
    const scroller = document.querySelector<HTMLElement>("[data-chat-view]") as HTMLElement;
    // Pinned: a new message keeps the view at the bottom, no pill.
    thread = [...thread, chatMsg(3)];
    act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
    await screen.findByText("Reply 3");
    expect(scroller.scrollTop).toBe(1000);
    expect(
      screen.getByRole("button", { name: /Jump to latest/, hidden: true }),
    ).not.toHaveAttribute("data-shown");
    // The reader looks up: the next message waits behind the pill.
    fireEvent.wheel(scroller, { deltaY: -50 });
    thread = [...thread, chatMsg(4)];
    act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
    await screen.findByText("Reply 4");
    const pill = await screen.findByRole("button", { name: "1 new message" });
    expect(pill).toHaveAttribute("data-shown");
    scroller.scrollTop = 200;
    fireEvent.click(pill);
    expect(scroller.scrollTop).toBe(1000);
  } finally {
    restore();
  }
});

// Spec §6.2–§6.3: a Chief of Staff's action rows, one muted line per org write, placed by the server.
type ActionEntry = Extract<import("@brownie/shared").ChatEntry, { kind: "action" }>;
const AT = (s: number) => new Date(Date.UTC(2026, 10, 23, 9, 0, s)).toISOString();
const action = (id: string, over: Partial<ActionEntry> = {}): ActionEntry => ({
  kind: "action",
  id,
  turnId: "t1",
  verb: "agent_created",
  subjectKind: "agent",
  subject: QA_REF,
  subjectExists: true,
  effect: null,
  detail: null,
  handle: null,
  change: null,
  object: null,
  target: null,
  count: null,
  failed: false,
  reason: null,
  createdAt: AT(1),
  placedAt: AT(2),
  rank: 1,
  ...over,
});
/** The line an action row reads, without the mention chips' screen-reader names. */
const lineOf = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  for (const sr of copy.querySelectorAll(".sr-only")) sr.remove();
  return copy.textContent?.replace(/\s+/g, " ").trim();
};
const actionLines = () => [...document.querySelectorAll("[data-action-row]")].map(lineOf);
const renderActions = async (
  entries: import("@brownie/shared").ChatEntry[],
  principals: import("@brownie/shared").VisiblePrincipalItem[] = [principal(QA_REF, "qa")],
) => {
  stubChatApi({
    principals: [...principals, principal(refFor("ops"), "ops")],
    chat: () => page([mine(1, { body: "Set it up" }), chatMsg(2, { body: "Done" }), ...entries]),
  });
  const r = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Done");
  await waitFor(() => expect(document.querySelector("[data-action-row]")).not.toBeNull());
  return r;
};

test("seven actions in one turn show five rows and 'and 2 more', a link to the list", async () => {
  await renderActions(Array.from({ length: 7 }, (_, i) => action(`a${i}`, { createdAt: AT(i) })));
  await waitFor(() => expect(actionLines()).toEqual(Array(5).fill("Created agent @qa")));
  expect(screen.getByRole("link", { name: "and 2 more" })).toHaveAttribute("href", "/agents");
});

test("a group past five of mixed kinds shows the rest in place from 'and N more'", async () => {
  await renderActions([
    ...Array.from({ length: 5 }, (_, i) =>
      action(`a${i}`, { verb: "profile_created", subjectKind: "profile", subject: `p${i}` }),
    ),
    action("k", { verb: "kit_created", subjectKind: "kit", subject: "github" }),
    action("t", { verb: "task_created", subjectKind: "task", subject: "T-12" }),
  ]);
  expect(actionLines()).toHaveLength(5);
  const more = screen.getByRole("button", { name: "and 2 more" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(more);
  expect(actionLines().slice(5)).toEqual(["Created kit github", "Created task T-12"]);
});

/** A sensitive row as the server stores it: its sentence, its Review section and its parts. */
const sensitive = (
  id: string,
  change: import("@brownie/shared").SensitiveVerb,
  effect: string,
  over: Partial<ActionEntry> = {},
) =>
  action(id, {
    verb: change,
    effect,
    detail: null,
    change,
    target: { kind: "agent", ref: QA_REF, handle: "qa" },
    ...over,
  });

test("sensitive and failed rows always show and never count toward the five; 'and N more' counts the hidden plain rows", async () => {
  await renderActions([
    action("a0", { createdAt: AT(0) }),
    sensitive("s", "browser_on", "Turned on Browser for @qa", {
      detail: "browser",
      createdAt: AT(1),
    }),
    ...Array.from({ length: 5 }, (_, i) => action(`a${i + 1}`, { createdAt: AT(i + 2) })),
    action("x", {
      verb: "agent_updated",
      failed: true,
      reason: "No such agent.",
      createdAt: AT(9),
    }),
    action("a6", { createdAt: AT(10) }),
  ]);
  expect(actionLines()).toEqual([
    "Created agent @qa",
    "Turned on Browser for @qa · Review",
    ...Array(4).fill("Created agent @qa"),
    "Couldn't update @qa · No such agent.",
  ]);
  // Two plain rows are hidden, both agents: a link to the list.
  expect(screen.getByRole("link", { name: "and 2 more" })).toHaveAttribute("href", "/agents");
});

test("hidden plain rows of mixed kinds show in place, after the group's sensitive rows", async () => {
  await renderActions([
    ...Array.from({ length: 5 }, (_, i) =>
      action(`a${i}`, { verb: "profile_created", subjectKind: "profile", subject: `p${i}` }),
    ),
    action("k", { verb: "kit_created", subjectKind: "kit", subject: "github" }),
    sensitive("s", "unsandboxed", "Unsandboxed @qa", { detail: "runner" }),
    action("t", { verb: "task_created", subjectKind: "task", subject: "T-12" }),
  ]);
  expect(actionLines()).toEqual([
    ...Array.from({ length: 5 }, (_, i) => `Created profile p${i}`),
    "Unsandboxed @qa · Review",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "and 2 more" }));
  expect(actionLines().slice(5)).toEqual([
    "Created kit github",
    "Unsandboxed @qa · Review",
    "Created task T-12",
  ]);
});

test("five actions in one turn show all five; two turns' groups count apart", async () => {
  await renderActions([
    ...Array.from({ length: 4 }, (_, i) => action(`a${i}`, { subject: QA_REF })),
    ...Array.from({ length: 4 }, (_, i) => action(`b${i}`, { subject: QA_REF, turnId: "t2" })),
  ]);
  expect(actionLines()).toHaveLength(8);
  expect(screen.queryByText(/more$/)).toBeNull();
});

test.each([
  ["agent_created", "agent", QA_REF, null, "Created agent @qa", /@qa/, `/agents/${QA_REF}/chat`],
  ["agent_updated", "agent", QA_REF, null, "Updated @qa", /@qa/, `/agents/${QA_REF}/chat`],
  ["agent_archived", "agent", QA_REF, null, "Archived @qa", /@qa/, `/agents/${QA_REF}/chat`],
  ["agent_unarchived", "agent", QA_REF, null, "Unarchived @qa", /@qa/, `/agents/${QA_REF}/chat`],
  ["agent_restarted", "agent", QA_REF, null, "Restarted @qa", /@qa/, `/agents/${QA_REF}/chat`],
  ["profile_created", "profile", "dev", null, "Created profile dev", "dev", "/profiles/dev"],
  ["profile_updated", "profile", "dev", null, "Updated profile dev", "dev", "/profiles/dev"],
  ["kit_created", "kit", "github", null, "Created kit github", "github", "/kits/github"],
  ["kit_updated", "kit", "github", null, "Updated kit github", "github", "/kits/github"],
  ["source_added", "source", "o/r", null, "Added skills from o/r", "o/r", "/skills"],
  ["source_updated", "source", "o/r", null, "Updated skills from o/r", "o/r", "/skills"],
  [
    "secret_renamed",
    "secret",
    "GitHub token",
    null,
    "Renamed secret GitHub token",
    "GitHub token",
    "/settings/secrets",
  ],
  [
    "settings_changed",
    "settings",
    "team",
    null,
    "Changed team settings",
    "team settings",
    "/settings/team",
  ],
  [
    "schedule_created",
    "schedule",
    "S-3",
    QA_REF,
    "Scheduled S-3, a message to @qa",
    "S-3",
    "/schedules",
  ],
  ["schedule_updated", "schedule", "S-3", null, "Changed schedule S-3", "S-3", "/schedules"],
  ["schedule_cancelled", "schedule", "S-3", null, "Cancelled schedule S-3", "S-3", "/schedules"],
  ["task_created", "task", "T-12", null, "Created task T-12", "T-12", "/tasks/T-12"],
  ["task_assigned", "task", "T-12", QA_REF, "Assigned T-12 to @qa", "T-12", "/tasks/T-12"],
  ["task_status", "task", "T-12", "done", "Moved T-12 to Done", "T-12", "/tasks/T-12"],
] as const)(
  "%s reads its sentence and links its subject",
  async (verb, subjectKind, subject, detail, line, name, href) => {
    await renderActions([action("a", { verb, subjectKind, subject, detail })]);
    await waitFor(() => expect(actionLines()).toEqual([line]));
    const row = document.querySelector("[data-action-row]") as HTMLElement;
    expect(within(row).getByRole("link", { name })).toHaveAttribute("href", href);
    expect(within(row).queryByRole("link", { name: /^Review/ })).toBeNull();
  },
);

test.each([
  ["deleted", "profile_deleted", "profile", "dev", "Deleted profile dev"],
  ["deleted", "kit_deleted", "kit", "github", "Deleted kit github"],
  ["removed", "source_removed", "source", "o/r", "Removed skills from o/r"],
  ["deleted", "secret_deleted", "secret", "GitHub token", "Deleted secret GitHub token"],
  ["removed", "credential_removed", "credential", "work-claude", "Removed credential work-claude"],
  ["gone", "agent_updated", "agent", QA_REF, "Updated @qa"],
] as const)("a %s subject is text, not a link: %s", async (_, verb, subjectKind, subject, line) => {
  await renderActions([action("a", { verb, subjectKind, subject, subjectExists: false })]);
  await waitFor(() => expect(actionLines()).toEqual([line]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(within(row).queryByRole("link")).toBeNull();
});

const PENNY = refFor("penny");
const named = (...refs: string[]) => refs.map((ref) => ({ ref, handle: null }));
const projectRow = (verb: ActionEntry["verb"], over: Partial<ActionEntry> = {}) =>
  action("a", { verb, subjectKind: "project", subject: "Brownie", ...over });

test.each([
  ["project_created", undefined, "Created project Brownie"],
  ["project_updated", undefined, "Updated project Brownie"],
  ["project_archived", undefined, "Archived project Brownie"],
  ["project_restored", undefined, "Restored project Brownie"],
  ["project_agents_added", named(QA_REF), "Added @qa to Brownie"],
  ["project_agents_removed", named(QA_REF), "Removed @qa from Brownie"],
  ["project_agents_added", named(QA_REF, PENNY), "Added @qa and @penny to Brownie"],
  [
    "project_agents_added",
    named(QA_REF, PENNY, refFor("a"), refFor("b"), refFor("c")),
    "Added @qa, @penny and 3 more to Brownie",
  ],
] as const)(
  "%s names agents as chips and links the project's page by its id: %#",
  async (verb, agents, line) => {
    await renderActions(
      [projectRow(verb, { projectId: "p1", ...(agents ? { agents: [...agents] } : {}) })],
      [principal(QA_REF, "qa"), principal(PENNY, "penny")],
    );
    await waitFor(() => expect(actionLines()).toEqual([agents ? `${line} · Review` : line]));
    const row = document.querySelector("[data-action-row]") as HTMLElement;
    const chips = [...(agents ?? [])].slice(0, 2).map((a) => `/agents/${a.ref}/chat`);
    expect(
      within(row)
        .queryAllByRole("link")
        .map((l) => l.getAttribute("href")),
    ).toEqual([
      ...chips,
      "/projects/p1",
      // A change of access ends with where it can be reviewed.
      ...(agents ? ["/projects/p1?details=agents"] : []),
    ]);
    expect(within(row).getByRole("link", { name: "Brownie" })).toBeInTheDocument();
  },
);

test("rows of two projects that had the same name link to their own pages", async () => {
  await renderActions([
    projectRow("project_created", { projectId: "p1" }),
    { ...projectRow("project_created", { projectId: "p2" }), id: "b" },
  ]);
  const links = [...document.querySelectorAll("[data-action-row] a")];
  expect(links.map((l) => l.getAttribute("href"))).toEqual(["/projects/p1", "/projects/p2"]);
});

test.each([
  ["stored without the project's id", {}],
  ["whose project is gone", { projectId: "p1", subjectExists: false }],
] as const)("a project row %s names it without a link", async (_, over) => {
  await renderActions([projectRow("project_created", over)]);
  await waitFor(() => expect(actionLines()).toEqual(["Created project Brownie"]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(within(row).queryByRole("link")).toBeNull();
});

test("a project row's renamed or ended agent is its chip, and a gone one reads as the handle the row kept", async () => {
  const ghost = refFor("ghost");
  await renderActions(
    [
      projectRow("project_agents_added", {
        agents: [
          { ref: QA_REF, handle: "old-qa" },
          { ref: ghost, handle: "ghost" },
        ],
      }),
    ],
    [{ ...principal(QA_REF, "qa"), state: "archived" }],
  );
  await waitFor(() => expect(actionLines()).toEqual(["Added @qa and @ghost to Brownie"]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(row.querySelector(`[data-bwn-mention="${QA_REF}"]`)).toHaveTextContent(
    "@qa, qa, archived",
  );
  goneName(row, "@ghost");
  expect(document.body.textContent).not.toContain(ghost);
});

test("a row of a project that no longer exists still names its agents, and links no project", async () => {
  await renderActions([
    projectRow("project_agents_removed", {
      agents: named(QA_REF),
      projectId: "p1",
      subjectExists: false,
    }),
  ]);
  await waitFor(() => expect(actionLines()).toEqual(["Removed @qa from Brownie"]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  goneName(row, "Brownie");
  expect(within(row).queryByRole("link", { name: /^Review/ })).toBeNull();
});

test.each([
  ["project_archived", "Couldn't archive project Brownie"],
  ["project_restored", "Couldn't restore project Brownie"],
] as const)("a refused %s row says what it couldn't do, and links nothing", async (verb, line) => {
  await renderActions([projectRow(verb, { failed: true, reason: "No." })]);
  await waitFor(() => expect(actionLines()[0]).toContain(line));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(within(row).queryByRole("link")).toBeNull();
});

test("the link at the end of a project's access row says whose agents it opens", async () => {
  await renderActions([
    projectRow("project_agents_added", { projectId: "p1", agents: named(QA_REF) }),
  ]);
  const link = await screen.findByRole("link", { name: "Review the agents of Brownie" });
  expect(link).toHaveTextContent(/^Review$/);
});

test("project rows past five end in a link to Projects", async () => {
  await renderActions(
    Array.from({ length: 7 }, (_, i) =>
      action(`a${i}`, { verb: "project_created", subjectKind: "project", subject: `P${i}` }),
    ),
  );
  expect(await screen.findByRole("link", { name: "and 2 more" })).toHaveAttribute(
    "href",
    "/projects",
  );
});

test("a schedule with no key reads 'Scheduled a message', with nothing linked but its target", async () => {
  await renderActions([
    action("a", { verb: "schedule_created", subjectKind: "schedule", subject: "", detail: QA_REF }),
  ]);
  await waitFor(() => expect(actionLines()).toEqual(["Scheduled a message to @qa"]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(
    within(row)
      .getAllByRole("link")
      .map((l) => l.getAttribute("href")),
  ).toEqual([`/agents/${QA_REF}/chat`]);
});

test.each([
  ["archived", "agent_archived", "Archived @qa"],
  ["terminated", "agent_updated", "Updated @qa"],
] as const)("an %s agent keeps its chip, in its ended state", async (state, verb, line) => {
  // The live handle, not the one the row snapshotted.
  await renderActions(
    [action("a", { verb, handle: "old-qa" })],
    [{ ...principal(QA_REF, "qa"), state }],
  );
  await waitFor(() => expect(actionLines()).toEqual([line]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(row.querySelector(`[data-bwn-mention="${QA_REF}"]`)).toHaveTextContent(
    `@qa, qa, ${state}`,
  );
});

/** The agent row's name part, which must be plain medium text: no link, no chip, no underline. */
const goneName = (row: Element, text: string) => {
  const el = [...row.querySelectorAll("span.font-medium")].find((e) => e.textContent === text);
  expect(el, `"${text}" as plain medium text`).toBeDefined();
  expect(el?.closest("a")).toBeNull();
  expect(el?.closest("[data-bwn-mention]")).toBeNull();
  return el as HTMLElement;
};

// Designer B6: a gone agent reads as the handle the row snapshotted, else "an agent"; its ref is never shown.
test.each([
  ["agent_updated", "Updated @ghost", "Updated an agent"],
  ["agent_archived", "Archived @ghost", "Archived an agent"],
  ["agent_restarted", "Restarted @ghost", "Restarted an agent"],
  ["agent_created", "Created agent @ghost", "Created an agent"],
] as const)(
  "a gone agent's %s row names its snapshotted handle, else 'an agent', never its ref",
  async (verb, named, unnamed) => {
    const ghost = refFor("ghost");
    await renderActions([
      action("a", { verb, subject: ghost, subjectExists: false, handle: "ghost" }),
      action("b", { verb, subject: ghost, subjectExists: false, handle: null, createdAt: AT(3) }),
    ]);
    await waitFor(() => expect(actionLines()).toEqual([named, unnamed]));
    const [a, b] = [...document.querySelectorAll("[data-action-row]")] as HTMLElement[];
    goneName(a as HTMLElement, "@ghost");
    goneName(b as HTMLElement, "an agent");
    for (const r of [a, b]) expect(within(r as HTMLElement).queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain(ghost);
  },
);

test("a failed row names a gone agent by its snapshotted handle, else 'an agent', never its ref", async () => {
  const ghost = refFor("ghost");
  await renderActions([
    action("a", {
      verb: "agent_restarted",
      subject: ghost,
      failed: true,
      reason: "Gone.",
      handle: "ghost",
    }),
    action("b", {
      verb: "agent_restarted",
      subject: ghost,
      failed: true,
      reason: "Gone.",
      createdAt: AT(3),
    }),
  ]);
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Couldn't restart @ghost · Gone.",
      "Couldn't restart an agent · Gone.",
    ]),
  );
  expect(document.body.textContent).not.toContain(ghost);
});

test.each([
  ["browser_on", "Turned on Browser for", "browser"],
  ["unsandboxed", "Unsandboxed", "runner"],
  ["secret_revoked", "Revoked GitHub token from", null],
] as const)(
  "a sensitive row (%s) whose agent is gone names its snapshotted handle, else 'an agent', never its ref",
  async (change, words, detail) => {
    const ghost = refFor("ghost");
    const object = change === "secret_revoked" ? "GitHub token" : null;
    const gone = (id: string, handle: string | null, at: number) =>
      sensitive(id, change, `${words} @ghost`, {
        subject: ghost,
        subjectExists: false,
        detail,
        object,
        handle,
        target: { kind: "agent", ref: ghost, handle },
        createdAt: AT(at),
      });
    await renderActions([gone("a", "ghost", 1), gone("b", null, 3)]);
    await waitFor(() => expect(actionLines()).toEqual([`${words} @ghost`, `${words} an agent`]));
    const [a, b] = [...document.querySelectorAll("[data-action-row]")] as HTMLElement[];
    goneName(a as HTMLElement, "@ghost");
    goneName(b as HTMLElement, "an agent");
    for (const r of [a, b]) expect(within(r as HTMLElement).queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain(ghost);
  },
);

test("another human's Chief of Staff reads as its owner label, never its handle", async () => {
  const hidden = refFor("hidden");
  await renderActions(
    [action("a", { verb: "agent_updated", subject: hidden, subjectExists: false })],
    [
      principal(QA_REF, "qa"),
      {
        ref: hidden,
        kind: "agent",
        private: { ownerLabel: "Bea's Chief of Staff" },
      } as unknown as import("@brownie/shared").VisiblePrincipalItem,
    ],
  );
  await waitFor(() => expect(actionLines()).toEqual(["Updated Bea's Chief of Staff"]));
  expect(document.body.textContent).not.toContain(hidden);
});

test("another human's Chief of Staff unknown to the cache, with no snapshot, reads 'an agent', never its ref", async () => {
  const hidden = refFor("hidden");
  // The server never snapshots a hidden Chief of Staff's handle: as a subject or as a target.
  await renderActions([
    action("a", { verb: "agent_updated", subject: hidden, subjectExists: false, handle: null }),
    sensitive("b", "browser_off", "Turned off Browser", {
      subject: hidden,
      subjectExists: false,
      target: { kind: "agent", ref: hidden, handle: null },
      createdAt: AT(3),
    }),
  ]);
  await waitFor(() =>
    expect(actionLines()).toEqual(["Updated an agent", "Turned off Browser for an agent"]),
  );
  expect(document.body.textContent).not.toContain(hidden);
});

test("a failed action shows 'Couldn't create agent @x' and the reason, with no link", async () => {
  await renderActions([
    action("a", {
      subject: "reviewer",
      subjectExists: false,
      failed: true,
      reason: "An agent named @reviewer already exists.",
    }),
  ]);
  expect(actionLines()).toEqual([
    "Couldn't create agent @reviewer · An agent named @reviewer already exists.",
  ]);
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(within(row).queryByRole("link")).toBeNull();
});

test("a failure's reason shows its bidi and control characters as tokens, isolated from the line", async () => {
  await renderActions([
    action("a", {
      verb: "agent_restarted",
      failed: true,
      reason: "Refused \u202Eexe.txt\u0007",
    }),
  ]);
  expect(actionLines()).toEqual(["Couldn't restart @qa · Refused ⟨U+202E⟩exe.txt⟨U+0007⟩"]);
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(row.querySelector("bdi")?.textContent).toBe("Refused ⟨U+202E⟩exe.txt⟨U+0007⟩");
});

// A subject or an effect can quote a name an agent set (a secret's display name, a folder's name).
test.each([
  [
    "a linked subject",
    action("a", { verb: "secret_renamed", subjectKind: "secret", subject: "Evil\u202E token" }),
    "Renamed secret Evil⟨U+202E⟩ token",
  ],
  [
    "a gone subject",
    action("a", {
      verb: "source_removed",
      subjectKind: "source",
      subject: "evil\u202Efdp.sh\u0007",
      subjectExists: false,
    }),
    "Removed skills from evil⟨U+202E⟩fdp.sh⟨U+0007⟩",
  ],
  [
    "a sensitive row's secret name",
    sensitive("a", "secret_granted", "Granted Evil\u202E token to @qa", {
      detail: "secrets",
      object: "Evil\u202E token",
    }),
    "Granted Evil⟨U+202E⟩ token to @qa · Review",
  ],
] as const)(
  "%s shows its bidi and control characters as tokens, isolated from the line",
  async (_, row, line) => {
    await renderActions([row]);
    await waitFor(() => expect(actionLines()).toEqual([line]));
    const r = document.querySelector("[data-action-row]") as HTMLElement;
    for (const c of ["\u202E", "\u0007"]) expect(r.textContent).not.toContain(c);
    expect(r.querySelector("bdi")?.textContent).toMatch(/⟨U\+202E⟩/);
  },
);

test.each([
  ["browser_on", "Turned on Browser for @qa", null, "browser", "browser"],
  ["unsandboxed", "Unsandboxed @qa", null, "runner", "run-settings"],
  ["secret_granted", "Granted GitHub token to @qa", "GitHub token", "secrets", "env"],
  [
    "credential_assigned",
    "Gave @qa the work-claude credential",
    "work-claude",
    "credential",
    "run-settings",
  ],
  ["permissions_loosened", "Loosened permissions for @qa", null, "permissions", "permissions"],
  ["docker_on", "Turned on Docker inside for @qa", null, "docker", "docker"],
] as const)(
  "a loosening or granting row (%s) reads from its parts, the agent as its chip, and ends with Review",
  async (verb, effect, object, detail, section) => {
    await renderActions([sensitive("a", verb, effect, { object, detail })]);
    await waitFor(() => expect(actionLines()).toEqual([`${effect} · Review`]));
    const row = document.querySelector("[data-action-row]") as HTMLElement;
    // The agent is its Mention chip, a link to its Chat, not text inside a stored sentence.
    expect(row.querySelector(`[data-bwn-mention="${QA_REF}"]`)).toHaveAttribute(
      "href",
      `/agents/${QA_REF}/chat`,
    );
    // Visible "Review"; its accessible name says what it reviews.
    const review = screen.getByRole("link", { name: `Review ${effect}` });
    expect(review).toHaveTextContent(/^Review$/);
    expect(review).toHaveAttribute("href", `/agents/${QA_REF}/config?section=${section}`);
  },
);

test("a docker_off row reads 'Turned off Docker inside for @qa' with no Review", async () => {
  await renderActions([
    sensitive("a", "docker_off", "Turned off Docker inside for @qa", { detail: "docker" }),
  ]);
  await waitFor(() => expect(actionLines()).toEqual(["Turned off Docker inside for @qa"]));
  expect(screen.queryByRole("link", { name: /^Review/ })).toBeNull();
});

test("Review's dot is bound to the end of the sentence, so a wrap starts the next line with Review, never the dot", async () => {
  await renderActions([sensitive("a", "unsandboxed", "Unsandboxed @qa", { detail: "runner" })]);
  await waitFor(() => expect(actionLines()).toEqual(["Unsandboxed @qa · Review"]));
  const copy = document.querySelector("[data-action-row]")?.cloneNode(true) as Element;
  for (const sr of copy.querySelectorAll(".sr-only")) sr.remove();
  // A no-break space before the dot, an ordinary (breakable) space after it.
  expect(copy.textContent).toMatch(/@qa\u00a0· Review$/);
});

test.each([
  [
    "add to project",
    action("a", {
      verb: "project_agents_added",
      subjectKind: "project",
      subject: "Brownie",
      failed: true,
      reason: "Couldn't add @dev. Try again.",
    }),
    "Couldn't add agents to project Brownie · Couldn't add @dev. Try again.",
  ],
  [
    "assign",
    action("a", {
      verb: "task_assigned",
      subjectKind: "task",
      subject: "T-12",
      detail: QA_REF,
      failed: true,
      reason: "No such task.",
    }),
    "Couldn't assign T-12 to @qa · No such task.",
  ],
  [
    "schedule",
    action("a", {
      verb: "schedule_created",
      subjectKind: "schedule",
      subject: "",
      detail: QA_REF,
      failed: true,
      reason: "Bad time.",
    }),
    "Couldn't schedule a message to @qa · Bad time.",
  ],
] as const)("a failed %s names the target it was for", async (_, row, line) => {
  await renderActions([row]);
  await waitFor(() => expect(actionLines()).toEqual([line]));
});

// Narrowing isn't sensitive to review: whatever Review section the stored row names, the real row path shows none.
test.each([
  ["browser_off", "Turned off Browser for @qa", null, "browser"],
  ["secret_revoked", "Revoked GitHub token from @qa", "GitHub token", "secrets"],
] as const)(
  "a narrowing row (%s) has no Review, even with a Review section stored",
  async (verb, effect, object, detail) => {
    await renderActions([sensitive("a", verb, effect, { object, detail })]);
    await waitFor(() => expect(actionLines()).toEqual([effect]));
    expect(screen.queryByRole("link", { name: /^Review/ })).toBeNull();
  },
);

/** A kit's grant as the server stores it: one carrier is its target, several make the kit the target with a count. */
const kitGrant = (id: string, to: { carrier: string } | { count: number }, over = {}) =>
  action(id, {
    verb: "kit_updated",
    subjectKind: "kit",
    subject: "github",
    effect:
      "carrier" in to
        ? `Granted GitHub token to @${to.carrier}`
        : `Granted GitHub token to kit github (${to.count} agents)`,
    detail: "secrets",
    change: "secret_granted",
    object: "GitHub token",
    ...("carrier" in to
      ? {
          carrierRef: refFor(to.carrier),
          target: { kind: "agent", ref: refFor(to.carrier), handle: to.carrier },
        }
      : { target: { kind: "kit", name: "github" }, count: to.count }),
    ...over,
  } as Partial<ActionEntry>);

test("a kit's grant names its one carrier's chip, or the kit and its count, and Review opens the carrier or the kit", async () => {
  await renderActions([kitGrant("a", { carrier: "ops" }), kitGrant("b", { count: 12 })]);
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Granted GitHub token to @ops · Review",
      "Granted GitHub token to kit github (12 agents) · Review",
    ]),
  );
  const [one, several] = [...document.querySelectorAll<HTMLElement>("[data-action-row]")];
  expect(one?.querySelector(`[data-bwn-mention="${refFor("ops")}"]`)).not.toBeNull();
  // The kit is a link to its page, not "to 12 agents".
  expect(within(several as HTMLElement).getByRole("link", { name: "github" })).toHaveAttribute(
    "href",
    "/kits/github",
  );
  expect(
    screen
      .getAllByRole("link", { name: /^Review/ })
      .map((l) => [l.getAttribute("aria-label"), l.getAttribute("href")]),
  ).toEqual([
    ["Review Granted GitHub token to @ops", `/agents/${refFor("ops")}/config?section=env`],
    ["Review Granted GitHub token to kit github (12 agents)", "/kits/github"],
  ]);
});

test.each([
  ["an agent", sensitive("a", "unsandboxed", "Unsandboxed @qa", { detail: "runner" })],
  ["a kit", kitGrant("a", { count: 3 })],
] as const)(
  "a sensitive row whose subject (%s) is gone ends in its text, with no Review",
  async (_, row) => {
    await renderActions([{ ...row, subjectExists: false }]);
    await waitFor(() => expect(actionLines()).toEqual([row.effect]));
    expect(screen.queryByRole("link", { name: /^Review/ })).toBeNull();
  },
);

test("a kit row whose one carrier is gone names its snapshotted handle, else 'an agent', and has no Review", async () => {
  const ghost = refFor("ghost");
  await renderActions([
    kitGrant("a", { carrier: "ghost" }),
    kitGrant(
      "b",
      { carrier: "ghost" },
      { target: { kind: "agent", ref: ghost, handle: null }, createdAt: AT(3) },
    ),
  ]);
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Granted GitHub token to @ghost",
      "Granted GitHub token to an agent",
    ]),
  );
  const [a, b] = [...document.querySelectorAll("[data-action-row]")] as HTMLElement[];
  goneName(a as HTMLElement, "@ghost");
  goneName(b as HTMLElement, "an agent");
  expect(screen.queryByRole("link", { name: /^Review/ })).toBeNull();
  expect(document.body.textContent).not.toContain(ghost);
});

test("a failed create names the handle it tried without looking it up as a ref", async () => {
  // "newagent" has a ref's shape (eight letters): looking it up would ask the server about it.
  await renderActions([
    action("a", { subject: "newagent", subjectExists: false, failed: true, reason: "Taken." }),
  ]);
  expect(actionLines()).toEqual(["Couldn't create agent @newagent · Taken."]);
  // A lookup is batched to the next frame.
  await new Promise((r) => setTimeout(r, 100));
  const asked = vi.mocked(fetch).mock.calls.map(([u]) => String(u));
  expect(asked.filter((u) => u.includes("newagent"))).toEqual([]);
});

test("Browser turned off has nothing to review", async () => {
  await renderActions([sensitive("a", "browser_off", "Turned off Browser for @qa")]);
  await waitFor(() => expect(actionLines()).toEqual(["Turned off Browser for @qa"]));
  expect(screen.queryByRole("link", { name: /^Review/ })).toBeNull();
});

test("a live message arriving after two rows renders above them, and the rows keep their place", async () => {
  // While the turn runs the rows wait at the bottom, above the working line; the message then lands above them.
  const since = new Date().toISOString();
  const waiting = [
    action("a", { placedAt: null, rank: 2, createdAt: AT(2) }),
    action("b", { placedAt: null, rank: 2, createdAt: AT(3), verb: "agent_restarted" }),
  ];
  let thread: import("@brownie/shared").ChatEntry[] = [mine(1, { body: "Set it up" }), ...waiting];
  stubChatApi({
    principals: [principal(QA_REF, "qa")],
    chat: () => page(thread, { working: { key: "m1", since } }),
  });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() => expect(actionLines()).toEqual(["Created agent @qa", "Restarted @qa"]));
  const [rowA, rowB] = [...document.querySelectorAll("[data-action-row]")];
  const working = document.querySelector('[data-status-line="working"]') as HTMLElement;
  expect(rowB?.compareDocumentPosition(working)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  // Loaded, not live: no fade.
  expect(rowA).not.toHaveAttribute("data-live");

  thread = [
    mine(1, { body: "Set it up" }),
    chatMsg(4, { body: "Done" }),
    ...waiting.map((e) => ({ ...e, placedAt: AT(4), rank: 1 as const })),
  ];
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await screen.findByText("Done");
  const reply = row("m4") as HTMLElement;
  const after = [...document.querySelectorAll("[data-action-row]")];
  // The same two rows, in their order, now under the message that arrived live; only the message fades in.
  expect(after).toEqual([rowA, rowB]);
  expect(reply.compareDocumentPosition(rowA as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(reply.closest("[data-row-wrap]")).toHaveAttribute("data-live");
  expect(rowA).not.toHaveAttribute("data-live");
  expect(rowB).not.toHaveAttribute("data-live");
});

test("an action row that arrives live fades in; one loaded with the chat does not", async () => {
  let thread: import("@brownie/shared").ChatEntry[] = [chatMsg(2, { body: "Done" }), action("a")];
  stubChatApi({ principals: [principal(QA_REF, "qa")], chat: () => page(thread) });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() => expect(actionLines()).toHaveLength(1));
  thread = [...thread, action("b", { createdAt: AT(3), verb: "agent_restarted" })];
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await waitFor(() => expect(actionLines()).toHaveLength(2));
  const [loaded, arrived] = [...document.querySelectorAll("[data-action-row]")];
  expect(loaded).not.toHaveAttribute("data-live");
  expect(arrived).toHaveAttribute("data-live");
});

// Spec §8 (design §5.2, §5.3): the Chief of Staff's starter rows and its header lock. Dev stands in for Alice's own.
describe("the Chief of Staff's first run", () => {
  const aliceWithDev: Session = {
    user: { ...alice.user, chiefOfStaff: { ref: DEV_REF, displayName: "Dev agent" } },
  };
  const welcome = chatMsg(1, { body: "Hi, I'm your Chief of Staff." });
  const HAND = "Here's something I'd like you to take off my plate: ";
  const DAILY =
    "Every weekday at 9:00, send me a short summary of what my agents did and what needs me.";
  let thread: ChatEntry[];
  let starters: "first" | "invited" | undefined;
  let sent: unknown[];
  beforeEach(() => {
    localStorage.clear();
    thread = [welcome];
    starters = "first";
    sent = [];
    stubChatApi({
      chat: () => page(thread, starters ? { starters } : {}),
      agent: { chiefOfStaff: true },
      other(url, init) {
        if (url === "/api/messages" && init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          return json(
            { results: [{ to: `<@${DEV_REF}|dev>`, status: "queued", id: "row-1" }] },
            202,
          );
        }
        return undefined;
      },
    });
  });
  const box = () => screen.findByRole("combobox", { name: "Message to Dev agent" });
  const rows = () => screen.queryAllByRole("button", { description: /./ });

  test.each([
    [
      "first",
      [
        ["Build my team", "Tell it about your work; it proposes the agents and profiles."],
        ["Hand me one thing", "Give it a first real task and watch it run."],
        ["Schedule a daily summary", "Every morning, a short note on what your agents did."],
      ],
    ],
    [
      "invited",
      [
        ["Who's here", "See what everyone is working on."],
        ["Hand me one thing", "Give it a first real task and watch it run."],
        ["Schedule a daily summary", "Every morning, a short note on what your agents did."],
      ],
    ],
  ] as const)(
    "starters '%s' show their three rows under the welcome, each described by its second line",
    async (variant, shown) => {
      starters = variant;
      renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
      await screen.findByText("Hi, I'm your Chief of Staff.");
      const buttons = await waitFor(() =>
        shown.map(([title]) => screen.getByRole("button", { name: title })),
      );
      for (const [i, [, line]] of shown.entries())
        expect(buttons[i]).toHaveAccessibleDescription(line);
      // Reading order: the welcome, the rows, then the composer.
      const welcomeRow = row("m1") as HTMLElement;
      const input = await box();
      for (const b of buttons) {
        expect(
          welcomeRow.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(b.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
    },
  );

  test("a page without starters shows no rows", async () => {
    starters = undefined;
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    await screen.findByText("Hi, I'm your Chief of Staff.");
    await box();
    expect(screen.queryByRole("button", { name: "Hand me one thing" })).toBeNull();
  });

  test("clicking 'Hand me one thing' fills 'Here's something I'd like you to take off my plate: ' and focuses the composer without sending", async () => {
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    const input = (await box()) as HTMLTextAreaElement;
    fireEvent.click(await screen.findByRole("button", { name: "Hand me one thing" }));
    expect(input).toHaveValue(HAND);
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(HAND.length);
    expect(input.selectionEnd).toBe(HAND.length);
    // Nothing was sent, and the rows stay until a send.
    await act(async () => {});
    expect(sent).toEqual([]);
    expect(screen.getByRole("button", { name: "Hand me one thing" })).toBeInTheDocument();
  });

  test.each([
    [
      "first",
      "Build my team",
      "Help me build my team. Ask me about my work first, then propose the agents and profiles we need.",
    ],
    ["invited", "Who's here", "Who's here, and what is each of them working on right now?"],
    ["first", "Schedule a daily summary", DAILY],
  ] as const)("starters '%s': '%s' fills its prompt", async (variant, title, prompt) => {
    starters = variant;
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    const input = await box();
    fireEvent.click(await screen.findByRole("button", { name: title }));
    expect(input).toHaveValue(prompt);
  });

  test("with a draft, the prompt goes on a new line", async () => {
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    const input = (await box()) as HTMLTextAreaElement;
    await userEvent.type(input, "First, hello");
    fireEvent.click(await screen.findByRole("button", { name: "Schedule a daily summary" }));
    const both = `First, hello\n${DAILY}`;
    expect(input).toHaveValue(both);
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(both.length);
    expect(sent).toEqual([]);
  });

  test("rows are gone after the first send", async () => {
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    const input = await box();
    await screen.findByRole("button", { name: "Hand me one thing" });
    await userEvent.type(input, "Hello there{Enter}");
    // At once, with the optimistic message, before the server answers.
    expect(await screen.findByText("Hello there")).toBeInTheDocument();
    expect(rows()).toEqual([]);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(rows()).toEqual([]);
  });

  test("the header lock is labelled 'Only you can message this agent'", async () => {
    renderApp(`/agents/${DEV_REF}/chat`, aliceWithDev);
    const lock = await screen.findByRole("img", { name: "Only you can message this agent" });
    // A tap shows the tooltip (touch has no hover).
    fireEvent.click(lock);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Only you can message this agent");
  });

  test("another agent's header has no lock", async () => {
    renderApp(`/agents/${DEV_REF}/chat`, alice);
    await screen.findByText("Hi, I'm your Chief of Staff.");
    await box();
    expect(screen.queryByRole("img", { name: "Only you can message this agent" })).toBeNull();
  });
});

// Chief of Staff design §10.1, §10.2, spec §9.3: a form request is one entry in the chat: the card under the chat's own
// speaker line while open, its resolved entry after; the Inbox and the chat read the same server state.
describe("a form request in the chat", () => {
  type FormEntry = Extract<ChatEntry, { kind: "form_request" }>;
  // 09:00 local on `daysAgo` days back.
  const nineAm = (daysAgo = 0) => {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    d.setHours(9, 0, 2, 0);
    return d.toISOString();
  };
  const form = (o: Partial<FormEntry> = {}): FormEntry => ({
    kind: "form_request",
    requestKind: "form",
    id: "fr1",
    title: "Release setup",
    reason: "To prepare the v2 release",
    fields: [{ name: "branch", label: "Release branch", type: "text", required: true }],
    state: "open",
    answers: null,
    declineNote: null,
    createdAt: nineAm(),
    resolvedAt: null,
    capability: null,
    outcome: null,
    blocker: null,
    resolvedBy: null,
    deleting: null,
    ...o,
  });
  const formApi = (current: () => FormEntry) =>
    stubChatApi({
      chat: () => page([mine(1), form(current())]),
      other: (url) =>
        url === "/api/form-requests/fr1/secrets"
          ? json({ secrets: [], fields: {} })
          : url === "/api/form-requests/fr1"
            ? json({ request: { ...current(), kind: undefined, agentRef: DEV_REF } })
            : undefined,
    });

  test.each([
    ["some details", form().fields, "asked for some details"],
    [
      "a secret",
      [
        { name: "GH_TOKEN", label: "GitHub token", type: "secret", required: true },
      ] as FormEntry["fields"],
      "asked for a secret",
    ],
    [
      "two secrets",
      [
        { name: "GH_TOKEN", label: "GitHub token", type: "secret", required: true },
        { name: "NPM_TOKEN", label: "npm token", type: "secret", required: true },
      ] as FormEntry["fields"],
      "asked for 2 secrets",
    ],
    [
      "a secret and a text field",
      [
        { name: "GH_TOKEN", label: "GitHub token", type: "secret", required: true },
        { name: "region", label: "Region", type: "text", required: true },
      ] as FormEntry["fields"],
      "asked for some details",
    ],
  ])(
    "an open request for %s is the card under its speaker line, and takes no focus",
    async (_n, fields, line) => {
      vi.stubGlobal("CSS", { supports: () => true, escape: (s: string) => s });
      formApi(() => form({ fields }));
      renderApp(`/agents/${refFor("dev")}/chat`, alice);
      const card = (await screen.findByText("Release setup")).closest(
        "[data-form-request]",
      ) as HTMLElement;
      const entry = card.closest("[data-form-entry]") as HTMLElement;
      const speaker = within(entry).getByText(line).closest("[data-speaker-line]") as HTMLElement;
      expect(within(speaker).getByText("Dev agent")).toBeInTheDocument();
      expect(within(speaker).getByText("09:00")).toBeInTheDocument();
      expect(card.contains(document.activeElement)).toBe(false);
    },
  );

  test("an access request is the Browser card under 'asked for the Browser'", async () => {
    const entry = form({
      requestKind: "access",
      capability: "browser",
      title: null,
      fields: [],
      reason: "To check the staging deploy",
    });
    stubChatApi({
      chat: () => page([mine(1), entry]),
      other: (url) =>
        url === "/api/form-requests/fr1"
          ? json({ request: { ...entry, kind: "access", agentRef: DEV_REF } })
          : undefined,
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    const heading = await screen.findByRole("heading", { name: "Browser" });
    const row = heading.closest("[data-form-entry]") as HTMLElement;
    expect(within(row).getByText("asked for the Browser")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  test("the speaker line shows the date when the request was made on another day", async () => {
    const created = nineAm(3);
    const day = new Date(created);
    formApi(() => form({ createdAt: created }));
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    const card = (await screen.findByText("Release setup")).closest("[data-form-request]");
    const speaker = card?.closest("[data-form-entry]")?.querySelector("[data-speaker-line]");
    const months = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    expect(speaker).toHaveTextContent(`${day.getDate()} ${months[day.getMonth()]}, 09:00`);
  });

  test("answering in the Inbox turns the chat card into its answered entry", async () => {
    let current = form();
    formApi(() => current);
    const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
    expect(await screen.findByRole("textbox", { name: "Release branch" })).toBeInTheDocument();
    // Answered in the Inbox pane: the server publishes chat_changed for this thread.
    current = form({
      state: "answered",
      answers: { branch: { value: "main" } },
      resolvedAt: "2026-11-23T09:05:00.000Z",
    });
    act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
    expect(
      await screen.findByRole("group", { name: /Answered Release setup/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Release branch" })).toBeNull();
    expect(screen.getByText("main")).toBeInTheDocument();
    // One entry for the request: the answered block is its history, never a second message.
    expect(document.querySelectorAll("[data-form-request]")).toHaveLength(1);
  });
});

// #352: day dividers. Times are local and relative to the real today, as the Chat reads them.
describe("day dividers", () => {
  const dayAt = (daysAgo: number, h: number, m = 0) => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate() - daysAgo, h, m).toISOString();
  };
  const separators = () => [...document.querySelectorAll<HTMLElement>("[data-day-divider]")];

  test("a separator labels the top and each new day, before the row it dates; never a row", async () => {
    const lastYear = new Date(new Date().getFullYear() - 1, 11, 2, 9).toISOString();
    stubChatApi({
      chat: () =>
        page([
          mine(1, { createdAt: lastYear }),
          mine(2, { createdAt: dayAt(1, 9) }),
          mine(3, { createdAt: dayAt(1, 18) }),
          mine(4, { createdAt: dayAt(0, 0, 1) }),
        ]),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m4")).not.toBeNull());
    const seps = separators();
    expect(seps.map((s) => s.getAttribute("aria-label"))).toEqual([
      `2 Dec ${new Date().getFullYear() - 1}`,
      "Yesterday",
      "Today",
    ]);
    for (const s of seps) {
      expect(s).toHaveAttribute("role", "separator");
      expect(s).toHaveTextContent(s.getAttribute("aria-label") as string);
      expect(s).not.toHaveAttribute("data-row");
      expect(s).not.toHaveAttribute("tabindex");
    }
    expect(seps[1]?.nextElementSibling?.contains(row("m2"))).toBe(true);
    expect(seps[2]?.nextElementSibling?.contains(row("m4"))).toBe(true);
    expect(screen.getAllByRole("separator", { name: "Yesterday" })).toHaveLength(1);
  });

  test("an all-today thread has one Today at the top", async () => {
    stubChatApi({
      chat: () =>
        page([mine(1, { createdAt: dayAt(0, 0, 1) }), chatMsg(2, { createdAt: dayAt(0, 0, 2) })]),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m2")).not.toBeNull());
    expect(separators().map((s) => s.textContent)).toEqual(["Today"]);
  });

  test("a day divider breaks a speaker run, even within five minutes", async () => {
    stubChatApi({
      chat: () =>
        page([mine(1, { createdAt: dayAt(1, 23, 58) }), mine(2, { createdAt: dayAt(0, 0, 1) })]),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m2")).not.toBeNull());
    expect(speakerLines()).toBe(2);
  });

  test("the first live message of a new day brings its divider with the row's fade; loaded dividers never fade", async () => {
    let thread: ChatEntry[] = [chatMsg(1, { createdAt: dayAt(1, 9) })];
    stubChatApi({ chat: () => page(thread) });
    const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m1")).not.toBeNull());
    expect(separators()[0]).not.toHaveAttribute("data-live");
    thread = [...thread, chatMsg(2, { createdAt: dayAt(0, 9) })];
    act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
    await waitFor(() => expect(row("m2")).not.toBeNull());
    const [top, fresh] = separators();
    expect(fresh).toHaveTextContent("Today");
    expect(fresh).toHaveAttribute("data-live");
    expect(top).not.toHaveAttribute("data-live");
  });

  test("Load earlier on the same day moves the top label up, never repeats it", async () => {
    stubChatApi({
      chat: (url) =>
        url.includes("before=c")
          ? page([chatMsg(1, { createdAt: dayAt(1, 8) })])
          : page([chatMsg(3, { createdAt: dayAt(1, 9) })], { nextCursor: "c" }),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m3")).not.toBeNull());
    expect(separators()[0]?.nextElementSibling?.contains(row("m3"))).toBe(true);
    fireEvent.click(await screen.findByRole("button", { name: "Load earlier" }));
    await waitFor(() => expect(row("m1")).not.toBeNull());
    const seps = separators();
    expect(seps).toHaveLength(1);
    expect(seps[0]).toHaveTextContent("Yesterday");
    expect(seps[0]?.nextElementSibling?.contains(row("m1"))).toBe(true);
  });

  test("at the next day, Today relabels to Yesterday in place: the same node, no fade, nothing inserted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      stubChatApi({ chat: () => page([chatMsg(1, { createdAt: dayAt(0, 0, 1) })]) });
      renderApp(`/agents/${refFor("dev")}/chat`, alice);
      await waitFor(() => expect(row("m1")).not.toBeNull());
      const [label] = separators();
      expect(label).toHaveTextContent("Today");
      const n = new Date();
      vi.setSystemTime(new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 8));
      // The tab returns (or the midnight timer fires): the day is re-read.
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      await waitFor(() => expect(label).toHaveTextContent("Yesterday"));
      expect(separators()).toEqual([label]);
      expect(label).not.toHaveAttribute("data-live");
    } finally {
      Reflect.deleteProperty(document, "hidden");
      vi.useRealTimers();
    }
  });

  test("the arrow keys move between rows and skip the dividers", async () => {
    stubChatApi({
      chat: () =>
        page([mine(1, { createdAt: dayAt(1, 9) }), chatMsg(2, { createdAt: dayAt(0, 9) })]),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    await waitFor(() => expect(row("m2")).not.toBeNull());
    (row("m1") as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(row("m2")).toHaveFocus();
  });
});

// B5: a session's start, end and restore in its parent's Chat; the wording follows who acted.
const SESSION_REF = refFor("of-cpo-pricing");
const sessionRow = (
  verb: "session_started" | "session_ended" | "session_restored",
  actor: ActionEntry["actor"],
) => action("b", { verb, subject: SESSION_REF, ...(actor ? { actor } : {}) });
const renderSessionRow = (e: ActionEntry) =>
  renderActions([e], [principal(SESSION_REF, "of-cpo-pricing")]);

test.each([
  ["an agent's start", "session_started", "Started session"],
  ["an agent's end", "session_ended", "Ended session"],
  ["an agent's restore", "session_restored", "Restored session"],
] as const)("%s reads '%s' with the session's chip", async (_, verb, lead) => {
  await renderSessionRow(sessionRow(verb, { kind: "agent" }));
  await waitFor(() => expect(actionLines()).toEqual([`${lead} @of-cpo-pricing`]));
  const row = document.querySelector("[data-action-row]") as HTMLElement;
  expect(within(row).getByRole("link", { name: /of-cpo-pricing/ })).toHaveAttribute(
    "href",
    `/agents/${SESSION_REF}/chat`,
  );
});

test.each([
  ["session_started", "Dana started session"],
  ["session_ended", "Dana ended session"],
  ["session_restored", "Dana restored session"],
] as const)("a human's %s reads '%s', with the human's own name", async (verb, lead) => {
  await renderSessionRow(sessionRow(verb, { kind: "human", name: "Dana" }));
  await waitFor(() => expect(actionLines()).toEqual([`${lead} @of-cpo-pricing`]));
});

test.each([
  ["session_started", "A person started session"],
  ["session_ended", "A person ended session"],
  ["session_restored", "A person restored session"],
] as const)("a human's %s with no name reads '%s'", async (verb, lead) => {
  await renderSessionRow(sessionRow(verb, { kind: "human" }));
  await waitFor(() => expect(actionLines()).toEqual([`${lead} @of-cpo-pricing`]));
});

test("a row's mention chip never wraps inside itself (its background would split across lines)", async () => {
  await renderSessionRow(sessionRow("session_started", { kind: "agent" }));
  await waitFor(() => expect(actionLines()).toHaveLength(1));
  const chip = document.querySelector("[data-action-row] [data-bwn-mention]") as HTMLElement;
  expect(chip).not.toBeNull();
  // jsdom computes no Tailwind: the row sets it on every chip inside it.
  expect(chip.closest("[data-action-row]")).toHaveClass("[&_[data-bwn-mention]]:whitespace-nowrap");
});

test("the idle end reads Session pricing ended after 24 hours idle, naming the session first", async () => {
  await renderSessionRow(sessionRow("session_ended", { kind: "system" }));
  await waitFor(() =>
    expect(actionLines()).toEqual(["Session @of-cpo-pricing ended after 24 hours idle"]),
  );
});

test("the rows use Plus, Archive and ArchiveRestore, never the session glyph", async () => {
  await renderActions(
    [
      action("b1", { verb: "session_started", subject: SESSION_REF, createdAt: AT(1) }),
      action("b2", { verb: "session_ended", subject: SESSION_REF, createdAt: AT(2) }),
      action("b3", { verb: "session_restored", subject: SESSION_REF, createdAt: AT(3) }),
    ],
    [principal(SESSION_REF, "of-cpo-pricing")],
  );
  await waitFor(() => expect(actionLines()).toHaveLength(3));
  const icons = [...document.querySelectorAll("[data-action-row] > span:first-child svg")].map(
    (s) => s.getAttribute("class"),
  );
  expect(icons[0]).toContain("lucide-plus");
  expect(icons[1]).toContain("lucide-archive");
  expect(icons[1]).not.toContain("restore");
  expect(icons[2]).toContain("lucide-archive-restore");
  expect(document.querySelector("[data-action-row] svg.lucide-git-branch")).toBeNull();
});

test("a deleted session is its stored name, marked, with no link", async () => {
  await renderActions(
    [sessionRow("session_ended", { kind: "agent" })],
    [{ ...principal(SESSION_REF, "Factory CPO · pricing"), deleted: true }],
  );
  await waitFor(() =>
    expect(actionLines()).toEqual(["Ended session Factory CPO · pricing (deleted)"]),
  );
  expect(document.querySelector("[data-action-row] a")).toBeNull();
});

test("a row that moves from waiting on a session to redirected to its main re-renders without Waiting", async () => {
  let moved = false;
  stubChatApi({
    principals: [principal(SESSION_REF, "of-cpo-pricing")],
    chat: () =>
      page([
        mine(
          1,
          moved
            ? { state: "delivered", redirectedFrom: { ref: SESSION_REF } }
            : { state: "pending" },
        ),
      ]),
  });
  const { queryClient } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Waiting for Dev agent's current step");
  expect(document.querySelector("[data-redirect-mark]")).toBeNull();
  moved = true;
  act(() => onChatChanged(queryClient, { type: "chat_changed", agent: refFor("dev") }));
  await waitFor(() =>
    expect(screen.queryByText("Waiting for Dev agent's current step")).toBeNull(),
  );
  expect(lineOf(document.querySelector("[data-redirect-mark]") as HTMLElement)).toBe(
    "For @of-cpo-pricing (ended)",
  );
});

test("a redirected message shows For @of-cpo-pricing (ended) above its body; an ordinary one none", async () => {
  stubChatApi({
    principals: [principal(SESSION_REF, "of-cpo-pricing")],
    chat: () =>
      page([
        chatMsg(2, { body: "Done", redirectedFrom: { ref: SESSION_REF } }),
        chatMsg(3, { body: "Plain" }),
      ]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByText("Done");
  const mark = await waitFor(() => {
    const m = document.querySelector("[data-redirect-mark]") as HTMLElement;
    expect(m).not.toBeNull();
    return m;
  });
  expect(lineOf(mark)).toBe("For @of-cpo-pricing (ended)");
  expect(within(mark).getByRole("link", { name: /of-cpo-pricing/ })).toHaveAttribute(
    "href",
    `/agents/${SESSION_REF}/chat`,
  );
  expect(document.querySelectorAll("[data-redirect-mark]")).toHaveLength(1);
});

// Spec §6.2: Start over. Main's Chat opens with its Started over row, and an ex-main's messages to main are its own.
const startedOver = (over: Partial<ActionEntry> = {}) =>
  action("reset", {
    turnId: null,
    verb: "session_reset",
    subject: SESSION_REF,
    actor: { kind: "human", name: "Or Levi" },
    placedAt: "1970-01-01T00:00:00.000000Z",
    rank: 0,
    ...over,
  });

test("main's Chat shows the Started over row, the starter's name in plain text, in place of the empty state", async () => {
  stubChatApi({
    principals: [principal(SESSION_REF, "dev-2")],
    chat: () => page([startedOver()]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Started over by Or Levi. The earlier conversation is under Sessions. Open it",
    ]),
  );
  expect(document.querySelector("[data-action-row] [data-bwn-mention]")).toBeNull();
  expect(screen.getByRole("link", { name: "Open it" })).toHaveAttribute(
    "href",
    `/agents/${SESSION_REF}/chat`,
  );
  expect(screen.queryByText(/No messages with/)).toBeNull();
});

test("a live Start over replaces main's open Chat: the earlier messages go, the Started over row shows", async () => {
  let reset = false;
  stubChatApi({
    principals: [principal(SESSION_REF, "dev-2")],
    chat: () => page(reset ? [startedOver()] : [mine(1, { body: "Before the reset" })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  expect(await screen.findByText("Before the reset")).toBeInTheDocument();
  await waitFor(() => expect(ws.onMessage).toBeDefined());
  reset = true;
  act(() =>
    ws.onMessage?.({
      type: "session_event",
      agent: refFor("dev"),
      event: {
        seq: 9,
        agentRef: refFor("dev"),
        turnId: null,
        at: "2026-11-23T09:00:00.000Z",
        event: { type: "session_reset" },
      },
    } as unknown as ServerMessage),
  );
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Started over by Or Levi. The earlier conversation is under Sessions. Open it",
    ]),
  );
  expect(screen.queryByText("Before the reset")).toBeNull();
});

test("a Chief of Staff's Started over row says the earlier conversation is kept, with Open it, and an agent starter keeps its chip", async () => {
  stubChatApi({
    principals: [principal(SESSION_REF, "dev-2"), principal(QA_REF, "qa")],
    agent: { chiefOfStaff: true },
    chat: () => page([startedOver({ actor: { kind: "agent" }, detail: QA_REF })]),
  });
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(() =>
    expect(actionLines()).toEqual([
      "Started over by @qa. The earlier conversation is kept. Open it",
    ]),
  );
});

describe("an ex-main's Chat", () => {
  const exMain = {
    kind: "session" as const,
    archivedAt: "2026-11-23T09:00:00.000Z",
    session: {
      name: null,
      firstLine: "",
      parentRef: QA_REF,
      startedAt: "2026-11-23T08:00:00.000Z",
      parentArchived: false,
      wasMainUntil: "2026-11-23T09:00:00.000Z",
    },
  };
  const render = (recipients: { ref: string }[]) => {
    stubChatApi({
      principals: [principal(QA_REF, "qa"), principal(refFor("ops"), "ops")],
      agent: exMain,
      chat: () => page([mine(1, { recipients })]),
    });
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
  };

  test("treats main as the conversation's own address: no 'also to' for it", async () => {
    render([{ ref: QA_REF }]);
    await waitFor(() => expect(row("m1")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("group", { name: /^Also to/ })).toBeNull();
  });

  test("keeps 'also to' for a genuine extra recipient", async () => {
    render([{ ref: QA_REF }, { ref: refFor("ops") }]);
    expect(await screen.findByRole("group", { name: "Also to @ops" })).toBeInTheDocument();
  });
});
