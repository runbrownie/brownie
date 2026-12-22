import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { schema } from "@brownie/db";
import type { AgentSummary, PrincipalsResponse } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { sendAs } from "../agents/testing/runtime-harness.ts";
import { factFor } from "../messaging/forwarder.ts";
import { agentActor } from "../principals/agent-actor.ts";
import { makeTestApp, runtimeOf, type signUp, TEST_ORIGIN } from "../test/helpers.ts";
import { A_HUMAN } from "../test/principals.ts";
import { agentConfigDir } from "../workspace/paths.ts";

/**
 * Vis rows 1-4, 24 and 25: the REST lists, the principal directory and the agent pages, as the Chief of Staff's owner
 * (who sees it) and as another human (to whom it is not found). One app, one set of people.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let cookies: { owner: string; "other human": string };
let cRef: string;
let bAgentRef: string;

/** A ref no agent has: what "not found" looks like for a truly missing agent. */
const MISSING_REF = "abcd2345";

beforeAll(async () => {
  t = await makeTestApp();
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const b = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  cookies = { owner: o.cookie, "other human": b.cookie };
  // C: a persistent agent of O that is a Chief of Staff.
  const c = await t.seedAgent({ handle: "or-chief-of-staff", reportsTo: o.user.id });
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
  cRef = c.ref;
  // The owner's avatar request finds a file (an absent one is 404 for anyone).
  writeFileSync(path.join(agentConfigDir(t.brownieHome, cRef), "avatar.svg"), "<svg/>");
  const bAgent = await t.seedAgent({ handle: "bea-dev", reportsTo: b.user.id });
  bAgentRef = bAgent.ref;
});
afterAll(async () => t.close());

const as = (
  who: keyof typeof cookies,
  method: string,
  url: string,
  extra: { payload?: unknown; headers?: Record<string, string> } = {},
) =>
  t.app.inject({
    method: method as "GET",
    url,
    ...extra,
    headers: { cookie: cookies[who], origin: TEST_ORIGIN, ...extra.headers },
  } as never);

const idOfRef = async (ref: string) => {
  const [row] = await t.db
    .select({ id: schema.principals.id })
    .from(schema.principals)
    .where(eq(schema.principals.ref, ref));
  if (!row) throw new Error(`no principal ${ref}`);
  return row.id;
};

const viewers = [
  ["owner", true],
  ["other human", false],
] as const;

describe("row 1 and 25: GET /api/agents", () => {
  test.each(viewers)("%s: the Chief of Staff is listed: %s", async (who, sees) => {
    const res = await as(who, "GET", "/api/agents");
    expect(res.statusCode).toBe(200);
    const handles = (res.json() as { agents: AgentSummary[] }).agents.map((a) => a.handle);
    expect(handles.includes("or-chief-of-staff")).toBe(sees);
    expect(handles).toContain("bea-dev");
  });

  test.each(viewers)(
    "%s: an agent the Chief of Staff spawned names its manager: %s",
    async (who, sees) => {
      const child = await t.seedAgent({ handle: `c-child-${who.replace(" ", "-")}` });
      await t.db
        .update(schema.agents)
        .set({ kind: "ephemeral", reportsTo: await idOfRef(cRef) })
        .where(eq(schema.agents.id, child.id));
      const res = await as(who, "GET", "/api/agents");
      const row = (res.json() as { agents: AgentSummary[] }).agents.find(
        (a) => a.handle === child.handle,
      );
      expect(row).toBeDefined();
      expect(JSON.stringify(row).includes("or-chief-of-staff")).toBe(sees);
    },
  );

  test.each(viewers)(
    "%s: an agent the Chief of Staff terminated shows its terminator: %s",
    async (who, sees) => {
      const cId = await idOfRef(cRef);
      const victim = await t.seedAgent({ handle: `c-victim-${who.replace(" ", "-")}` });
      await t.db
        .update(schema.agents)
        .set({ kind: "ephemeral", terminatedAt: new Date(), terminatedBy: cId })
        .where(eq(schema.agents.id, victim.id));
      const res = await as(who, "GET", "/api/agents?ended=only");
      const row = (
        res.json() as { agents: (AgentSummary & { terminatedBy?: unknown })[] }
      ).agents.find((a) => a.handle === victim.handle);
      if (sees) expect(row?.terminatedBy).toMatchObject({ handle: "or-chief-of-staff" });
      else expect(row?.terminatedBy).toBeNull();
      expect(JSON.stringify(row).includes("or-chief-of-staff")).toBe(sees);
    },
  );
});

describe("row 2 and 25: GET /api/principals", () => {
  test.each(viewers)("%s: the Chief of Staff is in the directory: %s", async (who, sees) => {
    const res = await as(who, "GET", "/api/principals");
    const items = (res.json() as PrincipalsResponse).principals;
    expect(items.some((p) => p.ref === cRef)).toBe(sees);
    expect(items.some((p) => p.ref === bAgentRef)).toBe(true);
  });
});

describe("row 3 and 25: GET /api/principals?refs=", () => {
  test.each([
    ["owner", { ownerLabelOnly: false }],
    ["other human", { ownerLabelOnly: true }],
  ] as const)("%s: the Chief of Staff by ref", async (who, { ownerLabelOnly }) => {
    const res = await as(who, "GET", `/api/principals?refs=${cRef}`);
    const [item, ...rest] = (res.json() as PrincipalsResponse).principals;
    expect(rest).toEqual([]);
    if (ownerLabelOnly)
      expect(item).toEqual({
        ref: cRef,
        kind: "agent",
        private: { ownerLabel: "Or's Chief of Staff" },
      });
    else expect(item).toMatchObject({ ref: cRef, kind: "agent", handle: "or-chief-of-staff" });
  });
});

/** The agent routes' methods and urls, read from a throwaway app so `test.each` can name each route in a failure. */
const agentRoutes = async () => {
  const probe = await makeTestApp();
  try {
    return (
      probe.app.routeTable
        // The viewport is a WebSocket upgrade: it answers to the socket rows (5 and 6), not to a REST call.
        .filter((r) => r.url.startsWith("/api/agents/:ref") && r.access !== "upgrade")
        .flatMap((r) =>
          [r.method]
            .flat()
            .filter((x) => x !== "HEAD")
            .map((method) => [method, r.url] as [string, string]),
        )
    );
  } finally {
    await probe.close();
  }
};
const routeList = await agentRoutes();

describe("row 4 and 25: every agent page and API", () => {
  const methodsOf = (m: string | string[]) => [m].flat().filter((x) => x !== "HEAD");
  /** A minimal valid request for a route: the body, query and headers its schema needs, or none. */
  function requestFor(
    method: string,
    url: string,
    ref: string,
  ): { url: string; payload?: unknown; headers?: Record<string, string> } {
    const path = url
      .replace(":ref", ref)
      .replace(":messageId", randomUUID())
      .replace(":id", randomUUID());
    if (method === "PUT" && url.endsWith("/files/file"))
      return {
        url: `${path}?path=a.txt&baseHash=none`,
        payload: "x",
        headers: { "content-type": "text/plain" },
      };
    if (method === "POST" && url.endsWith("/uploads"))
      return {
        url: path,
        payload: "x",
        headers: { "content-type": "application/octet-stream", "x-upload-name": "a.txt" },
      };
    const bodies: Record<string, object> = {
      "POST /api/agents/:ref/input": { text: "hi", clientMessageId: randomUUID() },
      "POST /api/agents/:ref/sessions": { brief: "look into it" },
      "PUT /api/agents/:ref/configure": {
        files: { "persona.md": { content: "# x\n", baseHash: "none" } },
      },
    };
    const body = bodies[`${method} ${url}`];
    if (method === "GET" || method === "DELETE") return { url: path };
    return { url: path, payload: body ?? {} };
  }

  const routes = () =>
    t.app.routeTable
      // The viewport is a WebSocket upgrade: it answers to the socket rows (5 and 6), not to a REST call.
      .filter((r) => r.url.startsWith("/api/agents/:ref") && r.access !== "upgrade")
      .flatMap((r) => methodsOf(r.method).map((method) => ({ method, url: r.url })));

  test("the table holds the agent pages, files and uploads routes", () => {
    const urls = routes().map((r) => r.url);
    for (const u of [
      "/api/agents/:ref",
      "/api/agents/:ref/files/list",
      "/api/agents/:ref/uploads",
      "/api/agents/:ref/uploads/:id",
      "/api/agents/:ref/usage",
      "/api/agents/:ref/avatar.svg",
    ])
      expect(urls).toContain(u);
  });

  test.each(routeList)("another human: %s %s answers as for a missing ref", async (method, url) => {
    const label = `${method} ${url}`;
    const send = (ref: string) => {
      const { url: u, ...rest } = requestFor(method, url, ref);
      return as("other human", method, u, rest);
    };
    const hidden = await send(cRef);
    const missing = await send(MISSING_REF);
    expect([label, hidden.statusCode], label).toEqual([label, 404]);
    expect(hidden.json(), label).toMatchObject({ error: { code: "agent_not_found" } });
    expect([label, hidden.body]).toEqual([label, missing.body]);
  });

  test.each(routeList)(
    "the owner: %s %s does not answer 404 for the Chief of Staff",
    async (method, url) => {
      const { url: u, ...rest } = requestFor(method, url, cRef);
      const res = await as("owner", method, u, rest);
      // An upload id that doesn't exist is its own 404 (upload_not_found): the agent itself must be found.
      const code =
        res.statusCode === 404 ? (res.json() as { error: { code: string } }).error.code : "";
      expect([`${method} ${url}`, code]).toEqual([
        `${method} ${url}`,
        code === "upload_not_found" ? code : "",
      ]);
    },
  );
});

describe("row 24: POST /api/inbox/read-from/:ref", () => {
  test.each([
    ["owner", 200],
    ["other human", 404],
  ] as const)("%s: the Chief of Staff's ref gives %s", async (who, status) => {
    const res = await as(who, "POST", `/api/inbox/read-from/${cRef}`, {
      payload: { upTo: new Date().toISOString() },
    });
    expect(res.statusCode).toBe(status);
    if (status === 404) {
      const missing = await as(who, "POST", `/api/inbox/read-from/${MISSING_REF}`, {
        payload: { upTo: new Date().toISOString() },
      });
      expect(res.body).toBe(missing.body);
    }
  });
});

/**
 * Vis rows 5-7: the viewport, `/api/ws` subscribe and the frames that name a Chief of Staff, over real sockets. One app
 * of its own with a fake driver, so C's runtime has turns that change its status.
 */
describe("rows 5-7: viewport, subscribe and frames", () => {
  const driver = new FakeDriver();
  let w: Awaited<ReturnType<typeof makeTestApp>>;
  let wsBase: string;
  let wCookies: { owner: string; "other human": string };
  let owner: Awaited<ReturnType<typeof signUp>>;
  let other: Awaited<ReturnType<typeof signUp>>;
  let chiefRef: string;
  let chiefId: string;

  beforeAll(async () => {
    w = await makeTestApp({ harnesses: { claude: { driver } } });
    owner = await w.signUpUser({ handle: "or", name: "Or Levi" });
    other = await w.signUpUser({ handle: "bea", name: "Bea Stone" });
    wCookies = { owner: owner.cookie, "other human": other.cookie };
    // The Browser setting is on, so the only thing between B and the viewport is the visibility.
    const c = await w.seedAgent({
      handle: "or-chief-of-staff",
      reportsTo: owner.user.id,
      yaml: { browser: { enabled: true } },
    });
    await w.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
    chiefRef = c.ref;
    chiefId = c.id;
    await w.app.listen({ port: 0, host: "127.0.0.1" });
    wsBase = `ws://127.0.0.1:${(w.app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => w.close());

  type Frame = Record<string, unknown>;
  async function connect(who: keyof typeof wCookies) {
    const ws = new WebSocket(`${wsBase}/api/ws`, {
      headers: { cookie: wCookies[who], origin: TEST_ORIGIN },
    });
    const frames: Frame[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    const waitFor = (pred: (f: Frame) => boolean) =>
      vi.waitFor(() => expect(frames.some(pred)).toBe(true), { timeout: 5000 });
    return { ws, frames, waitFor };
  }
  const aboutC = (f: Frame) =>
    ["agent_status", "config_changed"].includes(String(f.type)) && f.agent === chiefRef;

  /** A viewport upgrade: resolves with the status of a refusal, or "open". */
  const openViewport = (who: keyof typeof wCookies, ref: string) =>
    new Promise<{ status: number | "open"; body: string }>((resolve) => {
      const ws = new WebSocket(`${wsBase}/api/agents/${ref}/viewport`, {
        headers: { cookie: wCookies[who], origin: TEST_ORIGIN },
      });
      ws.once("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (d) => {
          body += String(d);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      ws.once("open", () => {
        ws.close();
        resolve({ status: "open", body: "" });
      });
      ws.once("error", () => {});
    });

  test("row 5: another human's viewport open is 404, with the body of a missing ref", async () => {
    const hidden = await openViewport("other human", chiefRef);
    const missing = await openViewport("other human", MISSING_REF);
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(missing);
    // The owner is past the visibility check: whatever the browser does next, it isn't a 404.
    expect((await openViewport("owner", chiefRef)).status).not.toBe(404);
  });

  test.each([
    ["owner", true],
    ["other human", false],
  ] as const)("row 6: %s subscribes to the Chief of Staff: %s", async (who, sees) => {
    const c = await connect(who);
    c.ws.send(JSON.stringify({ type: "subscribe", agent: chiefRef, afterSeq: 0 }));
    if (sees) await c.waitFor((f) => f.type === "queue" && f.agent === chiefRef);
    else
      await c.waitFor(
        (f) =>
          f.type === "error" &&
          f.code === "agent_not_found" &&
          f.message === "No agent at this ref",
      );
    c.ws.send(JSON.stringify({ type: "ping" }));
    await c.waitFor((f) => f.type === "pong");
    expect(c.frames.some((f) => f.type === "queue")).toBe(sees);
    c.ws.close();
  });

  test("row 7: agent_status and config_changed for the Chief of Staff reach its owner's socket only", async () => {
    const o = await connect("owner");
    const b = await connect("other human");
    // C has a turn: its status changes.
    const rt = await w.app.runtimes.load(chiefId);
    await sendAs(w.app.store, rt, {
      fromUserId: owner.user.id,
      fromHandle: owner.user.handle,
      body: "hello",
      urgent: false,
    });
    driver.last.emit(ev.session(), ev.turn(), ev.text("a"), ev.usage(), ev.end());
    await rt?.settled();
    // And its config changes.
    const headers = { cookie: owner.cookie, origin: TEST_ORIGIN };
    const config = (
      await w.app.inject({ method: "GET", url: `/api/agents/${chiefRef}/config`, headers })
    ).json() as { files: Record<string, { content: string; hash: string | null }> };
    const saved = await w.app.inject({
      method: "PUT",
      url: `/api/agents/${chiefRef}/configure`,
      headers,
      payload: {
        files: {
          // Most of a Chief of Staff's config is built in: its model is one of the keys that change.
          "agent.yaml": {
            content: JSON.stringify({
              ...JSON.parse(config.files["agent.yaml"]?.content ?? "{}"),
              model: "sonnet",
            }),
            baseHash: config.files["agent.yaml"]?.hash ?? "none",
          },
        },
      },
    });
    expect(saved.statusCode).toBe(200);
    await o.waitFor((f) => f.type === "agent_status" && f.agent === chiefRef);
    await o.waitFor((f) => f.type === "config_changed" && f.agent === chiefRef);
    // A frame B does receive, published after all of C's: once it arrived, so had anything of C's.
    w.app.bus.publishAll({ type: "settings_changed" });
    await b.waitFor((f) => f.type === "settings_changed");
    await o.waitFor((f) => f.type === "settings_changed");
    expect(b.frames.filter(aboutC)).toEqual([]);
    expect(JSON.stringify(b.frames)).not.toContain(chiefRef);
    o.ws.close();
    b.ws.close();
  });

  const principalFramesFor = (frames: Frame[], ref: string) =>
    frames.filter(
      (f) => f.type === "principal_updated" && (f.principal as { ref: string }).ref === ref,
    );

  test("principal_updated: the Chief of Staff's full item goes to its owner only", async () => {
    const o = await connect("owner");
    const b = await connect("other human");
    await w.app.publishPrincipal(chiefId);
    w.app.bus.publishAll({ type: "settings_changed" });
    await o.waitFor((f) => f.type === "settings_changed");
    await b.waitFor((f) => f.type === "settings_changed");
    const [full] = principalFramesFor(o.frames, chiefRef);
    expect(full?.principal).toMatchObject({ ref: chiefRef, handle: "or-chief-of-staff" });
    expect(principalFramesFor(b.frames, chiefRef)).toEqual([]);
    expect(JSON.stringify(b.frames)).not.toContain("or-chief-of-staff");
    o.ws.close();
    b.ws.close();
  });

  test("principal_updated: an owner's rename also gives everyone the redacted Chief of Staff, and the owner keeps the full one last", async () => {
    const o = await connect("owner");
    const b = await connect("other human");
    await w.db
      .update(schema.users)
      .set({ name: "Orly Levi" })
      .where(eq(schema.users.id, owner.user.id));
    await w.app.publishPrincipal(owner.user.id);
    w.app.bus.publishAll({ type: "settings_changed" });
    await o.waitFor((f) => f.type === "settings_changed");
    await b.waitFor((f) => f.type === "settings_changed");
    expect(principalFramesFor(b.frames, owner.user.ref)).toHaveLength(1);
    const seen = principalFramesFor(b.frames, chiefRef).map((f) => f.principal);
    expect(seen).toEqual([
      { ref: chiefRef, kind: "agent", private: { ownerLabel: "Orly's Chief of Staff" } },
    ]);
    expect(JSON.stringify(b.frames)).not.toContain("or-chief-of-staff");
    const last = principalFramesFor(o.frames, chiefRef).at(-1)?.principal;
    expect(last).toMatchObject({ ref: chiefRef, handle: "or-chief-of-staff" });
    o.ws.close();
    b.ws.close();
  });
});

/**
 * Vis rows 20, 22 and 24b, and the notices about a Chief of Staff (the owner's alone). Row 21 is the supervisor's test and
 * row 23 is A1.8's. An app of its own with a fake driver: C has real turns, a real token and real failures.
 */
describe("rows 20, 22, 24b: holds, org toasts, the Inbox, and notices about the Chief of Staff", () => {
  const driver = new FakeDriver();
  let w: Awaited<ReturnType<typeof makeTestApp>>;
  let wsBase: string;
  let ck: { owner: string; "other human": string };
  let owner: Awaited<ReturnType<typeof signUp>>;
  let chiefRef: string;
  let chiefId: string;
  let chiefToken: string;
  let adaId: string;
  const N = 2;

  const get = (who: keyof typeof ck, url: string) =>
    w.app.inject({ method: "GET", url, headers: { cookie: ck[who] } });
  const inbox = async (who: keyof typeof ck, all = false) =>
    (await get(who, all ? "/api/inbox?all=true" : "/api/inbox")).json().items as {
      notice?: string;
      about?: unknown;
      from?: unknown;
      loopHold?: unknown;
      id: string;
    }[];
  const send = (from: string, to: string) =>
    w.app.router.send({ agentId: from }, [`@${to}`], "ping", false);

  beforeAll(async () => {
    w = await makeTestApp({ harnesses: { claude: { driver } } });
    owner = await w.signUpUser({ handle: "or", name: "Or Levi" });
    const other = await w.signUpUser({ handle: "bea", name: "Bea Stone" });
    ck = { owner: owner.cookie, "other human": other.cookie };
    await w.app.teamSettings.update({ loopGuardMessages: N }, owner.user.id, A_HUMAN);
    const c = await w.seedAgent({ handle: "or-chief-of-staff", reportsTo: owner.user.id });
    await w.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
    chiefRef = c.ref;
    chiefId = c.id;
    adaId = (await w.seedAgent({ handle: "ada-lh" })).id;
    // C's real token: a message wakes it, and its process starts with the token in its environment.
    await w.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: owner.cookie },
      payload: { to: [chiefRef], body: "hi" },
    });
    driver.last.emit(...ev.fullTurn("sess-c"));
    await (await runtimeOf(w.app, "or-chief-of-staff"))?.settled();
    chiefToken = driver.last.spec.env.BROWNIE_AGENT_TOKEN as string;
    await w.app.listen({ port: 0, host: "127.0.0.1" });
    wsBase = `ws://127.0.0.1:${(w.app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => w.close());

  test("row 20: a hold between the Chief of Staff and an agent is the owner's alone", async () => {
    // The agent can't name C (it is hidden from it): it answers with `reply`, to a message C sent it.
    const first = (await send(chiefId, "ada-lh")).results[0] as { id: string };
    const reply = () => w.app.router.reply({ agentId: adaId }, first.id, "pong");
    for (let i = 0; i < N; i++) {
      await send(chiefId, "ada-lh");
      await reply();
    }
    await reply();
    const tripped = (await send(chiefId, "ada-lh")).results[0];
    expect(tripped).toMatchObject({ status: "held" });

    const mine = (await inbox("owner")).find((i) => i.notice === "loop_held");
    expect(mine?.loopHold).toMatchObject({ resumedAt: null });
    const holdId = (mine?.loopHold as { id: string } | undefined)?.id ?? "";
    // B has no item, no unread, and its inbox names neither C's handle nor its ref.
    const theirs = await get("other human", "/api/inbox");
    expect(
      theirs.json().items.filter((i: { notice?: string }) => i.notice === "loop_held"),
    ).toEqual([]);
    expect(theirs.body).not.toContain("or-chief-of-staff");
    expect(theirs.body).not.toContain(chiefRef);
    const rows =
      await w.sql`select count(*)::int as n from inbox_items i join users u on u.id = i.user_id
      join messages m on m.id = i.message_id where m.loop_hold_id = ${holdId} and u.email <> ${owner.user.email}`;
    expect((rows[0] as { n: number }).n).toBe(0);
    // B can neither resume it nor tell it exists.
    const missing = await w.app.inject({
      method: "POST",
      url: "/api/loop-holds/no-such-hold/resume",
      headers: { cookie: ck["other human"], origin: TEST_ORIGIN },
    });
    const refused = await w.app.inject({
      method: "POST",
      url: `/api/loop-holds/${holdId}/resume`,
      headers: { cookie: ck["other human"], origin: TEST_ORIGIN },
    });
    expect(refused.statusCode).toBe(404);
    expect(refused.body).toBe(missing.body);
    const resumed = await w.app.inject({
      method: "POST",
      url: `/api/loop-holds/${holdId}/resume`,
      headers: { cookie: ck.owner, origin: TEST_ORIGIN },
    });
    expect(resumed.statusCode).toBe(200);
  });

  test("an error of the Chief of Staff reaches its owner only (Router.forward with the runtime's own body)", async () => {
    const before = (await inbox("owner")).length;
    // The runtime's own forwarding port (Router.forward) with the body it builds, the Chief's own error text quoted.
    const subject = `<@${chiefRef}>`;
    for (const fact of ["turn_failed", "errored", "crashed", "recovered"] as const)
      await w.app.router.forward({
        agentId: chiefId,
        fact,
        body: factFor(fact, subject, { text: "or-chief-of-staff could not reach its tool" }),
      });
    await vi.waitFor(async () =>
      expect((await inbox("owner")).some((i) => i.notice === "agent_errored")).toBe(true),
    );
    const errored = (await inbox("owner")).filter((i) => i.notice === "agent_errored");
    expect(errored.length).toBeGreaterThan(0);
    expect((await inbox("owner")).length).toBeGreaterThan(before);
    const theirs = await get("other human", "/api/inbox");
    expect(
      theirs.json().items.filter((i: { notice?: string }) => i.notice === "agent_errored"),
    ).toEqual([]);
    expect(theirs.body).not.toContain("or-chief-of-staff");
    // Nothing of C's was addressed to B at all, whatever the kind.
    const toB = await w.sql`select m.notice, m.subject_agent_id, m.from_id from inbox_items i
      join users u on u.id = i.user_id join messages m on m.id = i.message_id
      where u.email <> ${owner.user.email}`;
    expect(toB.filter((r) => r.subject_agent_id === chiefId || r.from_id === chiefId)).toEqual([]);
  });

  test("a handoff request the Chief of Staff made of another human, replaced by itself, never names its handle to that human", async () => {
    const [bea] = await w.sql`select id from users where email <> ${owner.user.email}`;
    const requestId = randomUUID();
    const now = new Date().toISOString();
    await w.sql`insert into handoff_requests (id, agent_id, user_id, reason, created_at, resolved_at, resolved_by, resolution)
      values (${requestId}, ${chiefId}, ${bea?.id}, 'stuck', ${now}, ${now}, ${chiefId}, 'replaced')`;
    await w.app.inbox.createHumanMessage({
      kind: "system",
      fromAgentId: chiefId,
      subjectAgentId: chiefId,
      notice: "handoff_requested",
      handoffRequestId: requestId,
      to: { userId: bea?.id as string },
      body: `<@${chiefRef}> asked you to take over its browser.`,
      urgent: false,
    });
    const item = (await inbox("other human", true)).find((i) => i.notice === "handoff_requested") as
      | { handoff?: { resolvedBy?: unknown } }
      | undefined;
    expect(item?.handoff).toMatchObject({ state: "replaced" });
    expect(item?.handoff?.resolvedBy).toBeUndefined();
    expect(JSON.stringify(item)).not.toContain("or-chief-of-staff");
  });

  test("row 22: an org_action by the Chief of Staff carries its ref, which resolves to the redacted principal", async () => {
    const frames: Record<string, unknown>[] = [];
    const ws = new WebSocket(`${wsBase}/api/ws`, {
      headers: { cookie: ck["other human"], origin: TEST_ORIGIN },
    });
    ws.on("message", (d) => frames.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    const target = await w.seedAgent({ handle: "org-target" });
    await w.app.agents.archive(target.ref, await agentActor(w.db, chiefId));
    await vi.waitFor(() => expect(frames.some((f) => f.type === "org_action")).toBe(true), {
      timeout: 5000,
    });
    ws.close();
    const frame = frames.find((f) => f.type === "org_action");
    expect(frame).toMatchObject({ action: "agent_archived", by: chiefRef, subject: target.ref });
    const res = await get("other human", `/api/principals?refs=${frame?.by}`);
    expect(res.json().principals).toEqual([
      { ref: chiefRef, kind: "agent", private: { ownerLabel: "Or's Chief of Staff" } },
    ]);
  });

  test("row 24b: the Chief of Staff's token gets no Inbox", async () => {
    const res = await w.app.inject({
      method: "GET",
      url: "/api/inbox",
      headers: { authorization: `Bearer ${chiefToken}` },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: "unauthorized", message: "Not signed in" } });
  });
});
