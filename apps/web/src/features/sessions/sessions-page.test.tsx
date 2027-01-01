import type { AgentSummary, SessionRow } from "@brownie/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useNavigate,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { agentSummary } from "@/test/session-fixtures";
import { shortAgo } from "./copy";
import { resetRestoreStates } from "./restore-state";
import { SessionsPage, sessionsSearchSchema, WAKE_TIMEOUT_MS } from "./sessions-page";

beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetRestoreStates();
  document.body.style.pointerEvents = "";
  document.body.removeAttribute("data-scroll-locked");
  vi.unstubAllGlobals();
});

const NOW = Date.now();
const minutesAgo = (n: number) => new Date(NOW - n * 60_000).toISOString();
const cpo = agentSummary({
  handle: "of-cpo",
  displayName: "Factory CPO",
  sessions: "offered",
  sessionCount: 3,
});

const row = (handle: string, over: Partial<SessionRow> = {}): SessionRow => ({
  ref: refFor(handle),
  handle,
  name: handle.replace("of-cpo-", ""),
  id: handle.slice(handle.lastIndexOf("-") + 1),
  nameRepeats: false,
  status: "idle",
  startedFrom: "main",
  startedBy: null,
  wasMainUntil: null,
  errorKind: null,
  lastActivityAt: minutesAgo(5),
  firstLine: "",
  latestToMain: null,
  ...over,
});
const live = (handle: string, over: Partial<SessionRow> = {}) => row(handle, over);
const ended = (handle: string, over: Partial<SessionRow> = {}) =>
  row(handle, { endedAt: minutesAgo(60 * 24 * 3), endedHow: "handed_back", ...over });

/** A server holding two lists; `q` filters by name, and `counts` are the matches. */
function server(init: { live: SessionRow[]; ended: SessionRow[] }) {
  const lists = { live: [...init.live], ended: [...init.ended] };
  const urls: string[] = [];
  const agents = { list: [cpo] };
  const api = mockApi({
    "GET /api/agents?": () => json({ agents: agents.list, more: false, running: { count: 0 } }),
    [`GET /api/agents/${cpo.ref}/sessions?`]: (_b, url) => {
      urls.push(url);
      const u = new URL(url, "http://x").searchParams;
      const q = (u.get("q") ?? "").toLowerCase();
      const match = (r: SessionRow) => !q || (r.name ?? "").toLowerCase().includes(q);
      const mine = lists[u.get("show") === "ended" ? "ended" : "live"].filter(match);
      const limit = Number(u.get("limit"));
      const at = Number(u.get("cursor") ?? 0);
      const page = mine.slice(at, at + limit);
      return json({
        rows: page,
        counts: { live: lists.live.filter(match).length, ended: lists.ended.filter(match).length },
        nextCursor: at + limit < mine.length ? String(at + limit) : null,
      });
    },
  });
  return { api, lists, urls, agents };
}

function setup(path = "/agents/x/sessions") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["agents", "exclude"], [cpo]);
  const root = createRootRoute();
  const page = createRoute({
    getParentRoute: () => root,
    path: "/agents/$ref/sessions",
    validateSearch: sessionsSearchSchema,
    component: function Page() {
      const search = page.useSearch();
      const navigate = useNavigate();
      return (
        <SessionsPage
          agentRef={cpo.ref}
          search={search}
          onSearch={(next, { replace }) =>
            void navigate({
              to: "/agents/$ref/sessions",
              params: { ref: cpo.ref },
              search: next,
              replace,
            })
          }
        />
      );
    },
  });
  const chat = createRoute({
    getParentRoute: () => root,
    path: "/agents/$ref/chat",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([page, chat]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={qc}>
      <SidebarProvider>
        <RouterProvider router={router} />
      </SidebarProvider>
    </QueryClientProvider>,
  );
  return { qc, router };
}

const items = () => screen.getAllByRole("listitem");
const search = (router: ReturnType<typeof setup>["router"]) => router.state.location.search;

test("Main is pinned first in Live and absent from Ended", async () => {
  server({
    live: [live("of-cpo-pricing", { lastActivityAt: minutesAgo(2) }), live("of-cpo-old")],
    ended: [ended("of-cpo-done")],
  });
  setup();
  expect(await screen.findByText("pricing")).toBeInTheDocument();
  const rows = items();
  expect(within(rows[0] as HTMLElement).getByRole("link", { name: "Main" })).toHaveAttribute(
    "href",
    `/agents/${cpo.ref}/chat`,
  );
  expect(rows[0]).toHaveTextContent("Messages to @of-cpo go here.");
  expect(rows).toHaveLength(3);
  expect(screen.getByRole("radio", { name: /Live · 2/ })).toBeChecked();
  expect(screen.getByRole("radio", { name: /Ended · 1/ })).toBeInTheDocument();

  await userEvent.click(screen.getByRole("radio", { name: /Ended/ }));
  expect(await screen.findByText("done")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Main" })).toBeNull();
});

test("typing filters through the server and the counts show matches", async () => {
  const { urls } = server({
    live: [live("of-cpo-pricing"), live("of-cpo-onboarding")],
    ended: [ended("of-cpo-pricing-old"), ended("of-cpo-other")],
  });
  const { router } = setup();
  await screen.findByText("onboarding");
  await userEvent.type(screen.getByRole("searchbox", { name: "Search sessions" }), "pric");
  await waitFor(() => expect(screen.queryByText("onboarding")).toBeNull());
  expect(urls.some((u) => u.includes("q=pric"))).toBe(true);
  expect(screen.getByRole("radio", { name: /Live · 1/ })).toBeChecked();
  expect(screen.getByRole("radio", { name: /Ended · 1/ })).toBeInTheDocument();
  expect(search(router)).toEqual({ q: "pric" });
  // Esc clears it.
  await userEvent.keyboard("{Escape}");
  expect(await screen.findByText("onboarding")).toBeInTheDocument();
  expect(search(router)).toEqual({});
});

test("no live match but ended ones shows the hint and Show ended", async () => {
  server({
    live: [live("of-cpo-onboarding")],
    ended: [ended("of-cpo-pricing"), ended("of-cpo-pricing2")],
  });
  const { router } = setup("/agents/x/sessions?q=pricing");
  expect(
    await screen.findByText(/No live sessions match “pricing”\. 2 ended do\./),
  ).toBeInTheDocument();
  // Main stays pinned in Live, under the line's rows.
  expect(screen.getByRole("link", { name: "Main" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show ended" }));
  expect(await screen.findAllByText(/^Ended \d+ \w+ · handed back/)).toHaveLength(2);
  expect(search(router)).toEqual({ q: "pricing", show: "ended" });
});

test("Restore on an ended row moves it to Live", async () => {
  const s = server({
    live: [live("of-cpo-a")],
    ended: [ended("of-cpo-pricing", { firstLine: "Grill me" })],
  });
  const target = s.lists.ended[0] as SessionRow;
  s.api.on(`POST /api/agents/${target.ref}/unarchive`, () => {
    s.lists.ended = [];
    s.lists.live.push({ ...target, endedAt: undefined, endedHow: undefined });
    return json({ agent: { ...agentSummary({ handle: "of-cpo-pricing" }), ref: target.ref } });
  });
  setup("/agents/x/sessions?show=ended");
  expect(await screen.findByText(/^Ended \d+ \w+ · handed back · /)).toHaveTextContent(
    "“Grill me”",
  );
  await userEvent.click(screen.getByRole("button", { name: "Restore pricing" }));
  await waitFor(() => expect(screen.queryByText("pricing")).toBeNull());
  expect(await screen.findByText("No ended sessions.")).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: /Live · 2/ })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("radio", { name: /Live/ }));
  expect(await screen.findByText("pricing")).toBeInTheDocument();
});

const wasMain = () =>
  ended("of-cpo-k9d4p", {
    name: null,
    wasMainUntil: "2026-12-14T11:20:00.000Z",
    endedAt: "2026-12-14T11:20:00.000Z",
    endedHow: "was_main",
    errorKind: "resume",
    firstLine: "Welcome message",
  });

test("Restore on a Was main row reads Restoring… until it is running or ended again; ended again reads Couldn't resume this conversation.", async () => {
  // Only the clock: the date below is this year's ("14 Dec"), whatever year the suite runs in.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 20, 12, 0));
  const s = server({ live: [], ended: [wasMain()] });
  const target = s.lists.ended[0] as SessionRow;
  const { qc } = setup("/agents/x/sessions?show=ended");
  expect(
    await screen.findByText(/^Was main until 14 Dec, \d\d:\d\d · couldn't be resumed · /),
  ).toHaveTextContent("· “Welcome message”");
  /** A summary frame: the cache and the server's list move together, so a refetch agrees with it. */
  const frame = async (list: AgentSummary[]) => {
    s.agents.list = list;
    // The cache notifies its observers on a timer: wait it out, so two frames are not read as one.
    await act(async () => {
      qc.setQueryData(["agents", "exclude"], list);
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  const resumed = (status: AgentSummary["status"]) => ({
    ...agentSummary({ handle: "of-cpo-k9d4p", status }),
    ref: target.ref,
  });
  // The server has it back (starting) when the request answers.
  s.api.on(`POST /api/agents/${target.ref}/unarchive`, () => {
    s.agents.list = [cpo, resumed("errored")];
    return json({ agent: cpo });
  });

  // The request is accepted; the resume has not shown yet.
  await userEvent.click(screen.getByRole("button", { name: "Restore k9d4p" }));

  expect(await screen.findByRole("button", { name: "Restoring k9d4p…" })).toHaveTextContent(
    "Restoring…",
  );
  // A frame shows it back, still starting: still Restoring….
  await frame([cpo, resumed("errored")]);
  expect(screen.getByRole("button", { name: "Restoring k9d4p…" })).toBeInTheDocument();
  // Then it is archived again (its resume failed).
  await frame([cpo]);
  expect(await screen.findByText("Couldn't resume this conversation.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Restore k9d4p" })).toBeInTheDocument();

  // Again, and this time it runs: the row moves to Live.
  await userEvent.click(screen.getByRole("button", { name: "Restore k9d4p" }));
  await screen.findByRole("button", { name: "Restoring k9d4p…" });
  s.lists.ended = [];
  s.lists.live = [{ ...target, status: "working", endedAt: undefined, endedHow: undefined }];
  await frame([cpo, resumed("working")]);
  await waitFor(() => expect(screen.queryByRole("button", { name: /Restor/ })).toBeNull());
  expect(await screen.findByRole("radio", { name: /Live · 1/ })).toBeInTheDocument();
});

test("Show 50 more loads the next page", async () => {
  const many = Array.from({ length: 51 }, (_, i) =>
    live(`of-cpo-s${String(i).padStart(2, "0")}`, { lastActivityAt: minutesAgo(i + 1) }),
  );
  const { urls } = server({ live: many, ended: [] });
  setup();
  await screen.findByText("s00");
  expect(items()).toHaveLength(51); // Main and 50
  expect(screen.queryByText("s50")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show 50 more" }));
  expect(await screen.findByText("s50")).toBeInTheDocument();
  expect(urls.at(-1)).toContain("cursor=50");
  expect(items()).toHaveLength(52);
  expect(screen.queryByRole("button", { name: "Show 50 more" })).toBeNull();
});

test("the URL holds q and show", async () => {
  server({
    live: [live("of-cpo-pricing")],
    ended: [ended("of-cpo-pricing-old"), ended("of-cpo-other")],
  });
  const { router } = setup("/agents/x/sessions?q=old&show=ended");
  expect(await screen.findByText("pricing-old")).toBeInTheDocument();
  expect(screen.queryByText("other")).toBeNull();
  expect(screen.getByRole("searchbox", { name: "Search sessions" })).toHaveValue("old");
  expect(screen.getByRole("radio", { name: /Ended · 1/ })).toBeChecked();
  await userEvent.click(screen.getByRole("radio", { name: /Live/ }));
  await waitFor(() => expect(search(router)).toEqual({ q: "old" }));
});

test("the time column reads 9 Dec, day first", () => {
  expect(shortAgo("2026-12-09T10:00:00", new Date("2026-12-20T10:00:00").getTime())).toBe("9 Dec");
});

test("a former main that ended another way reads the normal Ended line, not Was main", async () => {
  server({
    live: [],
    ended: [
      ended("of-cpo-k9d4p", {
        name: null,
        wasMainUntil: "2026-12-14T11:20:00.000Z",
        endedHow: "handed_back",
        errorKind: "resume",
        firstLine: "Welcome",
      }),
    ],
  });
  setup("/agents/x/sessions?show=ended");
  expect(await screen.findByText(/^Ended \d+ \w+ · handed back · /)).toHaveTextContent("“Welcome”");
  expect(screen.queryByText(/Was main until/)).toBeNull();
});

test("no ended match but live ones shows the reverse hint and Show live; singular reads does", async () => {
  server({
    live: [live("of-cpo-pricing"), live("of-cpo-pricing2")],
    ended: [ended("of-cpo-other")],
  });
  const { router } = setup("/agents/x/sessions?q=pricing&show=ended");
  expect(
    await screen.findByText(/No ended sessions match “pricing”\. 2 live do\./),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show live" }));
  expect(await screen.findByText("pricing2")).toBeInTheDocument();
  expect(search(router)).toEqual({ q: "pricing" });
});

test("the hints say 1 live does and 1 ended does", async () => {
  server({ live: [live("of-cpo-pricing")], ended: [ended("of-cpo-other"), ended("of-cpo-zzz")] });
  setup("/agents/x/sessions?q=pricing&show=ended");
  expect(
    await screen.findByText(/No ended sessions match “pricing”\. 1 live does\./),
  ).toBeInTheDocument();
  cleanup();
  server({ live: [live("of-cpo-other")], ended: [ended("of-cpo-pricing")] });
  setup("/agents/x/sessions?q=pricing");
  expect(
    await screen.findByText(/No live sessions match “pricing”\. 1 ended does\./),
  ).toBeInTheDocument();
});

test("a frame's refetch updates rows in place without reordering; focus re-sorts", async () => {
  const s = server({
    live: [
      live("of-cpo-aaa", { lastActivityAt: minutesAgo(1) }),
      live("of-cpo-bbb", { lastActivityAt: minutesAgo(2) }),
    ],
    ended: [],
  });
  const { qc } = setup();
  await screen.findByText("aaa");
  const names = () =>
    items()
      .slice(1)
      .map((li) => li.textContent?.match(/aaa|bbb/)?.[0]);
  expect(names()).toEqual(["aaa", "bbb"]);
  // bbb becomes the most recent, and goes working; a status frame invalidates the parent's sessions.
  s.lists.live = [
    live("of-cpo-bbb", { lastActivityAt: minutesAgo(0), status: "working" }),
    live("of-cpo-aaa", { lastActivityAt: minutesAgo(1) }),
  ];
  void qc.invalidateQueries({ queryKey: ["sessions", cpo.ref] });
  await new Promise((r) => setTimeout(r, 300));
  expect(within(items()[2] as HTMLElement).getByText(/Working/)).toBeInTheDocument();
  expect(names()).toEqual(["aaa", "bbb"]);
  // Window focus is a trigger: the list re-sorts.
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => expect(names()).toEqual(["bbb", "aaa"]));
});

test("an ex-main's Restore that no frame answers resolves after the bounded wait", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const s = server({ live: [], ended: [wasMain()] });
    const target = s.lists.ended[0] as SessionRow;
    // Starting when the request answers, archived again later, and no frame says so.
    s.api.on(`POST /api/agents/${target.ref}/unarchive`, () => {
      s.agents.list = [
        cpo,
        { ...agentSummary({ handle: "of-cpo-k9d4p", status: "errored" }), ref: target.ref },
      ];
      return json({ agent: cpo });
    });
    setup("/agents/x/sessions?show=ended");
    await screen.findByText(/^Was main until/);
    await userEvent.click(screen.getByRole("button", { name: "Restore k9d4p" }));
    await screen.findByRole("button", { name: "Restoring k9d4p…" });
    s.agents.list = [cpo];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(WAKE_TIMEOUT_MS + 100);
    });
    expect(await screen.findByText("Couldn't resume this conversation.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore k9d4p" })).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("an ex-main re-archived with the same endedAt and no frame reads Couldn't resume well before the bounded wait", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const s = server({ live: [], ended: [wasMain()] });
    const target = s.lists.ended[0] as SessionRow;
    // The resume failed before the agents list was read: archived again, its endedAt as it was.
    s.api.on(`POST /api/agents/${target.ref}/unarchive`, () => json({ agent: cpo }));
    setup("/agents/x/sessions?show=ended");
    await screen.findByText(/^Was main until/);
    await userEvent.click(screen.getByRole("button", { name: "Restore k9d4p" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(WAKE_TIMEOUT_MS).toBeGreaterThan(5000);
    expect(await screen.findByText("Couldn't resume this conversation.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore k9d4p" })).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

test("switching Live to Ended never draws the live rows as ended rows while loading", async () => {
  const s = server({ live: [live("of-cpo-pricing")], ended: [ended("of-cpo-done")] });
  const gate = Promise.withResolvers<void>();
  s.api.on(`GET /api/agents/${cpo.ref}/sessions?`, async (_b, url) => {
    const u = new URL(url, "http://x").searchParams;
    if (u.get("show") === "ended") await gate.promise;
    const rows = u.get("show") === "ended" ? s.lists.ended : s.lists.live;
    return json({
      rows,
      counts: { live: s.lists.live.length, ended: s.lists.ended.length },
      nextCursor: null,
    });
  });
  setup();
  await screen.findByText("pricing");
  await userEvent.click(screen.getByRole("radio", { name: /Ended/ }));
  expect(screen.queryByText("pricing")).toBeNull();
  expect(screen.queryByRole("button", { name: /Restore/ })).toBeNull();
  gate.resolve();
  expect(await screen.findByText("done")).toBeInTheDocument();
});

test("Restore moves keyboard focus to the next row, and the row stays until the list drops it", async () => {
  const s = server({ live: [], ended: [ended("of-cpo-aaa"), ended("of-cpo-bbb")] });
  const first = s.lists.ended[0] as SessionRow;
  s.api.on(`POST /api/agents/${first.ref}/unarchive`, () => {
    s.lists.ended = s.lists.ended.slice(1);
    return json({ agent: cpo });
  });
  setup("/agents/x/sessions?show=ended");
  const btn = await screen.findByRole("button", { name: "Restore aaa" });
  btn.focus();
  await userEvent.click(btn);
  await waitFor(() => expect(screen.queryByText("aaa")).toBeNull());
  expect(screen.getByRole("link", { name: "bbb" })).toHaveFocus();
});

test("one hairline under the toolbar: the list has no rule of its own on top, and the empty line shares the rows' left edge", async () => {
  server({ live: [], ended: [] });
  setup();
  const line = await screen.findByText(/^No other sessions yet\./);
  const list = screen.getAllByRole("list")[0] as HTMLElement;
  expect(list.className).not.toContain("border-t");
  expect(list.className).toContain("-mx-2");
  expect(line.closest("div.grid.items-center")?.className).toContain("-mx-2");
});
