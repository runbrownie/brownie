import type { ServerMessage } from "@brownie/shared";
import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";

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
const originalMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.unstubAllGlobals();
});

const hold = (resumedAt: string | null) => ({
  id: "h1",
  agents: [
    { ref: refFor("a"), handle: "a", status: "live" },
    { ref: refFor("b"), handle: "b", status: "live" },
  ],
  waiting: 2,
  sentOn: 0,
  resumedAt,
  resumedBy: resumedAt ? { ref: refFor("ana"), handle: "ana" } : null,
});
const item = (resumedAt: string | null) => ({
  id: "i1",
  messageId: "m1",
  kind: "notice",
  read: true,
  from: { kind: "system" },
  about: "a",
  to: "@alice",
  preview: "@a and @b exchanged 22 messages in 3 minutes; further messages between them are held.",
  urgent: false,
  createdAt: new Date().toISOString(),
  notice: "loop_held",
  loopHold: hold(resumedAt),
  link: { kind: "session", agentRef: refFor("a") },
});

test("a hold row says Held, then Resumed once inbox_changed brings resumedAt", async () => {
  fakeMatchMedia.installWidth(1280);
  let current = item(null);
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [current], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
  });
  renderApp("/inbox", alice);
  const link = await screen.findByRole("link", { name: /From Brownie about @a/ });
  expect(link).toHaveAccessibleName(/held/);
  expect(link).toHaveTextContent("Held");
  current = item(new Date().toISOString());
  act(() => ws.onMessage?.({ type: "inbox_changed" }));
  await waitFor(() =>
    expect(screen.getByRole("link", { name: /resumed/ })).toHaveTextContent("Resumed"),
  );
  expect(screen.getByRole("link", { name: /resumed/ })).not.toHaveTextContent("Held");
});

const handoffItem = (waiting: boolean) => ({
  id: "i1",
  messageId: "m1",
  kind: "notice",
  read: true,
  from: { kind: "system" },
  about: "a",
  to: "@alice",
  preview: "@a asked for a hand-off.",
  urgent: false,
  createdAt: new Date().toISOString(),
  notice: "handoff_requested",
  handoff: {
    id: "ho1",
    reason: "needs you",
    state: waiting ? "open" : "handed_back",
    at: new Date().toISOString(),
  },
  ...(waiting ? { waiting: true } : {}),
  link: { kind: "session", agentRef: refFor("a") },
});
async function readRow(it: object) {
  fakeMatchMedia.installWidth(1280);
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [it], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
  });
  renderApp("/inbox", alice);
  return screen.findByRole("link", { name: /From Brownie about @a/ });
}

test("a request row with waiting: true renders its state word in the waiting variant", async () => {
  const r = await readRow(handoffItem(true));
  expect(within(r).getByText(/Open/)).toHaveAttribute("data-waiting", "true");
});

test("a request row without waiting renders its state word in the resolved variant", async () => {
  const r = await readRow(handoffItem(false));
  expect(within(r).getByText(/Handed back/)).not.toHaveAttribute("data-waiting");
});

test("a waiting loop hold row's Held word is in the waiting variant", async () => {
  const r = await readRow({ ...item(null), waiting: true });
  expect(within(r).getByText("· Held")).toHaveAttribute("data-waiting", "true");
});

test("a read, held loop row's accessible name says held right after its sender", async () => {
  const r = await readRow(item(null));
  expect(r).toHaveAccessibleName(/^From Brownie about @a, held, to @alice/);
});

type FormInfo = {
  id: string;
  kind: "form" | "access";
  capability: "browser" | "docker" | null;
  outcome: "approved" | "already_on" | null;
  reason: string | null;
  projectName: string | null;
  state: "open" | "answered" | "provided" | "declined" | "expired" | "withdrawn";
  title: string | null;
  fieldCount: number;
  secretFieldCount: number;
  resolvedAt: string | null;
};
const today = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};
/** A `form_requested` notice as GET /api/inbox sends it (Chief of Staff spec §9.3). */
const formItem = (form: Partial<FormInfo> = {}, read = (form.state ?? "open") !== "open") => ({
  id: "i1",
  messageId: "m1",
  kind: "notice",
  read,
  from: { kind: "system" },
  about: "dev",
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
    fieldCount: 3,
    secretFieldCount: 1,
    resolvedAt: null,
    ...form,
  },
  link: { kind: "session", agentRef: refFor("dev") },
});
async function formRow(form: Partial<FormInfo>, read?: boolean) {
  fakeMatchMedia.installWidth(1280);
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [formItem(form, read)], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json({ count: 0, byAgent: {} }),
  });
  renderApp("/inbox", alice);
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('a[data-inbox-id="i1"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
}

// Design §10.4 (call 5): a form whose every field is a secret is asked for by count; any other for "some details".
test.each([
  ["one secret field", { fieldCount: 1, secretFieldCount: 1 }, "Asked for a secret"],
  ["two secret fields", { fieldCount: 2, secretFieldCount: 2 }, "Asked for 2 secrets"],
  ["three secret fields", { fieldCount: 3, secretFieldCount: 3 }, "Asked for 3 secrets"],
  ["a text and a secret", { fieldCount: 2, secretFieldCount: 1 }, "Asked for some details"],
  ["no secret", { fieldCount: 1, secretFieldCount: 0 }, "Asked for some details"],
])("an open request row with %s reads its line over its title", async (_n, counts, line) => {
  const r = await formRow(counts);
  expect(r).toHaveTextContent(line);
  expect(r.textContent?.indexOf(line)).toBeLessThan(r.textContent?.indexOf("Release setup") ?? -1);
  expect(r).not.toHaveTextContent("asked you for some details");
  expect(r).toHaveAttribute("href", "/inbox?item=i1");
  expect(r).toHaveAccessibleName(expect.stringContaining(line.toLowerCase()));
});

test("an open request row reads 'Asked for a secret' over its title", async () => {
  const r = await formRow({ fieldCount: 1, secretFieldCount: 1 });
  expect(within(r).getByText("Asked for a secret")).toBeInTheDocument();
  expect(within(r).getByText("Release setup")).toBeInTheDocument();
});

test.each([
  ["answered", { state: "answered" as const, resolvedAt: today(11, 53) }, "Answered · 11:53"],
  ["provided", { state: "provided" as const, resolvedAt: today(11, 53) }, "Provided · 11:53"],
  ["declined", { state: "declined" as const, resolvedAt: today(11, 54) }, "Declined · 11:54"],
  ["expired", { state: "expired" as const, resolvedAt: today(11, 51) }, "Expired · 11:51"],
  ["withdrawn", { state: "withdrawn" as const, resolvedAt: today(12, 10) }, "Withdrawn · 12:10"],
])("the %s request row reads its state and time in place of the ask", async (_n, form, line) => {
  const r = await formRow(form);
  expect(within(r).getByText(line)).toBeInTheDocument();
  expect(r).not.toHaveTextContent(/Asked for/);
  expect(r).toHaveTextContent("Release setup");
});

// N9: an open request still waits for an answer, so its ask stays in ink once read; a resolved one is muted.
test.each([
  ["an open read row is not muted", { state: "open" as const }, "Asked for some details", false],
  [
    "a resolved row is muted",
    { state: "answered" as const, resolvedAt: today(11, 53) },
    "Answered · 11:53",
    true,
  ],
])("%s", async (_n, form, line, muted) => {
  const r = await formRow(form, true);
  expect(within(r).getByText(line).classList.contains("text-muted-foreground")).toBe(muted);
});

test("an access request row's reason line follows its own text direction", async () => {
  const r = await formRow({
    kind: "access",
    capability: "browser",
    title: null,
    reason: "نحتاج إلى تسجيل الدخول",
  });
  expect(within(r).getByText("نحتاج إلى تسجيل الدخول")).toHaveAttribute("dir", "auto");
});

// B4 Q117, Q132: a row whose agent is a deleted session. Its sender is the stored name, marked, never "@"; it opens the
// parent's Chat, or nothing when the viewer can't see the parent. Never a 404.
const deletedItem = (o: { parentRef?: string; kind?: "notice" | "mention" } = {}) => ({
  id: "d1",
  messageId: "m1",
  kind: o.kind ?? "notice",
  read: false,
  from: {
    kind: "agent",
    ref: refFor("gone"),
    handle: "Factory CPO · pricing",
    deleted: true,
  },
  to: "@alice",
  preview: "Prices are in.",
  urgent: false,
  createdAt: today(9, 30),
  deleted: true,
  ...(o.parentRef ? { parentRef: o.parentRef } : {}),
  ...(o.kind === "mention"
    ? {
        task: { key: "T-1", title: "Check the price" },
        link: { kind: "task", key: "T-1", commentId: "c1" },
      }
    : { link: { kind: "session", agentRef: refFor("gone") } }),
});
async function deletedRow(item: ReturnType<typeof deletedItem>) {
  fakeMatchMedia.installWidth(1280);
  mockApi({
    "GET /api/inbox?": () => json({ chats: [], items: [item], nextCursor: null }),
    "GET /api/inbox/unread-count": () => json({ count: 1, byAgent: {} }),
  });
  renderApp("/inbox", alice);
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-inbox-id="d1"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
}

test("an Inbox row for a deleted session has parentRef and opens the parent's Chat; its sender reads 'Factory CPO · pricing (deleted)' with no @", async () => {
  const r = await deletedRow(deletedItem({ parentRef: refFor("cpo") }));
  expect(r.tagName).toBe("A");
  expect(r).toHaveAttribute("href", `/agents/${refFor("cpo")}/chat`);
  expect(within(r).getByTitle("Factory CPO · pricing (deleted)")).toHaveClass(
    "text-muted-foreground",
  );
  expect(r).not.toHaveTextContent("@Factory");
  expect(r).toHaveAccessibleName(/From Factory CPO · pricing \(deleted\) to @alice/);
});

test("an Inbox row for a deleted session without parentRef has no link", async () => {
  const r = await deletedRow(deletedItem());
  expect(r.tagName).not.toBe("A");
  expect(r).not.toHaveAttribute("href");
  expect(screen.queryByRole("link", { name: /Factory CPO · pricing/ })).toBeNull();
  expect(within(r).getByTitle("Factory CPO · pricing (deleted)")).toBeInTheDocument();
  expect(r).toHaveTextContent("Prices are in.");
});

test("a deleted session's mention still opens its task, its sender marked", async () => {
  const r = await deletedRow(deletedItem({ kind: "mention", parentRef: refFor("cpo") }));
  expect(r).toHaveAttribute("href", "/tasks/T-1?comment=c1");
  expect(within(r).getByTitle("Factory CPO · pricing (deleted)")).toBeInTheDocument();
  expect(r).toHaveAccessibleName(/^Unread, Factory CPO · pricing \(deleted\) mentioned you/);
});
