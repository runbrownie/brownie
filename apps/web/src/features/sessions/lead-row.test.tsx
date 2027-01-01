import type { SessionInfo } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { principal } from "@/test/chat-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { conversation, detail } from "@/test/session-fixtures";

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

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const DEV = refFor("dev");
const CPO = refFor("of-cpo");
const at = new Date(2026, 11, 10, 14, 2).toISOString();
const info = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  startedBy: { kind: "human", name: "Or" },
  startedAt: at,
  startedFrom: "main",
  wasMainUntil: null,
  firstMessage: { id: "m-first", body: "Look at **pricing** for the new plan.", at },
  ...over,
});

let kind: "session" | "persistent";
let handle: string;
let briefReply: () => Response | Promise<Response>;
let briefCalls: number;
let kindOverride: { firstLine?: string };
beforeEach(() => {
  // Only the clock: the dates below are this year's ("10 Dec"), whatever year the suite runs in.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0));
  kindOverride = {};
  kind = "session";
  handle = "of-cpo";
  briefCalls = 0;
  // Agent details also reads the brief (its Session block): closed, so only the lead row is asked.
  localStorage.setItem("bwn-agent-details", "closed");
  briefReply = () => json(info());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const session = {
        kind,
        session: {
          name: "pricing",
          firstLine: kindOverride.firstLine ?? "Look at pricing",
          parentRef: CPO,
          startedAt: at,
          parentArchived: false,
        },
      } as const;
      const me = detail(kind === "session" ? session : {}).agent;
      const parent = detail({ handle, displayName: "Factory CPO", ref: CPO }).agent;
      if (url.startsWith(`/api/agents/${DEV}/chat`))
        return json({ entries: [], nextCursor: null, newerCursor: null, working: null });
      if (url.startsWith(`/api/agents/${DEV}/events`)) return json(conversation());
      if (url === `/api/agents/${DEV}/session-info`) {
        briefCalls++;
        return briefReply();
      }
      if (url === `/api/agents/${DEV}`)
        return json({ ...detail(kind === "session" ? session : {}), agent: me });
      if (url.startsWith("/api/agents?"))
        return json({ agents: [me, parent], more: false, running: { count: 0 } });
      if (url.startsWith("/api/principals"))
        return json({
          principals: [
            principal(DEV, "dev"),
            principal(refFor("alice"), "alice", "human"),
            principal(CPO, handle),
          ],
        });
      return json({ error: { code: "not_found" } }, 404);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** What a sighted reader sees: the text without the screen-reader-only additions. */
const visibleText = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const n of copy.querySelectorAll(".sr-only")) n.remove();
  return copy.textContent;
};

const lead = () => document.querySelector<HTMLElement>("[data-session-lead]");
const showBrief = () => screen.findByRole("button", { name: "Show first message" });

test("a session's Chat has the lead row: Session of @of-cpo · Show first message", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  await showBrief();
  await waitFor(() =>
    expect(visibleText(lead() as HTMLElement)).toBe("Session of @of-cpo · Show first message"),
  );
  const chip = within(lead() as HTMLElement).getByRole("link", { name: /of-cpo/ });
  expect(chip).toHaveAttribute("href", `/agents/${CPO}/chat`);
  expect(lead()).toHaveClass("border-b");
});

test("the Session has it too; a persistent agent's page has none", async () => {
  renderApp(`/agents/${DEV}/session`, alice);
  await showBrief();
  expect(lead()).not.toBeNull();
});

test("no first message, no toggle", async () => {
  kindOverride = { firstLine: "" };
  renderApp(`/agents/${DEV}/chat`, alice);
  await waitFor(() => expect(lead()).not.toBeNull());
  await waitFor(() => expect(visibleText(lead() as HTMLElement)).toBe("Session of @of-cpo"));
  expect(screen.queryByRole("button", { name: "Show first message" })).toBeNull();
  expect(lead()?.textContent).not.toContain("·");
});

test("the first message's meta ends with From main, or Empty", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  await userEvent.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  await waitFor(() => expect(panel).toHaveTextContent("Started by Or · 10 Dec, 14:02 · From main"));
});

test("an Empty session's first message meta ends with Empty", async () => {
  briefReply = () => json(info({ startedFrom: "empty" }));
  renderApp(`/agents/${DEV}/chat`, alice);
  await userEvent.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  await waitFor(() => expect(panel).toHaveTextContent("Started by Or · 10 Dec, 14:02 · Empty"));
});

test("a persistent agent's Chat has no lead row", async () => {
  kind = "persistent";
  renderApp(`/agents/${DEV}/chat`, alice);
  await screen.findByRole("banner");
  await new Promise((r) => setTimeout(r, 30));
  expect(lead()).toBeNull();
  expect(screen.queryByRole("button", { name: "Show first message" })).toBeNull();
});

test("the lead row's chip keeps the handle's tail and truncates the head", async () => {
  handle = "factory-cpo-pricing-team";
  renderApp(`/agents/${DEV}/chat`, alice);
  const chip = await within(lead() ?? (await waitForLead())).findByRole("link", {
    name: /factory-cpo-pricing-team/,
  });
  const head = chip.querySelector("[data-chip-head]");
  const tail = chip.querySelector("[data-chip-tail]");
  expect(head).toHaveClass("min-w-0", "truncate");
  expect(head).toHaveAttribute("aria-hidden", "true");
  expect(head).toHaveTextContent("@factory-cpo-pricing-");
  expect(tail).toHaveClass("shrink-0");
  expect(tail).toHaveAttribute("aria-hidden", "true");
  expect(tail).toHaveTextContent(/^team$/);
  expect(chip.querySelector(".sr-only")).toHaveTextContent("@factory-cpo-pricing-team");
  expect(lead()?.firstElementChild).toHaveClass("flex-nowrap");
});

async function waitForLead() {
  await showBrief();
  return lead() as HTMLElement;
}

test("Show first message keeps its 40px hit area on touch", async () => {
  fakeMatchMedia.install(true, { coarse: true });
  renderApp(`/agents/${DEV}/chat`, alice);
  const toggle = await showBrief();
  expect(toggle).toHaveClass("relative", "hit-40");
  expect(toggle).toHaveAttribute("data-variant", "ghost");
});

test("Show first message expands the brief with Started by Or · 10 Dec, 14:02 and Jump to first message; Hide first message collapses it", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  const u = userEvent.setup();
  await u.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  expect(await within(panel).findByText("pricing")).toBeInTheDocument();
  expect(panel).toHaveTextContent("Started by Or · 10 Dec, 14:02 · From main");
  const jump = within(panel).getByRole("link", { name: "Jump to first message" });
  expect(jump).toHaveAttribute("href", `/agents/${DEV}/chat?message=m-first`);
  const hide = screen.getByRole("button", { name: "Hide first message" });
  expect(hide).toHaveAttribute("aria-expanded", "true");
  // No transition: it is there or it isn't.
  expect(panel.className).not.toMatch(/transition|animate|duration/);
  await u.click(hide);
  expect(screen.queryByTestId("first-message-panel")).toBeNull();
  expect(screen.getByRole("button", { name: "Show first message" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("Hide first message has no plate from being open, only on hover and keyboard focus; Jump lines up with the meta text", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  const u = userEvent.setup();
  await u.click(await showBrief());
  const hide = screen.getByRole("button", { name: "Hide first message" });
  expect(hide).toHaveClass("aria-expanded:bg-transparent", "aria-expanded:hover:bg-muted");
  expect(hide).toHaveClass(
    "aria-expanded:focus-visible:bg-muted",
    "dark:aria-expanded:focus-visible:bg-muted/50",
  );
  expect(hide).not.toHaveClass("focus-visible:bg-muted");
  expect(hide).not.toHaveClass("aria-expanded:bg-muted");
  const panel = await screen.findByTestId("first-message-panel");
  const jump = await within(panel).findByRole("link", { name: "Jump to first message" });
  // The ghost's padding is pulled out so its label starts where the meta line's text does when it wraps (S9).
  expect(jump).toHaveClass("-ml-2.5");
});

test("an agent that started the session reads Started by @of-cpo", async () => {
  briefReply = () => json(info({ startedBy: { kind: "agent", ref: CPO, handle: "of-cpo" } }));
  renderApp(`/agents/${DEV}/chat`, alice);
  await userEvent.click(await showBrief());
  expect(await screen.findByText("Started by @of-cpo · From main")).toBeInTheDocument();
});

test("an ex-main's first-message meta says Was @of-cpo's main until 4 Dec. in place of Started by", async () => {
  briefReply = () =>
    json(info({ startedBy: null, startedFrom: null, wasMainUntil: "2026-12-04T11:20:00.000Z" }));
  renderApp(`/agents/${DEV}/chat`, alice);
  await userEvent.click(await showBrief());
  expect(await screen.findByText("Was @of-cpo's main until 4 Dec.")).toBeInTheDocument();
  expect(screen.queryByText(/Started by/)).toBeNull();
});

test("the brief is fetched only once expanded, or prefetched on pointer-enter or focus of Show first message", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  const u = userEvent.setup();
  const toggle = await showBrief();
  await new Promise((r) => setTimeout(r, 30));
  expect(briefCalls).toBe(0);
  await u.hover(toggle);
  await waitFor(() => expect(briefCalls).toBe(1));
  // The prefetch is the brief: pressing it fetches nothing more.
  await u.click(toggle);
  await screen.findByText("Started by Or · 10 Dec, 14:02 · From main");
  expect(briefCalls).toBe(1);
});

test("focus on Show first message prefetches too", async () => {
  renderApp(`/agents/${DEV}/chat`, alice);
  const toggle = await showBrief();
  expect(briefCalls).toBe(0);
  toggle.focus();
  await waitFor(() => expect(briefCalls).toBe(1));
});

test("while the brief loads, one muted line is reserved", async () => {
  briefReply = () => new Promise<Response>(() => {});
  renderApp(`/agents/${DEV}/chat`, alice);
  await userEvent.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  const line = panel.querySelector("[data-brief-loading]");
  expect(line).not.toBeNull();
  expect(line).toHaveClass("text-muted-foreground", "h-[1.125rem]");
  expect(panel.children).toHaveLength(1);
});

test("a failed brief shows Couldn't load the brief. Try again., and Try again refetches", async () => {
  briefReply = () => json({ error: { code: "boom", message: "x" } }, 500);
  renderApp(`/agents/${DEV}/chat`, alice);
  const u = userEvent.setup();
  await u.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  const retry = await within(panel).findByRole("button", { name: "Try again." });
  expect(panel).toHaveTextContent("Couldn't load the brief. Try again.");
  expect(retry).toHaveAttribute("data-variant", "ghost");
  const before = briefCalls;
  let answer = (_r: Response) => {};
  briefReply = () =>
    new Promise<Response>((r) => {
      answer = r;
    });
  await u.click(retry);
  // While it asks again the button is held and busy, and keeps focus; a second click asks nothing more.
  await waitFor(() => expect(retry).toHaveAttribute("aria-busy", "true"));
  expect(retry).toHaveAttribute("aria-disabled", "true");
  expect(retry).toHaveFocus();
  await u.click(retry);
  expect(briefCalls).toBe(before + 1);
  answer(json(info()));
  expect(await within(panel).findByText("pricing")).toBeInTheDocument();
});

test("on a phone the brief clamps at six lines with Show all", async () => {
  fakeMatchMedia.install(true);
  briefReply = () =>
    json(
      info({
        firstMessage: {
          id: "m-first",
          body: Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join("\n\n"),
          at,
        },
      }),
    );
  renderApp(`/agents/${DEV}/chat`, alice);
  const u = userEvent.setup();
  await u.click(await showBrief());
  const panel = await screen.findByTestId("first-message-panel");
  expect(await within(panel).findByRole("button", { name: "Show all" })).toBeInTheDocument();
  expect(within(panel).queryByText("Line 12")).toBeNull();
  await u.click(within(panel).getByRole("button", { name: "Show all" }));
  expect(within(panel).getByText("Line 12")).toBeInTheDocument();
});
