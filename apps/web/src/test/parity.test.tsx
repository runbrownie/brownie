import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerMessage, SessionEvent } from "@brownie/shared";
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { detail } from "@/test/session-fixtures";

// Claude Code parity: each recorded trace (parity/inputs, made by `pnpm parity:inputs` from the
// current mapper) is shown in the Session view, and the view's accessible text is the golden. A
// mapper or view change that alters what a user reads fails here; regenerate the goldens only when
// that change is the intent.

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: { onOpen?: () => void; onStatus?: (s: string) => void }) => {
    setTimeout(() => {
      o.onStatus?.("open");
      o.onOpen?.();
    }, 0);
    return {
      close() {},
      status: () => "open",
      send: (_: ServerMessage) => true,
    };
  },
}));

beforeEach(() => {
  // Only the clock: the goldens read the traces' dates as this year's ("18 Nov 10:00").
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 1, 12, 0));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// __dirname, not import.meta.url: jsdom serves the latter over http.
const INPUTS = join(__dirname, "parity", "inputs");
const names = readdirSync(INPUTS)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.replace(/\.json$/, ""))
  .sort();

/** A row's text as read: its text nodes joined by one space, so adjacent parts never run together. */
function readableText(row: Element): string {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    parts.push(node.textContent ?? "");
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** One line per row: its text as read, then the aria-labels of its buttons and status elements. */
function transcriptOf(log: HTMLElement): string {
  const rows = [...log.querySelectorAll("[data-row-wrap]")].map((row) => {
    const text = readableText(row);
    const labels = [...row.querySelectorAll("button, [role='status']")]
      .map((el) => el.getAttribute("aria-label"))
      .filter((label): label is string => label !== null);
    return labels.length > 0 ? `${text} [${labels.join(" | ")}]` : text;
  });
  return `${rows.join("\n")}\n`;
}

test.each(names)("the Session view renders %s as recorded", async (name) => {
  const events = JSON.parse(readFileSync(join(INPUTS, `${name}.json`), "utf8")) as SessionEvent[];
  const api = mockApi({
    [`GET /api/agents/${refFor("dev")}`]: () => json(detail()),
    [`GET /api/agents/${refFor("dev")}/events?`]: () =>
      json({ hasMore: { before: false, after: false }, events }),
  });
  renderApp(`/agents/${refFor("dev")}/session`, alice);
  const log = await screen.findByRole("log", { name: "Session" });
  // The events arrive as a second request. A trace can map to no visible row, so wait for the
  // request itself, then let its response render.
  await waitFor(() => expect(api.calls.some((c) => c.url.includes("/events?"))).toBe(true));
  await act(async () => {});
  await expect(transcriptOf(log)).toMatchFileSnapshot(`parity/goldens/${name}.txt`);
});
