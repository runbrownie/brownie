import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { EventBus } from "../agents/event-bus.ts";
import { EventStore } from "../agents/event-store.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql } from "../test/principals.ts";
import { InboxStore } from "./inbox-store.ts";

/**
 * C1: every Inbox write announces itself (`inbox_changed`) once its transaction has committed, once per person (or once
 * for everyone), and never when it rolls back.
 */

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
let inbox: InboxStore;
/** What clients were told: `everyone`, or the user id. */
let told: string[];
/** For each announcement, whether another connection already saw the inbox items it is about. */
let seen: Promise<number>[];

beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  const bus = new EventBus();
  bus.tap((userId, m) => {
    if (m.type !== "inbox_changed") return;
    told.push(userId ?? "everyone");
    seen.push(t.sql`select count(*)::int as n from inbox_items`.then((r) => r[0]?.n as number));
  });
  inbox = new InboxStore({ db: t.db, store, bus, log: { error: () => {} } });
  for (const [id, handle] of [
    ["u1", "or"],
    ["u2", "dana"],
  ] as const) {
    await t.sql.unsafe(principalSql(id, "human", handle));
    await t.sql`insert into users (id, name, email) values (${id}, ${handle}, ${`${handle}@x.io`})`;
  }
  await insertAgent(t.sql, { id: "a1", handle: "dev" });
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.sql`delete from inbox_items`;
  await t.sql`delete from messages`;
  told = [];
  seen = [];
});

const toUser = (userId: string, body = "hi") => ({
  kind: "message" as const,
  fromAgentId: "a1",
  to: { userId },
  recipientIds: [userId],
  body,
  urgent: false,
});

const forEveryone = {
  kind: "system",
  notice: "agent_errored",
  subjectAgentId: "a1",
  fromAgentId: null,
  to: "all",
  body: "dev errored",
  urgent: false,
} as const;

class Rollback extends Error {}

/** Runs `fn` in a transaction that rolls back, and checks nothing was told. */
async function rolledBack(
  fn: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<unknown>,
) {
  await expect(
    t.db.transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
  expect(told).toEqual([]);
}

/** One unread item for u1, created now; its id. */
async function itemForU1(): Promise<string> {
  await inbox.createHumanMessage(toUser("u1"));
  const [r] = await t.sql<{ id: string }[]>`select id from inbox_items where user_id = 'u1'`;
  told = [];
  seen = [];
  return r?.id as string;
}

const now = () => new Date().toISOString();

test("a message for one person tells that person once, after its row is visible", async () => {
  await inbox.createHumanMessage(toUser("u1"));
  expect(told).toEqual(["u1"]);
  expect(await Promise.all(seen)).toEqual([1]);
});

test("a Brownie fact for everyone tells everyone once", async () => {
  await inbox.createHumanMessage(forEveryone);
  expect(told).toEqual(["everyone"]);
});

test("inside a caller's transaction, nothing is told until it commits; then each person once", async () => {
  await t.db.transaction(async (tx) => {
    await inbox.createHumanMessage(toUser("u1", "one"), tx);
    await inbox.createHumanMessage(toUser("u1", "two"), tx);
    await inbox.createHumanMessage(toUser("u2"), tx);
    expect(told).toEqual([]);
  });
  expect(told).toEqual(["u1", "u2"]);
  expect(await Promise.all(seen)).toEqual([3, 3]);
});

test("a caller's transaction that rolls back tells no one", async () => {
  await rolledBack((tx) => inbox.createHumanMessage(toUser("u1"), tx));
  await rolledBack((tx) => inbox.createHumanMessage(forEveryone, tx));
});

test("marking one item read tells its owner once; an unknown item tells no one", async () => {
  const id = await itemForU1();
  expect(await inbox.markRead("u1", id)).toBe(true);
  expect(told).toEqual(["u1"]);
  told = [];
  expect(await inbox.markRead("u2", id)).toBe(false);
  expect(told).toEqual([]);
});

test("mark all read and its undo tell the person once each, and only when something changed", async () => {
  await itemForU1();
  const { readAt, count } = await inbox.markAllRead("u1", now());
  expect(count).toBe(1);
  expect(told).toEqual(["u1"]);
  await inbox.undoReadAll("u1", readAt);
  expect(told).toEqual(["u1", "u1"]);
  told = [];
  await inbox.markAllRead("u2", now());
  await inbox.undoReadAll("u2", readAt);
  expect(told).toEqual([]);
});

test("marking an agent's chat read tells the person once, and only when something changed", async () => {
  await itemForU1();
  const ref = (await store.agentByIdSystem("a1"))?.ref as string;
  expect((await inbox.markReadFrom("u1", ref, now()))?.marked).toBe(1);
  expect(told).toEqual(["u1"]);
  told = [];
  expect((await inbox.markReadFrom("u1", ref, now()))?.marked).toBe(0);
  expect(told).toEqual([]);
});

test("resolving a message's items tells their owner once after the commit, never on rollback", async () => {
  await inbox.createHumanMessage(toUser("u1"));
  const [m] = await t.sql<{ id: string }[]>`select id from messages`;
  told = [];
  await rolledBack((tx) => inbox.resolveMessage(tx, m?.id as string, new Date()));
  await t.db.transaction(async (tx) => {
    await inbox.resolveMessage(tx, m?.id as string, new Date());
    expect(told).toEqual([]);
  });
  expect(told).toEqual(["u1"]);
  const [r] = await t.sql`select read_at from inbox_items`;
  expect(r?.read_at).not.toBeNull();
});

test("a resolved item that was read already still tells its owner (its notice changed), keeping its read time", async () => {
  const id = await itemForU1();
  await inbox.markRead("u1", id);
  const [before] = await t.sql`select read_at from inbox_items`;
  const [m] = await t.sql<{ id: string }[]>`select id from messages`;
  told = [];
  await inbox.resolveMessage(t.db, m?.id as string, new Date(Date.now() + 60_000));
  expect(told).toEqual(["u1"]);
  const [after] = await t.sql`select read_at from inbox_items`;
  expect(after?.read_at).toEqual(before?.read_at);
});

test("reopening an item tells its owner once after the commit, never on rollback", async () => {
  const id = await itemForU1();
  await inbox.markRead("u1", id);
  const [m] = await t.sql<{ id: string }[]>`select id from messages`;
  told = [];
  const at = new Date(Date.now() + 60_000);
  await rolledBack((tx) => inbox.reopen(tx, { messageId: m?.id as string, userId: "u1", at }));
  const ids = await t.db.transaction(async (tx) => {
    const out = await inbox.reopen(tx, { messageId: m?.id as string, userId: "u1", at });
    expect(told).toEqual([]);
    return out;
  });
  expect(ids).toEqual([id]);
  expect(told).toEqual(["u1"]);
  const [r] = await t.sql`select read_at, created_at from inbox_items`;
  expect(r?.read_at).toBeNull();
  expect(new Date(r?.created_at as string).getTime()).toBe(at.getTime());
});

test("a change to what items show (a hold resumed, a credential re-armed or deleted) tells everyone once after the commit", async () => {
  await rolledBack(async (tx) => inbox.changed(tx, "all"));
  await t.db.transaction(async (tx) => {
    inbox.changed(tx, "all");
    inbox.changed(tx, "all");
    expect(told).toEqual([]);
  });
  expect(told).toEqual(["everyone"]);
});

test("a listener that throws is logged after the commit, never thrown at the writer", async () => {
  const errors: unknown[] = [];
  const bus = new EventBus();
  bus.tap(() => {
    throw new Error("socket gone");
  });
  const failing = new InboxStore({
    db: t.db,
    store,
    bus,
    log: { error: (o) => void errors.push(o) },
  });
  await expect(failing.createHumanMessage(toUser("u1"))).resolves.toBeDefined();
  expect(errors).toHaveLength(1);
  expect(await t.sql`select 1 from inbox_items`).toHaveLength(1);
});

// Chief of Staff spec §9.3: a form request's notice, from its requester, is one item for its addressee only.
test("a form request makes one unread item for the addressee and no unread chat, telling only them", async () => {
  await t.sql`delete from form_requests`;
  await t.sql`insert into form_requests (id, agent_id, user_id, title, reason, fields, created_at)
    values ('fr1', 'a1', 'u1', 'Deploy keys', 'To ship.', ${JSON.stringify([
      { name: "GH_TOKEN", label: "GitHub token", type: "secret", required: true },
      { name: "region", label: "Region", type: "text", required: true },
    ])}::jsonb, now())`;
  await t.db.transaction(async (tx) => {
    await inbox.createHumanMessage(
      {
        kind: "system",
        notice: "form_requested",
        fromAgentId: "a1",
        subjectAgentId: "a1",
        formRequestId: "fr1",
        to: { userId: "u1" },
        body: "asked",
        urgent: false,
      },
      tx,
    );
    expect(told).toEqual([]);
  });
  expect(told).toEqual(["u1"]);
  const page = await inbox.inboxPage("u1", undefined, 50, { unread: true, notify: true });
  expect(page.chats).toEqual([]);
  expect(page.items.map((i) => [i.notice, i.read, i.form])).toEqual([
    [
      "form_requested",
      false,
      {
        id: "fr1",
        kind: "form",
        capability: null,
        outcome: null,
        reason: null,
        projectName: null,
        state: "open",
        title: "Deploy keys",
        fieldCount: 2,
        secretFieldCount: 1,
        resolvedAt: null,
      },
    ],
  ]);
  expect(await inbox.unreadByAgent("u1")).toEqual({});
  expect((await inbox.inboxPage("u2")).items).toEqual([]);
});

test("an agent of an open hold ending tells everyone once, after commit; an agent with no open hold tells no one", async () => {
  await insertAgent(t.sql, { id: "a2", handle: "ceo" });
  await insertAgent(t.sql, { id: "a3", handle: "ops" });
  await t.sql`delete from loop_holds`;
  await t.sql`insert into loop_holds (id, agent_a, agent_b, opened_at) values ('h1', 'a1', 'a2', now())`;
  await t.db.transaction(async (tx) => {
    await inbox.changedForHoldsOf(tx, "a3");
  });
  expect(told).toEqual([]);
  await t.db.transaction(async (tx) => {
    await inbox.changedForHoldsOf(tx, "a1");
    await inbox.changedForHoldsOf(tx, "a2");
    expect(told).toEqual([]);
  });
  expect(told).toEqual(["everyone"]);
  told = [];
  await t.sql`update loop_holds set resumed_at = now() where id = 'h1'`;
  await t.db.transaction(async (tx) => {
    await inbox.changedForHoldsOf(tx, "a1");
  });
  expect(told).toEqual([]);
});
