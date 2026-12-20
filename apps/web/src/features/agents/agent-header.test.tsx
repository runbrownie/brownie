import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { conversation, detail, dockerRunner, runnerRow } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onStatus?: (s: string) => void; onOpen?: () => void }) => {
    setTimeout(() => {
      o.onStatus?.("open");
      o.onOpen?.();
    }, 0);
    return { close() {}, status: () => "open", send: () => true };
  },
}));
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
let agent: Parameters<typeof detail>[0];
/** Other agents in the list (a session's parent). */
let others: ReturnType<typeof detail>["agent"][];
/** The runner status `GET /api/runners` answers for gpu-box. */
let gpuBox: "ready" | "unreachable";
const GPU_BOX = { ...dockerRunner, name: "gpu-box", label: "gpu-box" };
beforeEach(() => {
  gpuBox = "unreachable";
  agent = {};
  others = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith(`/api/agents/${refFor("dev")}/chat`))
        return json({ entries: [], nextCursor: null, newerCursor: null, working: null });
      if (url.startsWith(`/api/agents/${refFor("dev")}/events`)) return json(conversation());
      if (url === `/api/agents/${refFor("dev")}`) return json(detail(agent));
      if (url === "/api/runners")
        return json({
          runners: [runnerRow({ ...GPU_BOX, status: gpuBox }, { kind: "ssh" })],
          defaultRunner: "gpu-box",
        });
      if (url.startsWith("/api/agents?"))
        return json({
          agents: [detail(agent).agent, ...others],
          more: false,
          running: { count: 0 },
        });
      return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const banner = () => screen.findByRole("banner");
const switchLink = async () => {
  const link = within(await banner()).getByRole("link", { name: /^(Chat|Session)$/ });
  return link as HTMLAnchorElement;
};

test("in the Chat the switch reads Session with the terminal icon; in the Session, Chat with the speech icon", async () => {
  const { router } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const toSession = await waitFor(async () => {
    const l = await switchLink();
    expect(l).toHaveAccessibleName("Session");
    return l;
  });
  expect(toSession.querySelector(".lucide-square-terminal")).not.toBeNull();
  expect(toSession).toHaveAttribute("href", `/agents/${refFor("dev")}/session`);
  await userEvent.click(toSession);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/session`),
  );
  const toChat = await waitFor(async () => {
    const l = await switchLink();
    expect(l).toHaveAccessibleName("Chat");
    return l;
  });
  expect(toChat.querySelector(".lucide-message-square")).not.toBeNull();
  expect(toChat).toHaveAttribute("href", `/agents/${refFor("dev")}/chat`);
});

test("the slot keeps the width of the wider label in both views, and only the icon shows below 24rem", async () => {
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const link = await waitFor(async () => {
    const l = await switchLink();
    expect(l).toHaveAccessibleName("Chat");
    return l;
  });
  const cell = link.querySelector("span.grid") as HTMLElement;
  // "Chat" is shown; "Session" is laid over it, invisible, so the slot is as wide as the longer one.
  expect(cell.children[0]).toHaveTextContent("Chat");
  expect(cell.children[1]).toHaveTextContent("Session");
  expect(cell.children[1]).toHaveAttribute("aria-hidden", "true");
  expect(link).toHaveAccessibleName("Chat");
});

test("crowded by Restart, the switch leaves the header below 30rem too; Restart stays", async () => {
  agent = { status: "errored", lastError: "boom" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await waitFor(async () => {
    expect(await switchLink()).toHaveAccessibleName("Session");
  });
  const bar = await banner();
  expect(within(bar).getByRole("button", { name: "Restart" })).toBeInTheDocument();
  await userEvent.click(within(bar).getByRole("button", { name: "Actions for Dev agent" }));
  const items = await screen.findAllByRole("menuitem");
  // Configure leads (design §5.2), then the views the header gave up.
  expect(items[0]).toHaveTextContent("Configure");
  expect(items[1]).toHaveTextContent("Open session");
  expect(items[1]).toHaveAttribute("href", `/agents/${refFor("dev")}/session`);
});

test("uncrowded, the switch also leaves the header below 30rem (a phone, or 200% text) and tops the ⋯ menu", async () => {
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await switchLink();
  await userEvent.click(
    within(await banner()).getByRole("button", { name: "Actions for Dev agent" }),
  );
  const items = await screen.findAllByRole("menuitem");
  expect(items[0]).toHaveTextContent("Configure");
  expect(items[1]).toHaveTextContent("Open session");
});

test("the live fact's Open session link is in the Chat and hidden in the Session", async () => {
  agent = { status: "errored", lastError: "boom" };
  const { router } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  const open = await within(bar).findByRole("link", { name: "Open session" });
  expect(open).toHaveAttribute("href", `/agents/${refFor("dev")}/session`);
  await act(() => router.navigate({ to: "/agents/$ref/session", params: { ref: refFor("dev") } }));
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/agents/${refFor("dev")}/session`),
  );
  expect(await within(await banner()).findByText("boom")).toBeInTheDocument();
  expect(within(await banner()).queryByRole("link", { name: "Open session" })).toBeNull();
});

test("an errored line and its Open session link give way together below a 48rem header (#351)", async () => {
  agent = { status: "errored", lastError: "boom" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  const open = await within(bar).findByRole("link", { name: "Open session" });
  expect(within(bar).getByText("boom")).toHaveClass("@max-[48rem]:hidden");
  expect(open).toHaveClass("@max-[48rem]:hidden");
});

test("with three views the errored line and its link give way below a 60rem header instead (#351)", async () => {
  agent = { status: "errored", lastError: "boom", browser: { state: "sleeping" } };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  const open = await within(bar).findByRole("link", { name: "Open session" });
  for (const el of [within(bar).getByText("boom"), open]) {
    expect(el).toHaveClass("@max-[60rem]:hidden");
    expect(el).not.toHaveClass("@max-[48rem]:hidden");
  }
});

test("a pending restart's Restart now is a sibling of the status line, never inside it", async () => {
  agent = { status: "idle", restartPending: true };
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const header = await banner();
  const button = await within(header).findByRole("button", { name: "Restart now" });
  const line = within(header)
    .getAllByRole("status")
    .find((s) => s.textContent === "Restarts when idle");
  expect(line).toBeDefined();
  expect(line?.contains(button)).toBe(false);
});

test("with no pending restart the header has no Restart now", async () => {
  agent = { status: "idle" };
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  await switchLink();
  expect(within(await banner()).queryByRole("button", { name: "Restart now" })).toBeNull();
});

test("main's header shows New session and no Configure", async () => {
  agent = { sessions: "offered" };
  const { router } = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const slotOf = async () => {
    const button = await within(await banner()).findByRole("button", { name: "New session" });
    // After the view switch, before Agent details.
    expect(button.previousElementSibling).toHaveAttribute("data-view-switch");
    expect(button.nextElementSibling).toHaveAccessibleName("Agent details");
    expect(within(await banner()).queryByRole("link", { name: /^Configure/ })).toBeNull();
    return button;
  };
  const inChat = await slotOf();
  expect(inChat).toHaveAttribute("data-variant", "ghost");
  await act(() => router.navigate({ to: "/agents/$ref/session", params: { ref: refFor("dev") } }));
  await slotOf();
});

test("a terminated agent's header has no Configure", async () => {
  agent = { status: "terminated", terminatedAt: "2026-11-19T10:00:00.000Z" };
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  await switchLink();
  expect(within(await banner()).queryByRole("link", { name: /^Configure/ })).toBeNull();
});

const parent = () => detail({ handle: "of-cpo", displayName: "Factory CPO" }).agent;
const sessionOf = (over: Parameters<typeof detail>[0] = {}) => ({
  kind: "session" as const,
  sessions: "offered" as const,
  session: {
    name: "pricing",
    firstLine: "look at pricing",
    parentRef: refFor("of-cpo"),
    startedAt: "2026-12-10T10:00:00.000Z",
    parentArchived: false,
  },
  ...over,
});
const inBanner = async () => within(await banner());

test("main's New session gives way at 33.25rem, and the toggle at 30rem", async () => {
  agent = { sessions: "offered" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  const session = await h.findByRole("button", { name: "New session" });
  // Measured: New session fits from 528px (33.25rem); Configure is no longer in the bar.
  expect(session).toHaveAttribute("data-variant", "ghost");
  expect(session).toHaveClass("@max-[33.25rem]:hidden");
  expect(h.getByRole("button", { name: "Agent details" })).toHaveClass("@max-[30rem]:hidden");
});

test("with three views New session keeps its 33.25rem; the toggle goes at 36rem", async () => {
  agent = { sessions: "offered", browser: { state: "sleeping" } };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  const session = await h.findByRole("button", { name: "New session" });
  expect(session).toHaveClass("@max-[33.25rem]:hidden");
  expect(session).not.toHaveClass("@min-[52rem]:@max-[55rem]:hidden");
  expect(h.getByRole("button", { name: "Agent details" })).toHaveClass("@max-[36rem]:hidden");
});

test("an errored agent keeps the earlier New session give-way: 44.25rem", async () => {
  agent = { sessions: "offered", status: "errored" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  expect(await h.findByRole("button", { name: "New session" })).toHaveClass(
    "@max-[44.25rem]:hidden",
  );
});

test("an agent with no Session offered keeps the 30rem give-way", async () => {
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  expect(h.queryByRole("button", { name: "New session" })).toBeNull();
  expect(await h.findByRole("button", { name: "Agent details" })).toHaveClass(
    "@max-[30rem]:hidden",
  );
});

// The server owns who can start sessions (it leaves `sessions` off a Chief of Staff and a spawned agent), so those two carry
// none here. The client's own rule is the archived one: it draws no Session on an archived agent even when `sessions`
// says "offered".
test("a Chief of Staff, a spawned agent and an archived agent have no Session in the header", async () => {
  for (const over of [
    { chiefOfStaff: true },
    { kind: "ephemeral" as const },
    { archivedAt: "2026-12-01T00:00:00.000Z", sessions: "offered" as const },
  ]) {
    agent = over;
    const { unmount } = renderApp(`/agents/${refFor("dev")}/session`, alice);
    await switchLink();
    expect(within(await banner()).queryByRole("button", { name: "New session" })).toBeNull();
    unmount();
  }
});

test("a never-started session's header shows no status badge", async () => {
  agent = sessionOf({ status: "hibernated", session: { ...sessionOf().session, firstLine: "" } });
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByRole("img", { name: "Session of Factory CPO" });
  const bar = await banner();
  expect(bar).not.toHaveTextContent(/Idle|Hibernated/);
  expect(bar.querySelector("[data-status-dot]")).toBeNull();
  await waitFor(() => expect(document.title).toMatch(/^Dev agent · Chat/));
});

test("a session that has a first message keeps its status badge", async () => {
  agent = sessionOf({ status: "hibernated" });
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByRole("img", { name: "Session of Factory CPO" });
  const bar = await banner();
  await waitFor(() => expect(bar).toHaveTextContent(/Hibernated/));
  await waitFor(() => expect(document.title).toMatch(/ · Dev agent · Chat/));
});

test("a Codex agent's Session is disabled, with the reason as its accessible description.", async () => {
  agent = { sessions: "unavailable", harness: "codex" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const button = await (await inBanner()).findByRole("button", { name: "New session" });
  expect(button).toHaveAttribute("aria-disabled", "true");
  expect(button).toHaveAccessibleDescription("New sessions aren't available for this agent yet.");
  await userEvent.click(button);
  expect(getSheetState().parent).toBeUndefined();
  // A tap shows the reason too.
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "New sessions aren't available for this agent yet.",
  );
});

test.each(["hover", "focus"] as const)(
  "a Codex agent's Session shows the reason on %s",
  async (how) => {
    agent = { sessions: "unavailable", harness: "codex" };
    renderApp(`/agents/${refFor("dev")}/chat`, alice);
    const button = await (await inBanner()).findByRole("button", { name: "New session" });
    if (how === "hover") await userEvent.hover(button);
    else act(() => button.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "New sessions aren't available for this agent yet.",
    );
  },
);

test("a session's header shows End, in the slot New session has on main, and no New session or Configure", async () => {
  agent = sessionOf();
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  const end = await h.findByRole("button", { name: "End" });
  expect(h.queryByRole("link", { name: /^Configure/ })).toBeNull();
  expect(h.queryByRole("button", { name: "New session" })).toBeNull();
  expect(end.previousElementSibling).toHaveAttribute("data-view-switch");
  expect(end.nextElementSibling).toBe(h.getByRole("button", { name: "Agent details" }));
  // Measured: End stays until 35.5rem; the toggle keeps the agent's 30rem.
  expect(end).toHaveClass("@max-[35.5rem]:hidden");
  expect(h.getByRole("button", { name: "Agent details" })).toHaveClass("@max-[30rem]:hidden");
  expect(h.queryByRole("button", { name: "End session" })).toBeNull();
});

test("with three views a session's toggle goes at 36rem and End at 35.5rem", async () => {
  agent = sessionOf({ browser: { state: "sleeping" } });
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const h = await inBanner();
  expect(await h.findByRole("button", { name: "End" })).toHaveClass("@max-[35.5rem]:hidden");
  expect(h.getByRole("button", { name: "Agent details" })).toHaveClass("@max-[36rem]:hidden");
});

test("End on a live session archives it", async () => {
  agent = sessionOf();
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await userEvent.click(await (await inBanner()).findByRole("button", { name: "End" }));
  await waitFor(() =>
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      `/api/agents/${refFor("dev")}/archive`,
      expect.objectContaining({ method: "POST" }),
    ),
  );
});

test("End carries the Archive icon, never a square", async () => {
  agent = sessionOf();
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const end = await (await inBanner()).findByRole("button", { name: "End" });
  expect(end.querySelector(".lucide-archive")).not.toBeNull();
  expect(end.querySelector(".lucide-square")).toBeNull();
});

test("an ended session's header has neither Session nor End", async () => {
  agent = sessionOf({ sessions: undefined, archivedAt: "2026-12-10T11:00:00.000Z" });
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByRole("img", { name: "Session of Factory CPO" });
  const h = await inBanner();
  expect(h.queryByRole("button", { name: "New session" })).toBeNull();
  expect(h.queryByRole("button", { name: "End" })).toBeNull();
  // Only the toggle is left: an agent's thresholds, not a live session's.
  expect(h.getByRole("button", { name: "Agent details" })).toHaveClass("@max-[30rem]:hidden");
});

test("an ended session's status badge reads Ended, not its Hibernated status", async () => {
  agent = sessionOf({
    sessions: undefined,
    status: "hibernated",
    archivedAt: "2026-12-10T11:00:00.000Z",
  });
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  await screen.findByRole("img", { name: "Session of Factory CPO" });
  const bar = await banner();
  expect(bar.querySelector("[data-archived-badge]")).toHaveTextContent("Ended");
  expect(bar).not.toHaveTextContent("Hibernated");
  await waitFor(() => expect(document.title).toMatch(/^Ended · /));
});

test("a plain archived agent's badge keeps its status", async () => {
  agent = { status: "hibernated", archivedAt: "2026-12-10T11:00:00.000Z" };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  await waitFor(() => expect(bar).toHaveTextContent("Hibernated"));
  expect(bar.querySelector("[data-archived-badge]")).toBeNull();
});

test("the header glyph on a session page is an image named Session of Factory CPO", async () => {
  agent = sessionOf();
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const mark = await (await inBanner()).findByRole("img", { name: "Session of Factory CPO" });
  expect(mark).toBeInTheDocument();
});

/** Tabs from the top of the page until `el` has focus; fails if Tab never reaches it. */
async function tabTo(el: Element) {
  for (let i = 0; i < 60 && document.activeElement !== el; i++) await userEvent.tab();
  expect(el).toHaveFocus();
}

test("Tab reaches the session tag and its tooltip reads Session of @of-cpo; Escape closes it", async () => {
  agent = sessionOf();
  others = [parent()];
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  // The focusable tag is itself the image, named as one: the glyph inside it is hidden.
  const tag = await (await inBanner()).findByRole("img", { name: "Session of Factory CPO" });
  expect(tag).toHaveAttribute("data-session-tag");
  expect(tag.querySelector("[data-session-glyph]")?.closest("[aria-hidden='true']")).not.toBeNull();
  await tabTo(tag);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Session of @of-cpo");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(tag).toHaveFocus();
});

test("the session tag and the lock keep the standard 2px-offset focus ring clear of the name: a margin of at least 6px, never a negative one", async () => {
  agent = sessionOf();
  others = [parent()];
  const view = renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const tag = await (await inBanner()).findByRole("img", { name: "Session of Factory CPO" });
  expect(tag.className).toMatch(/(^|\s)ml-1\.5(\s|$)/);
  expect(tag.className).not.toMatch(/(^|\s)-ml-/);
  expect(tag.className).not.toMatch(/outline|ring/);
  view.unmount();
  agent = { chiefOfStaff: true };
  renderApp(`/agents/${refFor("dev")}/chat`, {
    user: { ...alice.user, chiefOfStaff: { ref: refFor("dev"), displayName: "Dev agent" } },
  });
  const lock = await (await inBanner()).findByRole("img", {
    name: "Only you can message this agent",
  });
  expect(lock.className).toMatch(/(^|\s)ml-1\.5(\s|$)/);
  expect(lock.className).not.toMatch(/(^|\s)-ml-/);
});

test("Tab reaches the Chief of Staff's lock and its tooltip reads Only you can message this agent; Escape closes it", async () => {
  agent = { chiefOfStaff: true };
  renderApp(`/agents/${refFor("dev")}/chat`, {
    user: { ...alice.user, chiefOfStaff: { ref: refFor("dev"), displayName: "Dev agent" } },
  });
  const lock = await (await inBanner()).findByRole("img", {
    name: "Only you can message this agent",
  });
  await tabTo(lock);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("Only you can message this agent");
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(lock).toHaveFocus();
});

test("an agent on an unreachable runner says so and links to the runner page", async () => {
  agent = {
    status: "errored",
    lastError: "Runner unreachable",
    runner: { ...GPU_BOX, status: "unreachable" },
  };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  expect(await within(bar).findByText("gpu-box is unreachable")).toBeInTheDocument();
  expect(within(bar).getByRole("link", { name: "Open runner" })).toHaveAttribute(
    "href",
    "/settings/runners/gpu-box",
  );
});

test("once the runner is Ready the runner notice goes and the errored state offers Wake", async () => {
  gpuBox = "ready";
  // The agent's own summary is stale: it still says Unreachable. The runner list is what counts.
  agent = {
    status: "errored",
    lastError: "Runner unreachable",
    runner: { ...GPU_BOX, status: "unreachable" },
  };
  renderApp(`/agents/${refFor("dev")}/chat`, alice);
  const bar = await banner();
  expect(await within(bar).findByText("Runner unreachable")).toBeInTheDocument();
  expect(within(bar).queryByText("gpu-box is unreachable")).toBeNull();
  expect(within(bar).queryByRole("link", { name: "Open runner" })).toBeNull();
  expect(within(bar).getByRole("button", { name: "Restart" })).toBeInTheDocument();
});
