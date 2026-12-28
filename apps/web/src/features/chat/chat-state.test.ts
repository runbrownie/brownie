import type { ChatEntry, ChatPage } from "@brownie/shared";
import { expect, test } from "vitest";
import {
  entryKey,
  flattenPages,
  isSending,
  liveKeys,
  meetsCache,
  mergeNewest,
  unionEntries,
  withoutSending,
} from "./chat-state";

const at = (i: number) => new Date(Date.UTC(2026, 10, 23, 9, 0, i)).toISOString();
type Message = Extract<ChatEntry, { kind: "message" }>;
const msg = (i: number, o: Partial<Message> = {}): Message => ({
  kind: "message",
  id: `m${i}`,
  from: { kind: "agent", ref: "ada00000" },
  body: `body ${i}`,
  recipients: [{ ref: "0r000000" }],
  urgent: false,
  createdAt: at(i),
  state: "delivered",
  ...o,
});
const page = (entries: ChatEntry[], o: Partial<ChatPage> = {}): ChatPage => ({
  entries,
  nextCursor: null,
  newerCursor: null,
  working: null,
  ...o,
});
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
/** What a refetch brings: equal content, new objects. */
const refetched = (es: ChatEntry[]) => JSON.parse(JSON.stringify(es)) as ChatEntry[];

test("a 51st entry leaves the other 50 entry objects identical", () => {
  const cached = range(1, 50);
  const next = unionEntries(cached, refetched([...cached, msg(51)]));
  expect(next).toHaveLength(51);
  for (let i = 0; i < 50; i++) expect(next[i]).toBe(cached[i]);
});

test("nothing changed returns the cached array itself", () => {
  const cached = range(1, 5);
  expect(unionEntries(cached, refetched(cached))).toBe(cached);
});

test("the union never drops a cached entry the refetch lacks", () => {
  const cached = range(1, 60);
  const next = unionEntries(cached, refetched(range(11, 60)));
  expect(next).toHaveLength(60);
  expect(next[0]).toBe(cached[0]);
});

test("pending to delivered replaces the entry under the same key", () => {
  const pending = msg(1, { from: { kind: "human", ref: "0r000000" }, state: "pending" });
  const delivered = { ...pending, state: "delivered" as const };
  const next = unionEntries([pending, msg(2)], [delivered]);
  expect(entryKey(next[0] as ChatEntry)).toBe(entryKey(pending));
  expect(next[0]).toEqual(delivered);
});

test("a late entry is placed by time", () => {
  const next = unionEntries([msg(1), msg(3)], [msg(2)]);
  expect(next.map((e) => (e as { id: string }).id)).toEqual(["m1", "m2", "m3"]);
});

test("a form request arriving late sits at its own time, under its own key, even with a message's id", () => {
  const form: ChatEntry = {
    kind: "form_request",
    requestKind: "form",
    id: "m2",
    title: "Release setup",
    reason: "To ship.",
    fields: [{ name: "region", label: "Region", type: "text", required: true }],
    state: "open",
    answers: null,
    declineNote: null,
    createdAt: at(2),
    resolvedAt: null,
    capability: null,
    outcome: null,
    blocker: null,
    resolvedBy: null,
    deleting: null,
  };
  const next = unionEntries([msg(1), msg(2), msg(3)], [form]);
  expect(next.map(entryKey)).toEqual(["m1", "m2", "form:m2", "m3"]);
});

test("the outcome and its working line share a key", () => {
  const outcome: ChatEntry = {
    kind: "turn_outcome",
    key: "m4",
    turnId: "t1",
    endedAt: at(5),
    eventSeq: 9,
    outcome: "no_reply",
  };
  expect(entryKey(outcome)).toBe("turn:m4");
});

test("mergeNewest keeps every unchanged object, the page and the data too", () => {
  const prev = { pages: [page(range(1, 50), { nextCursor: "c1" })], pageParams: [""] };
  const same = mergeNewest(prev, [page(refetched(range(1, 50)), { nextCursor: "c1" })]);
  expect(same).toBe(prev);
  const more = mergeNewest(prev, [page(refetched(range(2, 51)), { nextCursor: "c2" })]);
  expect(more.pages[0]?.entries).toHaveLength(51);
  expect(more.pages[0]?.entries[0]).toBe(prev.pages[0]?.entries[0]);
  // Load earlier still continues from the cached cursor.
  expect(more.pages[0]?.nextCursor).toBe("c1");
});

test("mergeNewest folds a gap in between the cache and the newest page", () => {
  const prev = { pages: [page(range(1, 50), { nextCursor: "c1" })], pageParams: [""] };
  const merged = mergeNewest(prev, [
    page(range(61, 110), { nextCursor: "c60" }),
    page(range(11, 60)),
  ]);
  expect(flattenPages(merged).entries).toHaveLength(110);
});

test("a page meets the cache when it shares an entry or reaches the thread's start", () => {
  const cached = page(range(1, 50));
  expect(meetsCache(page(range(61, 110), { nextCursor: "c" }), cached)).toBe(false);
  expect(meetsCache(page(range(50, 99), { nextCursor: "c" }), cached)).toBe(true);
  expect(meetsCache(page(range(61, 70)), cached)).toBe(true);
});

test("flattenPages lists older pages first and each entry once", () => {
  const data = {
    pages: [page(range(4, 6), { nextCursor: "c" }), page(range(1, 4))],
    pageParams: ["", "c"],
  };
  expect(flattenPages(data).entries.map((e) => (e as { id: string }).id)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
  ]);
});

// Spec §6.2: the server places a Chief of Staff's action rows (after their message, at their turn's end, or at the
// bottom while the turn runs); the cache keeps that place rather than re-sorting the rows by their own time.
const act = (
  name: string,
  createdAt: number,
  placedAt: number | null,
  rank: 0 | 1 | 2,
): ChatEntry => ({
  kind: "action",
  id: name,
  turnId: "t1",
  verb: "agent_created",
  subjectKind: "agent",
  subject: "ops00000",
  subjectExists: true,
  effect: null,
  detail: null,
  handle: "ops",
  change: null,
  object: null,
  target: null,
  count: null,
  failed: false,
  reason: null,
  createdAt: at(createdAt),
  placedAt: placedAt === null ? null : at(placedAt),
  rank,
});
const names = (es: readonly ChatEntry[]) =>
  es.map((e) =>
    e.kind === "action"
      ? `act:${e.id}`
      : e.kind === "message"
        ? e.body
        : e.kind === "turn_outcome"
          ? e.outcome
          : `form:${e.id}`,
  );

test("flattenPages over two pages keeps a message's rows below it, though they were made before it", () => {
  const data = {
    pages: [
      page([msg(4, { body: "Done" }), act("a", 2, 4, 1), act("b", 3, 4, 1)], {
        nextCursor: "c",
      }),
      page([msg(1, { body: "go" })]),
    ],
    pageParams: ["", "c"],
  };
  expect(names(flattenPages(data).entries)).toEqual(["go", "Done", "act:a", "act:b"]);
});

test("mergeNewest puts the arriving message above the row that waited at the bottom", () => {
  const go = msg(1, { body: "go", from: { kind: "human", ref: "0r000000" } });
  const prev = { pages: [page([go, act("a", 2, null, 2)])], pageParams: [""] };
  const merged = mergeNewest(prev, [
    page(refetched([go, msg(3, { body: "Done" }), act("a", 2, 3, 1)])),
  ]);
  expect(names(flattenPages(merged).entries)).toEqual(["go", "Done", "act:a"]);
  // A later message of the same turn arrives below the attached row, which keeps its place.
  const later = mergeNewest(merged, [
    page(refetched([go, msg(3, { body: "Done" }), act("a", 2, 3, 1), msg(5, { body: "More" })])),
  ]);
  expect(names(flattenPages(later).entries)).toEqual(["go", "Done", "act:a", "More"]);
});

test("a turn's rows after its last message sit before its outcome, ahead of the next message", () => {
  const outcome: ChatEntry = {
    kind: "turn_outcome",
    key: "m1",
    turnId: "t1",
    endedAt: at(10),
    eventSeq: null,
    outcome: "error",
  };
  const cached = [msg(1, { body: "go" }), outcome, msg(11, { body: "later" })];
  const next = unionEntries(cached, [act("b", 3, 10, 2), act("a", 2, 10, 2)]);
  expect(names(next)).toEqual(["go", "act:a", "act:b", "error", "later"]);
});

test("live keys: an agent's new message, never yours or a held one or the working line's outcome", () => {
  const cursor = new Set(["m1"]);
  const mine = msg(3, { from: { kind: "human", ref: "0r000000" } });
  const outcome: ChatEntry = {
    kind: "turn_outcome",
    key: "m3",
    turnId: "t",
    endedAt: at(9),
    eventSeq: null,
    outcome: "error",
  };
  const live = liveKeys([msg(1), msg(2), mine, outcome], cursor, "m3");
  expect([...live]).toEqual(["m2"]);
});

const sending = (i: number) =>
  msg(i, {
    id: "c1",
    clientMessageId: "c1",
    from: { kind: "human", ref: "0r000000" },
    state: "pending",
  });

test("your send is its server row's key: the row replaces it in the union, one entry", () => {
  const optimistic = sending(5);
  const server = msg(5, {
    id: "srv",
    clientMessageId: "c1",
    from: { kind: "human", ref: "0r000000" },
  });
  expect(entryKey(optimistic)).toBe(entryKey(server));
  const merged = unionEntries([msg(1), optimistic], [server]);
  expect(merged).toHaveLength(2);
  expect(merged[1]).toBe(server);
  expect(isSending(optimistic)).toBe(true);
  expect(isSending(server)).toBe(false);
});

test("withoutSending drops the optimistic entry only; the server's row stays", () => {
  const data = { pages: [page([msg(1), sending(5)])], pageParams: [""] };
  expect(withoutSending(data, "c1").pages[0]?.entries).toHaveLength(1);
  const landed = {
    pages: [page([msg(1), msg(5, { id: "srv", clientMessageId: "c1" })])],
    pageParams: [""],
  };
  expect(withoutSending(landed, "c1")).toBe(landed);
});
