import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { makeTestApp, runtimeOf } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";

// I1 §6.3: GET /api/agents/:ref/chat, one human's thread with an agent, turn outcomes, and `working`.
describe("I1 §6.3: the chat thread", () => {
  let s: Awaited<ReturnType<typeof makeTestApp>>;
  const drv = new FakeDriver();
  let or: { cookie: string; id: string };
  let ann: { cookie: string; id: string };
  let agentId: string;
  let opsId: string;
  let refOf: (id: string) => string;
  let base = Date.parse("2026-03-01T10:00:00.000Z");

  beforeAll(async () => {
    s = await makeTestApp({ harnesses: { claude: { driver: drv } } });
    agentId = (await s.seedAgent({ handle: "dev" })).id;
    opsId = (await s.seedAgent({ handle: "ops" })).id;
    const o = await s.signUpUser({ handle: "orc" });
    or = { cookie: o.cookie, id: o.user.id };
    const a = await s.signUpUser({ handle: "ann" });
    ann = { cookie: a.cookie, id: a.user.id };
    const refs = new Map(
      (await s.sql`select id, ref from principals`).map((r) => [r.id as string, r.ref as string]),
    );
    refOf = (id) => refs.get(id) ?? "";
  });
  afterAll(() => s.close());
  beforeEach(async () => {
    await s.sql`delete from messages`;
    await s.sql`delete from turns`;
    base += 3_600_000; // each test gets its own hour: ids and times never collide
  });

  const at = (min: number) => new Date(base + min * 60_000).toISOString();
  /** A `message` row in this thread (`from` is the human or the agent). */
  async function msg(
    from: "user" | "agent",
    body: string,
    min: number,
    o: { who?: { id: string }; state?: string; turnId?: string; to?: string[] } = {},
  ) {
    const id = randomUUID();
    const who = o.who ?? or;
    await s.sql`insert into messages (id, kind, from_id, to_id, recipient_ids,
        body, state, delivered_turn_id, created_at)
      values (${id}, 'message', ${from === "user" ? who.id : agentId}, ${from === "user" ? agentId : who.id},
        ${o.to ?? (from === "user" ? [agentId] : [who.id])}, ${body}, ${o.state ?? "delivered"},
        ${o.turnId ?? null}, ${at(min)})`;
    return id;
  }
  async function turn(
    startMin: number,
    endMin: number,
    o: { reason?: string | null; isError?: boolean; seq?: number | null } = {},
  ) {
    const id = randomUUID();
    await s.sql`insert into turns (id, agent_id, started_at, ended_at, is_error, terminal_reason, end_event_seq)
      values (${id}, ${agentId}, ${at(startMin)}, ${at(endMin)}, ${o.isError ?? false},
        ${o.reason === undefined ? "completed" : o.reason}, ${o.seq ?? null})`;
    return id;
  }
  const get = async (qs = "", who: { cookie: string } | null = or, handle = "dev") =>
    s.app.inject({
      method: "GET",
      url: `/api/agents/${handle === "nobody" ? UNKNOWN_REF : await s.refOf(handle)}/chat${qs}`,
      headers: who ? { cookie: who.cookie } : {},
    });
  type Entry = { kind: string; id?: string; body?: string; key?: string; outcome?: string };
  const page = async (qs = "") => {
    const r = await get(qs);
    expect(r.statusCode).toBe(200);
    return r.json() as {
      entries: Entry[];
      nextCursor: string | null;
      newerCursor: string | null;
      working: { key: string; since: string } | null;
    };
  };
  const bodies = (p: { entries: Entry[] }) => p.entries.map((e) => e.body ?? e.outcome);

  test("both directions, oldest first, with sender, recipients and state", async () => {
    await msg("agent", "second", 2);
    await msg("user", "first", 1, { to: [agentId, opsId] });
    const p = await page();
    expect(bodies(p)).toEqual(["first", "second"]);
    expect(p.entries[0]).toMatchObject({
      kind: "message",
      from: { kind: "human", ref: refOf(or.id) },
      recipients: [{ ref: refOf(agentId) }, { ref: refOf(opsId) }],
      state: "delivered",
      urgent: false,
    });
    expect(p.entries[1]).toMatchObject({
      from: { kind: "agent", ref: refOf(agentId) },
      recipients: [{ ref: refOf(or.id) }],
    });
    expect(p.nextCursor).toBeNull();
    expect(p.newerCursor).toBeNull();
    expect(p.working).toBeNull();
  });

  test("the newest page is oldest-first and `before` pages back", async () => {
    for (let i = 1; i <= 5; i++) await msg("user", `m${i}`, i);
    const p1 = await page("?limit=2");
    expect(bodies(p1)).toEqual(["m4", "m5"]);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await page(`?limit=2&before=${p1.nextCursor}`);
    expect(bodies(p2)).toEqual(["m2", "m3"]);
    const p3 = await page(`?limit=2&before=${p2.nextCursor}`);
    expect(bodies(p3)).toEqual(["m1"]);
    expect(p3.nextCursor).toBeNull();
  });

  test("another human's thread with the agent is excluded, and so is the agent's talk with others", async () => {
    await msg("user", "mine", 1);
    await msg("user", "hers", 2, { who: ann });
    await msg("agent", "to ann", 3, { who: ann });
    expect(bodies(await page())).toEqual(["mine"]);
    const r = await get("", ann);
    expect(bodies(r.json())).toEqual(["hers", "to ann"]);
  });

  test("cancelled rows are left out; a rejected row carries why", async () => {
    await msg("user", "changed my mind", 1, { state: "cancelled" });
    await msg("user", "pending one", 2, { state: "pending" });
    await msg("user", "bounced", 3, { state: "rejected" });
    const p = await page();
    expect(bodies(p)).toEqual(["pending one", "bounced"]);
    expect(p.entries[0]).toMatchObject({ state: "pending" });
    expect(p.entries[1]).toMatchObject({
      state: "rejected",
      rejectReason: "the agent isn't available",
    });
    expect(p.entries[0]).not.toHaveProperty("rejectReason");
    await s.sql`update agents set archived_at = now() where id = ${agentId}`;
    const a = await page();
    await s.sql`update agents set archived_at = null where id = ${agentId}`;
    expect(a.entries[1]).toMatchObject({ rejectReason: "the agent is archived" });
  });

  test("turn outcomes: no_reply, stopped, error, keyed by your first message in the batch, with eventSeq", async () => {
    const t1 = await turn(2, 3, { seq: 11 });
    await msg("user", "a1", 1, { turnId: t1 });
    await msg("user", "a2", 1.5, { turnId: t1 });
    const t2 = await turn(5, 6, { reason: "aborted_tools", isError: true, seq: 22 });
    await msg("user", "b", 4, { turnId: t2 });
    const t3 = await turn(8, 9, { reason: "process_stopped", seq: null });
    await msg("user", "c", 7, { turnId: t3 });
    const t4 = await turn(11, 12, { reason: "aborted_streaming" });
    await msg("user", "d", 10, { turnId: t4 });
    const t5 = await turn(14, 15, { reason: "process_exited", isError: true });
    await msg("user", "e", 13, { turnId: t5 });
    const t6 = await turn(17, 18, { reason: "server_restarted", isError: true });
    await msg("user", "f", 16, { turnId: t6 });
    const t7 = await turn(20, 21, { reason: "completed", isError: true });
    await msg("user", "g", 19, { turnId: t7 });
    // Codex's interrupt (its mapper's own reason): a stop, as the Session view's marker reads it.
    const t8 = await turn(23, 24, { reason: "aborted", isError: true });
    await msg("user", "h", 22, { turnId: t8 });
    const p = await page();
    const outcomes = p.entries.filter((e) => e.kind === "turn_outcome");
    expect(outcomes.map((o) => o.outcome)).toEqual([
      "no_reply",
      "stopped",
      "stopped",
      "stopped",
      "error",
      "error",
      "error",
      "stopped",
    ]);
    const first = outcomes[0] as unknown as { key: string; turnId: string; eventSeq: number };
    expect(first).toMatchObject({ turnId: t1, eventSeq: 11 });
    expect(first.key).toBe(p.entries.find((e) => e.body === "a1")?.id);
    expect(outcomes[2]).toMatchObject({ eventSeq: null });
    // The outcome sits at its turn's end, after the message it answers.
    expect(p.entries.slice(0, 4).map((e) => e.body ?? e.outcome)).toEqual([
      "a1",
      "a2",
      "no_reply",
      "b",
    ]);
  });

  test("a reply inside the turn suppresses the outcome; a turn that consumed none of yours has none", async () => {
    const t1 = await turn(2, 6);
    await msg("user", "ask", 1, { turnId: t1 });
    await msg("agent", "answer", 4);
    const t2 = await turn(8, 9);
    await msg("user", "ask again", 7, { turnId: t2 });
    await turn(11, 12); // a cron turn: consumed nothing
    await msg("user", "hers", 7, { who: ann, turnId: t2 }); // another human's row in the same turn
    const p = await page();
    expect(bodies(p)).toEqual(["ask", "answer", "ask again", "no_reply"]);
    expect(bodies((await get("", ann)).json())).toEqual(["hers", "no_reply"]);
  });

  test("an open turn has no outcome yet", async () => {
    const id = randomUUID();
    await s.sql`insert into turns (id, agent_id, started_at) values (${id}, ${agentId}, ${at(2)})`;
    await msg("user", "hi", 1, { turnId: id });
    expect(bodies(await page())).toEqual(["hi"]);
  });

  /** The end-of-loop `reminder` notice, delivered to `turnId` (null: still queued). */
  async function reminder(min: number, turnId: string | null) {
    await s.sql`insert into messages (id, kind, notice, to_id, body, state, delivered_turn_id, created_at)
      values (${randomUUID()}, 'system', 'reminder', ${agentId}, 'reminder', 'delivered', ${turnId}, ${at(min)})`;
  }

  describe("the outcome is decided per loop (spec §4.5)", () => {
    test("a message unanswered at the loop's end shows working while the reminder loop runs", async () => {
      const t1 = await turn(2, 3);
      const ask = await msg("user", "ask", 1, { turnId: t1 });
      const rt = randomUUID();
      await s.sql`insert into turns (id, agent_id, started_at) values (${rt}, ${agentId}, ${at(4)})`;
      await reminder(3.5, rt);
      const p = await page();
      expect(bodies(p)).toEqual(["ask"]);
      expect(p.working).toMatchObject({ key: ask });
    });

    test("a reply in the reminder loop settles it as answered, with no 'finished without replying'", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "ask", 1, { turnId: t1 });
      const rt = await turn(4, 6);
      await reminder(3.5, rt);
      await msg("agent", "here you go", 5);
      const p = await page();
      expect(bodies(p)).toEqual(["ask", "here you go"]);
      expect(p.working).toBeNull();
    });

    test("no reply in the reminder loop settles it as no_reply", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "ask", 1, { turnId: t1 });
      const rt = await turn(4, 6);
      await reminder(3.5, rt);
      const p = await page();
      expect(bodies(p)).toEqual(["ask", "no_reply"]);
      expect(p.entries[1]).toMatchObject({ turnId: rt, endedAt: at(6).replace("Z", "000Z") });
      expect(p.working).toBeNull();
    });

    test("an undelivered reminder holds working while the agent is live", async () => {
      const t1 = await turn(2, 3);
      const ask = await msg("user", "ask", 1, { turnId: t1 });
      await reminder(3.5, null);
      const p = await page();
      expect(bodies(p)).toEqual(["ask"]);
      expect(p.working).toMatchObject({ key: ask });
    });

    test("an undelivered reminder on an archived agent leaves the no_reply standing", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "ask", 1, { turnId: t1 });
      await reminder(3.5, null);
      await s.sql`update agents set archived_at = now() where id = ${agentId}`;
      try {
        const p = await page();
        expect(bodies(p)).toEqual(["ask", "no_reply"]);
        expect(p.working).toBeNull();
      } finally {
        await s.sql`update agents set archived_at = null where id = ${agentId}`;
      }
    });

    test("a reminder from a later loop does not attach to an earlier turn", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "ask", 1, { turnId: t1 });
      await turn(5, 6); // loop 2: a schedule wake that did other work
      const rt = await turn(8, 9);
      await reminder(7, rt);
      const p = await page();
      expect(bodies(p)).toEqual(["ask", "no_reply"]);
      expect(p.entries[1]).toMatchObject({ turnId: t1 });
      // The same, still queued: no stale working line either.
      await s.sql`update messages set delivered_turn_id = null where notice = 'reminder'`;
      expect((await page()).working).toBeNull();
    });

    test("a later message from the user ends the search for the loop's reminder", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "ask", 1, { turnId: t1 });
      await msg("user", "again", 4);
      const rt = await turn(6, 8);
      await reminder(5, rt);
      const p = await page();
      expect(p.entries.find((e) => e.kind === "turn_outcome")).toMatchObject({ turnId: t1 });
    });

    test("a reminder-based outcome pages with the reminder turn's end", async () => {
      const t1 = await turn(2, 3);
      await msg("user", "m1", 1, { turnId: t1 });
      const rt = await turn(4, 6);
      await reminder(3.5, rt);
      await msg("user", "m2", 7);
      await msg("user", "m3", 8);
      const p1 = await page("?limit=2");
      expect(bodies(p1)).toEqual(["m2", "m3"]);
      const p2 = await page(`?limit=2&before=${p1.nextCursor}`);
      expect(bodies(p2)).toEqual(["m1", "no_reply"]);
    });
  });

  test("outcomes belong to the page their end time falls in", async () => {
    const t1 = await turn(2, 3);
    await msg("user", "m1", 1, { turnId: t1 });
    await msg("user", "m2", 4);
    await msg("user", "m3", 5);
    const p1 = await page("?limit=2");
    expect(bodies(p1)).toEqual(["m2", "m3"]);
    const p2 = await page(`?limit=2&before=${p1.nextCursor}`);
    expect(bodies(p2)).toEqual(["m1", "no_reply"]);
  });

  test("around=<id> returns 25 each side and a cursor to the newer entries", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 70; i++) ids.push(await msg("user", `m${i}`, i));
    const p = await page(`?around=${ids[34]}`);
    expect(p.entries).toHaveLength(51);
    expect(p.entries[0]?.body).toBe("m10");
    expect(p.entries[25]?.id).toBe(ids[34]);
    expect(p.entries.at(-1)?.body).toBe("m60");
    expect(p.nextCursor).not.toBeNull();
    expect(p.newerCursor).not.toBeNull();
    const older = await page(`?before=${p.nextCursor}&limit=50`);
    expect(older.entries.map((e) => e.body)).toEqual(
      Array.from({ length: 9 }, (_, i) => `m${i + 1}`),
    );
    const near = await page(`?around=${ids[69]}`);
    expect(near.newerCursor).toBeNull();
    expect(near.entries.at(-1)?.body).toBe("m70");
  });

  test("around a message that isn't in your thread is 404; before and around together are 400", async () => {
    const hers = await msg("user", "hers", 1, { who: ann });
    expect((await get(`?around=${hers}`)).statusCode).toBe(404);
    const mine = await msg("user", "mine", 2);
    expect((await get(`?around=${mine}&before=x`)).statusCode).toBe(400);
    expect((await get("?before=not-a-cursor")).statusCode).toBe(400);
  });

  describe("working", () => {
    test("is the runtime's fact: set from the batch write, gone once the turn closes with its outcome", async () => {
      const sent = await s.app.inject({
        method: "POST",
        url: "/api/messages",
        headers: { cookie: or.cookie },
        payload: { to: [s.seededRef("dev")], body: "please", urgent: false },
      });
      expect(sent.statusCode).toBeLessThan(300);
      const rt = await runtimeOf(s.app, "dev");
      const mid = (await s.sql`select id from messages where body = 'please'`)[0]?.id as string;
      const p = await page();
      expect(p.working).toMatchObject({ key: mid });
      expect(Number.isNaN(Date.parse(p.working?.since ?? ""))).toBe(false);
      expect((await get("", ann)).json().working).toBeNull();
      drv.last.emit(ev.session(), ev.turn(), ev.usage(), ev.end());
      await rt?.settled();
      const done = await page();
      expect(done.working).toBeNull();
      expect(done.entries.at(-1)).toMatchObject({ kind: "turn_outcome", key: mid });
    });

    test("is dropped when its key already has an outcome in the page", async () => {
      const t1 = await turn(2, 3);
      const mid = await msg("user", "ask", 1, { turnId: t1 });
      const rt = await runtimeOf(s.app, "dev");
      const spy = vi
        .spyOn(rt as NonNullable<typeof rt>, "workingFor")
        .mockReturnValue({ key: mid, since: at(1) });
      const p = await page();
      expect(p.working).toBeNull();
      expect(p.entries.at(-1)).toMatchObject({ kind: "turn_outcome", key: mid });
      spy.mockReturnValue({ key: "other", since: at(1) });
      expect((await page()).working).toMatchObject({ key: "other" });
      spy.mockRestore();
    });
  });

  test("a limit of 0 or 101 is a 400", async () => {
    for (const limit of ["0", "101"]) {
      const r = await get(`?limit=${limit}`);
      expect(r.statusCode, limit).toBe(400);
      expect(r.json().error.code).toBe("validation_error");
    }
  });

  test("a human session only: no auth and an agent token are 401; an unknown agent is 404", async () => {
    expect((await get("", null)).statusCode).toBe(401);
    const { token } = s.app.agentTokens.mint(agentId);
    const r = await s.app.inject({
      method: "GET",
      url: `/api/agents/${await s.refOf("dev")}/chat`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.statusCode).toBe(401);
    const none = await get("", or, "nobody");
    expect(none.statusCode).toBe(404);
    expect(none.json().error.code).toBe("agent_not_found");
  });
  // Spec §8: the starter rows' variant, derived from state on the Chief of Staff's first page.
  describe("starters", () => {
    /** Or's Chief of Staff (one per owner), and another human's, whom Or can't see. */
    let mine: { id: string; handle: string };
    beforeAll(async () => {
      mine = await chief(or);
      await chief((await s.signUpUser({ handle: "bea" })).user);
    });
    async function chief(owner: { id: string }) {
      const c = await s.seedAgent({
        handle: `cos-${randomUUID().slice(0, 6)}`,
        reportsTo: owner.id,
      });
      await s.sql`update agents set chief_of_staff = true where id = ${c.id}`;
      return c;
    }
    async function say(from: string, to: string, body: string, min: number) {
      await s.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, created_at)
        values (${randomUUID()}, 'message', ${from}, ${to}, ${[to]}, ${body}, 'delivered', ${at(min)})`;
    }
    const starters = async (handle: string, who: { cookie: string } = or) => {
      const r = await get("", who, handle);
      expect(r.statusCode).toBe(200);
      return (r.json() as { starters?: string }).starters;
    };
    /** Runs `fn` while `dev` and `ops` are archived: the owner sees no agent but their own Chief of Staff. */
    async function alone(fn: () => Promise<void>) {
      await s.sql`update agents set archived_at = now() where id in (${agentId}, ${opsId})`;
      try {
        await fn();
      } finally {
        await s.sql`update agents set archived_at = null where id in (${agentId}, ${opsId})`;
      }
    }

    /** Puts `dev` and `ops` at `min` in this test's hour: the welcome counts only agents made before it. */
    const madeAt = (min: number) =>
      s.sql`update agents set created_at = ${at(min)} where id in (${agentId}, ${opsId})`;

    test("a Chief of Staff's first page says starters 'first' while only the welcome exists, and nothing after a message", async () => {
      // Every agent predates the welcome: both Chiefs of Staff (Or's own and Bea's) never count, dev and ops are archived.
      await s.sql`update agents set created_at = ${at(-1)} where chief_of_staff`;
      await madeAt(-1);
      await say(mine.id, or.id, "Hi, I'm your Chief of Staff.", 0);
      await alone(async () => {
        expect(await starters(mine.handle)).toBe("first");
        await say(or.id, mine.id, "Build my team", 1);
        expect(await starters(mine.handle)).toBeUndefined();
      });
    });

    test("an owner who could see another agent when the welcome was written gets starters 'invited'; a second message from it ends them too", async () => {
      await madeAt(-1);
      await say(mine.id, or.id, "Hi, I'm your Chief of Staff. There are 2 agents here already.", 0);
      expect(await starters(mine.handle)).toBe("invited");
      await say(mine.id, or.id, "Anything I can do?", 1);
      expect(await starters(mine.handle)).toBeUndefined();
    });

    test("agents made after the welcome don't change its starters: still 'first' under a first-human welcome", async () => {
      await say(
        mine.id,
        or.id,
        "Hi, I'm your Chief of Staff. I set up and run the rest of your team.",
        0,
      );
      await madeAt(1);
      expect(await starters(mine.handle)).toBe("first");
    });

    test("no starters for an empty thread, a plain agent's thread, or another human", async () => {
      // No welcome (nothing in the thread) is not "only the welcome".
      expect(await starters(mine.handle)).toBeUndefined();
      // A plain agent's thread holding one message from it, for a viewer who sees nothing else.
      await say(agentId, ann.id, "Hello", 0);
      await alone(async () => {
        expect(await starters("dev", ann)).toBeUndefined();
      });
      // Another human can't open it at all.
      expect((await get("", ann, mine.handle)).statusCode).toBe(404);
    });
  });

  // Spec §6.2: a Chief of Staff's action rows, placed by turn (the rule is `placeAction`'s).
  describe("action rows", () => {
    /** A `chat_action` row from the agent to `to` (the owner) at `min`, in turn `turnId`. */
    async function action(
      min: number,
      turnId: string | null,
      o: { subject?: string; subjectKind?: string; verb?: string; to?: { id: string } } = {},
    ) {
      const id = randomUUID();
      const payload = {
        verb: o.verb ?? "agent_created",
        subjectKind: o.subjectKind ?? "agent",
        subject: o.subject ?? refOf(opsId),
        effect: null,
        detail: null,
        failed: false,
        reason: null,
        turnId,
      };
      await s.sql`insert into messages (id, kind, notice, from_id, to_id, body, state, created_at, delivered_at, action)
        values (${id}, 'system', 'chat_action', ${agentId}, ${(o.to ?? or).id}, '', 'delivered', ${at(min)},
          ${at(min)}, ${JSON.stringify(payload)}::jsonb)`;
      return id;
    }
    async function openTurn(startMin: number) {
      const id = randomUUID();
      await s.sql`insert into turns (id, agent_id, started_at) values (${id}, ${agentId}, ${at(startMin)})`;
      return id;
    }
    type Placed = Entry & { subject?: string; subjectExists?: boolean };
    /** Each entry as one word: a message's body, an outcome, or `act:<id>` for an action row. */
    const shape = (p: { entries: Placed[] }, names: Record<string, string> = {}) =>
      p.entries.map((e) =>
        e.kind === "action" ? `act:${names[e.id ?? ""] ?? e.id}` : (e.body ?? e.outcome),
      );

    test("a chat_action row that no longer parses is skipped and the page still answers", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "make a project", 0, { turnId: t1 });
      await action(2, t1, { verb: "no_such_verb", subjectKind: "no_such_kind", subject: "old" });
      const kept = await action(3, t1);
      await msg("agent", "Done", 4);
      const p = await page();
      expect(shape(p, { [kept]: "kept" })).toEqual(["make a project", "Done", "act:kept"]);
    });

    test("a turn that creates two agents and then says 'Done' pages as 'Done' followed by the two action entries", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "make two agents", 0, { turnId: t1 });
      const a = await action(2, t1);
      const b = await action(3, t1, { verb: "agent_created", subject: refOf(agentId) });
      await msg("agent", "Done", 4);
      const p = await page();
      expect(shape(p, { [a]: "a", [b]: "b" })).toEqual([
        "make two agents",
        "Done",
        "act:a",
        "act:b",
      ]);
      expect(p.entries[2]).toEqual({
        kind: "action",
        id: a,
        turnId: t1,
        verb: "agent_created",
        subjectKind: "agent",
        subject: refOf(opsId),
        subjectExists: true,
        effect: null,
        detail: null,
        // A row stored before the handle snapshots reads as having none.
        handle: null,
        change: null,
        object: null,
        target: null,
        count: null,
        failed: false,
        reason: null,
        createdAt: at(2).replace("Z", "000Z"),
        // Placed just after "Done" (its instant), which the web cache sorts by.
        placedAt: at(4).replace("Z", "000Z"),
        rank: 1,
      });
      expect(p.entries[3]).toMatchObject({ id: b, placedAt: at(4).replace("Z", "000Z"), rank: 1 });
    });

    test("rows after the turn's last message sit before its turn outcome", async () => {
      const t1 = await turn(1, 10, { reason: "process_exited", isError: true });
      await msg("user", "make two agents", 0, { turnId: t1 });
      const a = await action(2, t1);
      const b = await action(3, t1);
      await msg("user", "later", 11);
      const p = await page();
      expect(shape(p, { [a]: "a", [b]: "b" })).toEqual([
        "make two agents",
        "act:a",
        "act:b",
        "error",
        "later",
      ]);
      // At the turn's end, ranked before the outcome (whose rank is 3).
      expect(p.entries[1]).toMatchObject({ placedAt: at(10).replace("Z", "000Z"), rank: 2 });
    });

    test("rows after the Chief of Staff's last message in a turn sit at that turn's end, before the next turn", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "go", 0, { turnId: t1 });
      await msg("agent", "On it", 2);
      const a = await action(3, t1);
      const t2 = await turn(12, 14);
      await msg("user", "next", 11, { turnId: t2 });
      await msg("agent", "Sure", 13);
      expect(shape(await page(), { [a]: "a" })).toEqual(["go", "On it", "act:a", "next", "Sure"]);
    });

    test("a row never attaches to a message from a later turn", async () => {
      const t1 = await turn(1, 4);
      await msg("user", "first", 0, { turnId: t1 });
      const a = await action(2, t1);
      const t2 = await turn(6, 9);
      await msg("user", "second", 5, { turnId: t2 });
      await msg("agent", "Hello", 7);
      expect(shape(await page(), { [a]: "a" })).toEqual([
        "first",
        "act:a",
        "no_reply",
        "second",
        "Hello",
      ]);
    });

    test("while the turn runs a row waits at the bottom, and its message, once sent, is put above it", async () => {
      const t1 = await openTurn(1);
      await msg("user", "go", 0, { turnId: t1 });
      const a = await action(2, t1);
      const running = await page();
      expect(shape(running, { [a]: "a" })).toEqual(["go", "act:a"]);
      // At the bottom: no instant yet.
      expect(running.entries[1]).toMatchObject({ placedAt: null, rank: 2 });
      await msg("agent", "Done", 3);
      const done = await page();
      expect(shape(done, { [a]: "a" })).toEqual(["go", "Done", "act:a"]);
      expect(done.entries[2]).toMatchObject({ placedAt: at(3).replace("Z", "000Z"), rank: 1 });
    });

    test("a row is on the page of the message it attaches to, else on the page holding its turn's end: none lost or doubled", async () => {
      const t1 = await turn(1, 20);
      await msg("user", "go", 0, { turnId: t1 });
      await msg("agent", "Starting", 2);
      const r1 = await action(3, t1);
      const r2 = await action(4, t1);
      await msg("agent", "Done", 5);
      const r3 = await action(6, t1);
      await msg("user", "next", 21);
      const names = { [r1]: "r1", [r2]: "r2", [r3]: "r3" };
      const pages: Array<Awaited<ReturnType<typeof page>>> = [await page("?limit=1")];
      for (let p = pages[0]; p?.nextCursor; ) {
        p = await page(`?limit=1&before=${p.nextCursor}`);
        pages.push(p);
      }
      expect(pages.map((p) => shape(p, names))).toEqual([
        ["next"],
        // r1 and r2 were made in the window of "Starting"'s page, but they travel with "Done".
        ["Done", "act:r1", "act:r2", "act:r3"],
        ["Starting"],
        ["go"],
      ]);
      const two = await page("?limit=2");
      expect(shape(two, names)).toEqual(["Done", "act:r1", "act:r2", "act:r3", "next"]);
      expect(shape(await page(`?limit=2&before=${two.nextCursor}`), names)).toEqual([
        "go",
        "Starting",
      ]);
    });

    test("a message stamped at the instant one turn ends and the next starts is the next turn's: no row attaches to it", async () => {
      const t1 = await turn(1, 5);
      await msg("user", "go", 0, { turnId: t1 });
      const a = await action(2, t1);
      const t2 = await turn(5, 9);
      await msg("user", "next", 4.5, { turnId: t2 });
      await msg("agent", "Hi", 5);
      const row = (await page()).entries.find((e) => e.id === a);
      // At t1's end (rank 2), not after "Hi" (rank 1).
      expect(row).toMatchObject({ placedAt: at(5).replace("Z", "000Z"), rank: 2 });
      // With no turn starting there, a message at the end instant is still the turn's own.
      await s.sql`update turns set started_at = ${at(5.5)} where id = ${t2}`;
      const own = (await page()).entries.find((e) => e.id === a);
      expect(own).toMatchObject({ placedAt: at(5).replace("Z", "000Z"), rank: 1 });
    });

    test("a row made at the instant a page's cursor sits on is on its message's page, not lost", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "go", 0, { turnId: t1 });
      const a = await action(3, t1);
      // Two messages at the row's instant: the cursor between their pages sits on that instant.
      const ids = [await msg("agent", "x", 3), await msg("agent", "y", 3)].sort();
      const word = (id: string) => (id === ids[0] ? "first" : "second");
      const names = { [a]: "a" };
      const pages: Array<Awaited<ReturnType<typeof page>>> = [await page("?limit=1")];
      for (let p = pages[0]; p?.nextCursor; ) {
        p = await page(`?limit=1&before=${p.nextCursor}`);
        pages.push(p);
      }
      const walked = pages
        .reverse()
        .flatMap((p) =>
          shape(p, names).map((w, i) =>
            w === "x" || w === "y" ? word(p.entries[i]?.id ?? "") : w,
          ),
        );
      // The row attaches to the first message at its instant (the older page's), once.
      expect(walked).toEqual(["go", "first", "act:a", "second"]);
    });

    test("an action on a deleted subject has subjectExists false", async () => {
      // A source is its repo, or its folder's name; a removed one is gone.
      const tag = randomUUID().slice(0, 8);
      const [repo, folder, removed] = [`acme/kit-${tag}`, `skills-${tag}`, `old-${tag}`];
      for (const [kind, path, r, deleted] of [
        ["github", null, repo, null],
        ["folder", `/srv/x/${folder}`, null, null],
        ["folder", `/srv/x/${removed}`, null, at(0)],
      ] as const)
        await s.sql`insert into skill_sources (kind, path, repo, subpath, branch, commit, skills, state, started_at,
            added_by_id, added_at, deleted_at)
          values (${kind}, ${path}, ${r}, ${r ? "" : null}, ${r ? "main" : null}, ${r ? "a".repeat(40) : null},
            ${JSON.stringify(["s"])}::jsonb, 'ready', now(), ${or.id}, now(), ${deleted})`;
      const credential = `cred-${tag}`;
      await s.sql`insert into credentials (id, name, harness, kind, value_enc)
        values (${randomUUID()}, ${credential}, 'claude', 'api_key', ${Buffer.from("x")})`;
      const hidden = await s.seedAgent({
        handle: `ann-cos-${randomUUID().slice(0, 6)}`,
        reportsTo: ann.id,
      });
      await s.sql`update agents set chief_of_staff = true where id = ${hidden.id}`;
      const t1 = await turn(1, 10);
      await msg("user", "go", 0, { turnId: t1 });
      const rows = {
        live: await action(2, t1),
        gone: await action(2.1, t1, { subject: UNKNOWN_REF }),
        hidden: await action(2.2, t1, { subject: hidden.ref }),
        task: await action(2.4, t1, {
          verb: "task_created",
          subjectKind: "task",
          subject: "T-999999",
        }),
        settings: await action(2.5, t1, {
          verb: "settings_changed",
          subjectKind: "settings",
          subject: "team",
        }),
        // The settings always exist, whatever the row names them.
        settingsUnnamed: await action(2.55, t1, {
          verb: "settings_changed",
          subjectKind: "settings",
          subject: "",
        }),
        credential: await action(2.56, t1, {
          verb: "credential_assigned",
          subjectKind: "credential",
          subject: credential,
        }),
        removedCredential: await action(2.57, t1, {
          verb: "credential_removed",
          subjectKind: "credential",
          subject: `gone-${tag}`,
        }),
        failedCreate: await action(2.6, t1, { subject: "made-up-handle" }),
        repo: await action(2.7, t1, { verb: "source_added", subjectKind: "source", subject: repo }),
        folder: await action(2.8, t1, {
          verb: "source_added",
          subjectKind: "source",
          subject: folder,
        }),
        removedSource: await action(2.9, t1, {
          verb: "source_added",
          subjectKind: "source",
          subject: removed,
        }),
      };
      const exists = async () => {
        const p = (await page()) as unknown as { entries: Placed[] };
        return Object.fromEntries(
          Object.entries(rows).map(([k, id]) => [
            k,
            p.entries.find((e) => e.id === id)?.subjectExists,
          ]),
        );
      };
      expect(await exists()).toEqual({
        live: true,
        gone: false,
        // Another human's Chief of Staff is gone as far as this owner can see.
        hidden: false,
        task: false,
        settings: true,
        settingsUnnamed: true,
        credential: true,
        removedCredential: false,
        failedCreate: false,
        repo: true,
        folder: true,
        removedSource: false,
      });
      await s.sql`delete from credentials where name = ${credential}`;
      expect((await exists()).credential).toBe(false);
    });

    test("an old project row whose subject is no project of today's reads as gone", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "go", 0, { turnId: t1 });
      // Projects are found by name: an id or a made-up key matches none, and breaks no query.
      const byId = await action(2, t1, {
        verb: "project_created",
        subjectKind: "project",
        subject: randomUUID(),
      });
      const byKey = await action(3, t1, {
        verb: "project_updated",
        subjectKind: "project",
        subject: "P-7/old key",
      });
      const p = (await page()) as unknown as { entries: Placed[] };
      expect([byId, byKey].map((id) => p.entries.find((e) => e.id === id)?.subjectExists)).toEqual([
        false,
        false,
      ]);
    });

    test("another human's chat never holds the owner's action rows", async () => {
      const t1 = await turn(1, 10);
      await msg("user", "mine", 0, { turnId: t1 });
      await msg("user", "hers", 0.5, { who: ann });
      await action(2, t1);
      expect((await page()).entries.filter((e) => e.kind === "action")).toHaveLength(1);
      const hers = (await get("", ann)).json() as { entries: Entry[] };
      expect(hers.entries.map((e) => e.kind)).toEqual(["message"]);
    });
  });

  // Chief of Staff spec §9.3: the requests between that human and that agent, merged by time; the resolved block is
  // the only history entry, and never a secret's value.
  describe("form requests", () => {
    beforeEach(async () => {
      await s.sql`delete from form_requests`;
      await s.sql`delete from secrets`;
    });
    const FIELDS = [
      { name: "region", label: "Region", type: "text", required: true, default: "eu" },
      { name: "tier", label: "Tier", type: "choice", required: true, options: ["a", "b"] },
      { name: "GH_TOKEN", label: "GitHub token", type: "secret", required: true },
      { name: "NPM_TOKEN", label: "npm token", type: "secret", required: false },
      { name: "note", label: "Note", type: "text", required: false },
    ];
    /** A request from the agent to `who` at `min`, with its `form_requested` notice as the tool writes it. */
    async function request(
      min: number,
      o: { who?: { id: string }; state?: string; answers?: unknown } = {},
    ) {
      const id = randomUUID();
      const who = o.who ?? or;
      const state = o.state ?? "open";
      await s.sql`insert into form_requests (id, agent_id, user_id, title, reason, fields, state, answers,
          created_at, resolved_at)
        values (${id}, ${agentId}, ${who.id}, 'Release setup', 'To ship.', ${JSON.stringify(FIELDS)}::jsonb, ${state},
          ${o.answers === undefined ? null : JSON.stringify(o.answers)}::jsonb, ${at(min)},
          ${state === "open" ? null : at(min + 1)})`;
      const mid = randomUUID();
      await s.sql`insert into messages (id, kind, notice, from_id, subject_agent_id, to_id, body, state,
          created_at, delivered_at, form_request_id)
        values (${mid}, 'system', 'form_requested', ${agentId}, ${agentId}, ${who.id}, 'asked', 'delivered',
          ${at(min)}, ${at(min)}, ${id})`;
      await s.sql`update form_requests set message_id = ${mid} where id = ${id}`;
      return id;
    }

    test("the chat page shows the request once, between the messages by time", async () => {
      await msg("user", "before", 1);
      const id = await request(2);
      await msg("agent", "after", 3);
      const p = await page();
      expect(p.entries.map((e) => (e.kind === "form_request" ? `form:${e.id}` : e.body))).toEqual([
        "before",
        `form:${id}`,
        "after",
      ]);
      expect(p.entries[1]).toEqual({
        kind: "form_request",
        requestKind: "form",
        id,
        capability: null,
        outcome: null,
        blocker: null,
        title: "Release setup",
        reason: "To ship.",
        fields: FIELDS,
        // Its 24 hours are long past by the database's clock: before any sweep it reads expired (spec §9.7).
        state: "expired",
        answers: null,
        declineNote: null,
        resolvedBy: null,
        deleting: null,
        createdAt: at(2).replace("Z", "000Z"),
        resolvedAt: new Date(Date.parse(at(2)) + 24 * 60 * 60 * 1000)
          .toISOString()
          .replace("Z", "000Z"),
      });
    });

    test("an answered request lists text and choice answers, and a secret only as provided, with a picked secret's name", async () => {
      await s.sql`insert into secrets (id, key, display_name, value_enc)
        values ('s1', 'npm-token', 'Team npm', decode('00', 'hex'))`;
      const id = await request(1, {
        state: "answered",
        answers: {
          region: { value: "us" },
          tier: { value: "b" },
          GH_TOKEN: { mode: "new", secretKey: "gh-token" },
          NPM_TOKEN: { mode: "existing", secretKey: "npm-token" },
          note: null,
        },
      });
      const [e] = (await page()).entries as unknown as Record<string, unknown>[];
      expect(e).toMatchObject({
        kind: "form_request",
        id,
        state: "answered",
        resolvedAt: at(2).replace("Z", "000Z"),
        answers: {
          region: { value: "us" },
          tier: { value: "b" },
          GH_TOKEN: { provided: true },
          NPM_TOKEN: { provided: true, secretName: "Team npm" },
          note: null,
        },
      });
      expect(JSON.stringify(e)).not.toMatch(/gh-token|npm-token|secretKey|mode/);
    });

    test("another human's requests from the agent never show in your chat", async () => {
      await request(1, { who: ann });
      const mine = await request(2);
      expect((await page()).entries.map((e) => e.id)).toEqual([mine]);
      const hers = (await get("", ann)).json() as { entries: Entry[] };
      expect(hers.entries.map((e) => e.kind)).toEqual(["form_request"]);
      expect(hers.entries.map((e) => e.id)).not.toContain(mine);
    });

    test("a request sits on the page its time falls in", async () => {
      for (let i = 0; i < 4; i++) await msg("user", `m${i}`, i * 2);
      const id = await request(1);
      const newest = await page("?limit=2");
      expect(newest.entries.map((e) => e.kind)).toEqual(["message", "message"]);
      const older = await page(`?limit=2&before=${newest.nextCursor}`);
      expect(older.entries.map((e) => (e.kind === "form_request" ? e.id : e.body))).toEqual([
        "m0",
        id,
        "m1",
      ]);
    });
  });
  // Spec 3.1, 6.3: Start over leaves the messages with main; each conversation's Chat reads its own window of them.
  describe("Start over windows", () => {
    let n = 0;
    /** An ex-main of `parent` (default `dev`): an ended session that was main until minute `until`. */
    async function exMain(until: number, parent = agentId) {
      const row = await s.seedAgent({ handle: `ex-${++n}`, reportsTo: parent });
      await s.sql`update agents set kind = 'session', was_main_until = ${at(until)},
        archived_at = ${at(until)} where id = ${row.id}`;
      return { id: row.id, ref: refOf(row.id) || (await s.refOf(row.handle)) };
    }
    afterEach(async () => {
      await s.sql`update agents set chief_of_staff = false where chief_of_staff`;
      await s.sql`delete from agents where kind = 'session'`;
      await s.sql`delete from session_events where type = 'session_reset'`;
    });
    const chatOf = async (ref: string, who: { cookie: string } = or) =>
      s.app.inject({
        method: "GET",
        url: `/api/agents/${ref}/chat`,
        headers: { cookie: who.cookie },
      });
    const msgs = (p: { entries: Entry[] }) =>
      p.entries.filter((e) => e.kind === "message").map((e) => e.body);
    const texts = async (ref: string, who?: { cookie: string }) =>
      ((await chatOf(ref, who)).json() as { entries: Entry[] }).entries
        .filter((e) => e.kind === "message")
        .map((e) => e.body);

    test("after Start over, main's Chat starts empty and the ex-main's Chat shows the earlier messages, and the Inbox is unchanged", async () => {
      await msg("user", "before 1", 1);
      await msg("agent", "before 2", 2);
      const inbox = async () =>
        (
          await s.app.inject({ method: "GET", url: "/api/inbox", headers: { cookie: or.cookie } })
        ).json();
      const before = await inbox();
      expect(msgs(await page())).toEqual(["before 1", "before 2"]);
      const ex = await exMain(3);
      expect(msgs(await page())).toEqual([]);
      expect(await texts(ex.ref)).toEqual(["before 1", "before 2"]);
      await msg("user", "after", 4);
      expect(msgs(await page())).toEqual(["after"]);
      expect(await texts(ex.ref)).toEqual(["before 1", "before 2"]);
      expect(await inbox()).toEqual(before);
    });

    test("an earlier ex-main keeps its own window; a later one starts where it ended", async () => {
      await msg("user", "one", 1);
      const first = await exMain(2);
      await msg("user", "two", 3);
      const second = await exMain(4);
      await msg("user", "three", 5);
      expect(await texts(first.ref)).toEqual(["one"]);
      expect(await texts(second.ref)).toEqual(["two"]);
      expect(msgs(await page())).toEqual(["three"]);
    });

    test("after a restore, an ex-main's Chat shows the earlier messages then the new ones", async () => {
      await msg("user", "earlier", 1);
      const ex = await exMain(2);
      await msg("user", "main now", 3);
      // Restored: its own messages, to and from its own handle.
      await s.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, created_at)
        values (${randomUUID()}, 'message', ${or.id}, ${ex.id}, ${[ex.id]}, 'new question', 'delivered', ${at(6)}),
          (${randomUUID()}, 'message', ${ex.id}, ${or.id}, ${[or.id]}, 'new answer', 'delivered', ${at(7)})`;
      expect(await texts(ex.ref)).toEqual(["earlier", "new question", "new answer"]);
      expect(msgs(await page())).toEqual(["main now"]);
    });

    test("an ex-main's first message is the earliest to main inside its window", async () => {
      await msg("user", "one", 1);
      await msg("user", "one b", 1.5);
      const first = await exMain(2);
      await msg("user", "two", 3);
      const second = await exMain(4);
      const info = async (ref: string) =>
        (
          await s.app.inject({
            method: "GET",
            url: `/api/agents/${ref}/session-info`,
            headers: { cookie: or.cookie },
          })
        ).json();
      expect((await info(first.ref)).firstMessage.body).toBe("one");
      expect((await info(second.ref)).firstMessage.body).toBe("two");
      const empty = await exMain(5);
      expect((await info(empty.ref)).firstMessage).toBeNull();
    });

    /** Main's `session_reset` marker at `seq`, ending `ex` (the event the delivery rule compares against). */
    async function marker(ex: { ref: string }, seq: number) {
      await s.sql`insert into session_events (agent_id, seq, type, payload)
        values (${agentId}, ${seq}, 'session_reset', ${JSON.stringify({ type: "session_reset", by: "x", endedSession: ex.ref })}::jsonb)`;
    }
    const firstOf = async (ref: string) =>
      (
        (
          await s.app.inject({
            method: "GET",
            url: `/api/agents/${ref}/session-info`,
            headers: { cookie: or.cookie },
          })
        ).json() as { firstMessage: { body: string } | null }
      ).firstMessage?.body ?? null;

    test("a human message pending at Start over shows in main's Chat, not the ex-main's, and isn't the ex-main's first message", async () => {
      await msg("user", "delivered before", 1, { state: "delivered" });
      await msg("user", "pending at start over", 2, { state: "pending" });
      const ex = await exMain(3);
      await marker(ex, 10);
      expect(await texts(ex.ref)).toEqual(["delivered before"]);
      expect(msgs(await page())).toEqual(["pending at start over"]);
      expect(await firstOf(ex.ref)).toBe("delivered before");
      // Only the pending one: the ex-main has no first message.
      await s.sql`delete from messages where body = 'delivered before'`;
      expect(await firstOf(ex.ref)).toBeNull();
    });

    test("main's Chat opens with the Started over row (the starter's display name, the ex-main), above its messages", async () => {
      await msg("user", "before", 1);
      const ex = await exMain(2);
      await s.sql`update users set name = 'Or Levi' where id = ${or.id}`;
      await s.sql`insert into session_events (agent_id, seq, type, payload)
        values (${agentId}, 10, 'session_reset', ${JSON.stringify({ type: "session_reset", by: `<@${refOf(or.id)}>`, endedSession: ex.ref })}::jsonb)`;
      await msg("user", "after", 3);
      const row = (p: { entries: Entry[] }) =>
        p.entries.find((e) => (e as { verb?: string }).verb === "session_reset") as
          | undefined
          | (Entry & { subject: string; subjectExists: boolean; actor: unknown; detail: unknown });
      const main = await page();
      expect(main.entries.map((e) => e.kind)).toEqual(["action", "message"]);
      expect(row(main)).toMatchObject({
        subject: ex.ref,
        subjectExists: true,
        actor: { kind: "human", name: "Or Levi" },
        detail: null,
      });
      // With only the marker (no message yet) the row still shows, in place of an empty chat.
      await s.sql`delete from messages where body = 'after'`;
      expect((await page()).entries.map((e) => e.kind)).toEqual(["action"]);
      // An agent starter is its ref, not a name.
      await s.sql`update session_events set payload = ${JSON.stringify({ type: "session_reset", by: `<@${refOf(opsId)}>`, endedSession: ex.ref })}::jsonb where type = 'session_reset'`;
      expect(row(await page())).toMatchObject({
        actor: { kind: "agent" },
        detail: refOf(opsId),
      });
      // The ex-main's own window has no opening marker, and an older page (a cursor) never repeats it.
      expect(row((await chatOf(ex.ref)).json() as { entries: Entry[] })).toBeUndefined();
      await s.sql`delete from session_events where type = 'session_reset'`;
      expect(row(await page())).toBeUndefined();
    });

    test("after a second Start over, a message pending at the first stays in the window it was delivered in", async () => {
      await msg("user", "delivered before", 1, { state: "delivered" });
      const pending = await msg("user", "pending at start over 1", 2, { state: "pending" });
      const ex1 = await exMain(3);
      await marker(ex1, 10);
      // It is delivered in main's fresh first turn, past marker 1.
      await s.sql`update messages set state = 'delivered', delivered_event_seq = 11 where id = ${pending}`;
      await msg("user", "between", 3.5, { state: "delivered" });
      await s.sql`update messages set delivered_event_seq = 12 where body = 'between'`;
      // Start over 2: the first marker moves with main's events to the second ex-main; main gets marker 2.
      const ex2 = await exMain(5);
      await s.sql`update session_events set agent_id = ${ex2.id} where agent_id = ${agentId} and type = 'session_reset'`;
      await marker(ex2, 20);
      expect(await texts(ex1.ref)).toEqual(["delivered before"]);
      expect(await texts(ex2.ref)).toEqual(["pending at start over 1", "between"]);
      expect(msgs(await page())).toEqual([]);
      expect(await firstOf(ex1.ref)).toBe("delivered before");
      expect(await firstOf(ex2.ref)).toBe("pending at start over 1");
    });

    test("a message created before the boundary but delivered past the marker is main's", async () => {
      await msg("user", "old", 1);
      const late = await msg("user", "delivered in main's turn", 2);
      await s.sql`update messages set delivered_event_seq = 11 where id = ${late}`;
      const ex = await exMain(3);
      await marker(ex, 10);
      expect(await texts(ex.ref)).toEqual(["old"]);
      expect(msgs(await page())).toEqual(["delivered in main's turn"]);
    });

    test("the window compares at the database's microsecond precision", async () => {
      const ex = await exMain(3);
      await s.sql`update agents set was_main_until = ${at(3).replace("Z", "500Z")}::timestamptz where id = ${ex.id}`;
      for (const [body, t] of [
        ["before", "000"],
        ["same ms, after", "900"],
      ] as const)
        await s.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, created_at)
          values (${randomUUID()}, 'message', ${or.id}, ${agentId}, ${[agentId]}, ${body}, 'delivered',
            ${at(3).replace("Z", `${t}Z`)}::timestamptz)`;
      expect(await texts(ex.ref)).toEqual(["before"]);
      expect(msgs(await page())).toEqual(["same ms, after"]);
      expect(await firstOf(ex.ref)).toBe("before");
    });

    test("main's reminder after the boundary does not hold the ex-main's working line", async () => {
      const ex = await exMain(4);
      const t1 = randomUUID();
      await s.sql`insert into turns (id, agent_id, started_at, ended_at)
        values (${t1}, ${ex.id}, ${at(2)}, ${at(3)})`;
      await msg("user", "ask", 1, { turnId: t1 });
      const rt = randomUUID();
      await s.sql`insert into turns (id, agent_id, started_at) values (${rt}, ${agentId}, ${at(6)})`;
      await reminder(5, rt);
      const p = (await chatOf(ex.ref)).json() as { working: unknown; entries: Entry[] };
      expect(p.working).toBeNull();
      expect(p.entries.map((e) => e.kind)).toContain("turn_outcome");
    });

    test("a Chief of Staff's ex-main is 404 to anyone but its owner and listed nowhere", async () => {
      const chief = await s.seedAgent({ handle: "chiefy", reportsTo: or.id });
      await s.sql`update agents set chief_of_staff = true where id = ${chief.id}`;
      const ex = await exMain(2, chief.id);
      expect((await chatOf(ex.ref, or)).statusCode).toBe(200);
      expect((await chatOf(ex.ref, ann)).statusCode).toBe(404);
      const refs = async (who: { cookie: string }) =>
        JSON.stringify(
          (
            await s.app.inject({
              method: "GET",
              url: "/api/agents",
              headers: { cookie: who.cookie },
            })
          ).json(),
        );
      expect(await refs(ann)).not.toContain(ex.ref);
      await s.sql`update agents set chief_of_staff = false where id = ${chief.id}`;
      expect((await chatOf(ex.ref, ann)).statusCode).toBe(200);
    });
  });
});
