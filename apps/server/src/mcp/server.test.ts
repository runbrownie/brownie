import { type BackgroundTask, backgroundCounts } from "@brownie/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { EventStore } from "../agents/event-store.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { Neighborhood } from "../messaging/neighborhood.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, testRef } from "../test/principals.ts";
import { callerOf, callIdOf, createBrownieMcp } from "./server.ts";
import { listPeersTool } from "./tools/list-peers.ts";
import { sendMessageTool } from "./tools/send-message.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1','Or','or@x.io')`;
  await t.sql.unsafe(principalSql("u2", "human", "ana"));
  await t.sql`insert into users (id, name, email) values ('u2','Ana','ana@x.io')`;
  await t.sql.unsafe(principalSql("u3", "human", "gone"));
  await t.sql`insert into users (id, name, email, disabled_at) values ('u3','Gone','gone@x.io', now())`;
  await insertAgent(t.sql, { id: "lead", handle: "lead", displayName: "Lead" });
  await insertAgent(t.sql, { id: "dev", handle: "dev", displayName: "Dev", reportsTo: "lead" });
  await insertAgent(t.sql, { id: "ops", handle: "ops", displayName: "Ops" });
  await insertAgent(t.sql, { id: "side", handle: "side", displayName: "Side", reportsTo: "ops" });
});
afterAll(async () => t.close());

function rpc(method: string, params: unknown, id = 1) {
  return new Request("http://agent.local/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

test("list_peers returns each peer's mention, relation and status for the authenticated caller", async () => {
  const errors: Error[] = [];
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: (e) => errors.push(e),
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => [
      listPeersTool({
        neighborhood: new Neighborhood(t.db),
        viewer: SYSTEM,
        statusOf: () => "idle",
        backgroundOf: () => undefined,
      }),
    ],
  });
  const call = async (agentId: string, args: Record<string, unknown> = {}) => {
    const res = await mcp(rpc("tools/call", { name: "list_peers", arguments: args }), agentId);
    const raw = await res.text();
    const data = raw.startsWith("event:")
      ? (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)
      : raw;
    const json = JSON.parse(data) as { result: { content: { text: string }[] } };
    return JSON.parse(json.result.content[0]?.text ?? "null");
  };
  const dev = await call("dev");
  expect(dev).toEqual({
    peers: [
      {
        handle: "@lead",
        mention: `<@${testRef("lead")}|lead>`,
        kind: "agent",
        displayName: "Lead",
        description: "",
        relation: "manager",
        status: "idle",
      },
      { handle: "@ana", mention: `<@${testRef("u2")}|ana>`, kind: "human", name: "Ana" },
      { handle: "@or", mention: `<@${testRef("u1")}|or>`, kind: "human", name: "Or" },
    ],
  });
  const lead = await call("lead", { relation: "all" });
  expect(
    lead.peers.map((p: { handle: string; kind: string; relation?: string }) => [
      p.handle,
      p.kind,
      p.relation,
    ]),
  ).toEqual([
    ["@ops", "agent", "peer"],
    ["@dev", "agent", "report"],
    ["@side", "agent", "other"],
    ["@ana", "human", undefined],
    ["@or", "human", undefined],
  ]);
  const hood = await call("lead");
  expect(hood.peers.some((p: { relation?: string }) => p.relation === "other")).toBe(false);
  expect(errors).toEqual([]);
});

test("a peer waiting on a shell and a monitor shows its counts, never the command", async () => {
  const tasks: BackgroundTask[] = [
    {
      taskId: "b1",
      kind: "shell",
      description: "clear",
      startedAt: "2026-11-30T00:00:00.000Z",
      command: "rm -rf /tmp/secret",
    },
    {
      taskId: "m1",
      kind: "monitor",
      description: "watch",
      startedAt: "2026-11-30T00:00:00.000Z",
      command: "tail -f /tmp/log",
    },
  ];
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: () => {},
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => [
      listPeersTool({
        neighborhood: new Neighborhood(t.db),
        viewer: SYSTEM,
        statusOf: (a) => (a.id === "lead" ? "waiting" : "idle"),
        backgroundOf: (a) => (a.id === "lead" ? backgroundCounts(tasks) : undefined),
      }),
    ],
  });
  const res = await mcp(rpc("tools/call", { name: "list_peers", arguments: {} }), "dev");
  const raw = await res.text();
  const data = raw.startsWith("event:")
    ? (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)
    : raw;
  const json = JSON.parse(data) as { result: { content: { text: string }[] } };
  const text = json.result.content[0]?.text ?? "";
  expect(text).not.toContain("rm -rf");
  expect(text).not.toContain("tail -f");
  const lead = (JSON.parse(text).peers as { handle: string }[]).find((p) => p.handle === "@lead");
  expect(lead).toMatchObject({ status: "waiting", background: "1 shell, 1 monitor" });
});

test("an idle peer kept only by crons has no background field", async () => {
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: () => {},
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => [
      listPeersTool({
        neighborhood: new Neighborhood(t.db),
        viewer: SYSTEM,
        statusOf: () => "idle",
        backgroundOf: () => undefined,
      }),
    ],
  });
  const res = await mcp(rpc("tools/call", { name: "list_peers", arguments: {} }), "dev");
  const raw = await res.text();
  const data = raw.startsWith("event:")
    ? (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)
    : raw;
  const json = JSON.parse(data) as { result: { content: { text: string }[] } };
  const lead = (
    JSON.parse(json.result.content[0]?.text ?? "null").peers as Record<string, unknown>[]
  ).find((p) => p.handle === "@lead");
  expect(lead).toMatchObject({ status: "idle" });
  expect(lead).not.toHaveProperty("background");
});

test("callerOf refuses a call without an authenticated agent", () => {
  expect(() => callerOf({})).toThrow("Brownie MCP called without an authenticated agent");
  expect(() => callerOf({ http: {} })).toThrow();
  expect(() => callerOf({ http: { authInfo: {} } })).toThrow();
  expect(callerOf({ http: { authInfo: { clientId: "dev" } } })).toBe("dev");
});

test("callIdOf keeps only a well-formed Claude tool-use id", () => {
  const of = (v: unknown) =>
    callIdOf({ mcpReq: { _meta: { "claudecode/toolUseId": v } } }, "claude");
  expect(of("toolu_01ABCxyz")).toBe("toolu_01ABCxyz");
  expect(of(undefined)).toBeNull();
  expect(of(42)).toBeNull();
  expect(of("toolu_")).toBeNull();
  expect(of("x<script>")).toBeNull();
  expect(of(`toolu_${"a".repeat(200)}`)).toBeNull();
});

test("callIdOf reads a Codex caller's _meta.callId (its mcpToolCall item id), and only for Codex", () => {
  // The `_meta` Codex 0.172.0 sent with a send_message call in the T-8 end-to-end run (ids kept, values scrubbed).
  const meta = {
    progressToken: 0,
    callId: "exec-a966a6e2-2d1b-4a12-9ac0-186fdeb0fda8",
    "x-codex-turn-metadata": {},
    threadId: "01a23233-3155-74a2-b152-974d51fc353c",
    sessionId: "01a23233-3155-74a2-b152-974d51fc353c",
    windowId: "01a23233-3155-74a2-b152-974d51fc353c:0",
    itemId: "ctc_0aa7d6771f02e7ec016b0ee8bd2a7087d284f2cd195433c9a4",
  };
  expect(callIdOf({ mcpReq: { _meta: meta } }, "codex")).toBe(meta.callId);
  // Each harness reads only its own key: a Claude caller never links by Codex's, nor the reverse.
  expect(callIdOf({ mcpReq: { _meta: meta } }, "claude")).toBeNull();
  expect(
    callIdOf({ mcpReq: { _meta: { "claudecode/toolUseId": "toolu_01ABC" } } }, "codex"),
  ).toBeNull();
  const of = (v: unknown) => callIdOf({ mcpReq: { _meta: { callId: v } } }, "codex");
  expect(of(undefined)).toBeNull();
  expect(of(7)).toBeNull();
  expect(of("")).toBeNull();
  expect(of("x<script>")).toBeNull();
  expect(of("a".repeat(121))).toBeNull();
  // No process, no harness: no link.
  expect(callIdOf({ mcpReq: { _meta: meta } }, undefined)).toBeNull();
});

test("callIdOf reads an Antigravity caller's _meta.callId, colon included", () => {
  const of = (v: unknown) => callIdOf({ mcpReq: { _meta: { callId: v } } }, "antigravity");
  expect(of("tool:call_01ABC-2")).toBe("tool:call_01ABC-2");
  expect(of("x<script>")).toBeNull();
  expect(of("a".repeat(201))).toBeNull();
  // A Codex caller's id never takes the colon.
  expect(callIdOf({ mcpReq: { _meta: { callId: "tool:call_01ABC-2" } } }, "codex")).toBeNull();
});

test("an agent id smuggled in the arguments is ignored: list_peers answers for the authenticated caller", async () => {
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: () => {},
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => [
      listPeersTool({
        neighborhood: new Neighborhood(t.db),
        viewer: SYSTEM,
        statusOf: () => "idle",
        backgroundOf: () => undefined,
      }),
    ],
  });
  const res = await mcp(
    rpc("tools/call", {
      name: "list_peers",
      arguments: { agentId: "lead", clientId: "lead", caller: "lead" },
    }),
    "dev",
  );
  const raw = await res.text();
  const data = raw.startsWith("event:")
    ? (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)
    : raw;
  const out = JSON.parse(
    (JSON.parse(data) as { result: { content: { text: string }[] } }).result.content[0]?.text ??
      "null",
  );
  // dev's view (its manager), not lead's (its report and peer)
  expect(
    out.peers
      .filter((p: { kind: string }) => p.kind === "agent")
      .map((p: { handle: string; relation: string }) => [p.handle, p.relation]),
  ).toEqual([["@lead", "manager"]]);
});

test("an unknown caller gets no server: the request fails and no tools are built", async () => {
  const errors: Error[] = [];
  let built = 0;
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: (e) => errors.push(e),
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => {
      built += 1;
      return [
        listPeersTool({
          neighborhood: new Neighborhood(t.db),
          viewer: SYSTEM,
          statusOf: () => "idle",
          backgroundOf: () => undefined,
        }),
      ];
    },
  });
  const res = await mcp(rpc("tools/list", {}), "nobody");
  expect(res.ok).toBe(false);
  expect(await res.text()).not.toContain("list_peers");
  expect(built).toBe(0);
  expect(errors.map((e) => e.message)).toContain("Brownie MCP request without a known caller");
});

async function callOf(
  tools: ReturnType<typeof listPeersTool>[],
  name: string,
  args: unknown,
  agentId = "dev",
) {
  const mcp = createBrownieMcp({
    version: "0.0.0",
    onerror: () => {},
    loadCaller: (id) => new EventStore(t.db).agentByIdSystem(id),
    tools: () => tools,
  });
  const res = await mcp(rpc("tools/call", { name, arguments: args }), agentId);
  const raw = await res.text();
  const data = raw.startsWith("event:")
    ? (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5)
    : raw;
  const json = JSON.parse(data) as { result: { content: { text: string }[] } };
  return JSON.parse(json.result.content[0]?.text ?? "");
}

test("list_peers shows a taken-over (paused) peer as 'paused (a human has its browser)', others unchanged", async () => {
  const out = await callOf(
    [
      listPeersTool({
        neighborhood: new Neighborhood(t.db),
        viewer: SYSTEM,
        statusOf: (a) => (a.id === "lead" ? "paused" : "idle"),
        backgroundOf: () => undefined,
      }),
    ],
    "list_peers",
    { relation: "all" },
  );
  const status = (h: string) => out.peers.find((p: { handle: string }) => p.handle === h)?.status;
  expect(status("@lead")).toBe("paused (a human has its browser)");
  expect(status("@ops")).toBe("idle");
});

test("send_message's recipient_status labels a paused recipient and leaves others unchanged", async () => {
  const router = {
    send: async () => ({
      warnings: [],
      results: [
        { to: "<@a|lead>", kind: "agent", status: "queued", id: "m1", recipient_status: "paused" },
        { to: "<@b|ops>", kind: "agent", status: "queued", id: "m1", recipient_status: "idle" },
        { to: "<@c|or>", kind: "human", status: "inbox", id: "m1" },
      ],
    }),
  } as never;
  const out = await callOf([sendMessageTool(router, undefined)], "send_message", {
    to: ["lead", "ops", "or"],
    body: "x",
  });
  expect(out.results.map((r: { recipient_status?: string }) => r.recipient_status)).toEqual([
    "paused (a human has its browser)",
    "idle",
    undefined,
  ]);
});

describe("list_peers filters", () => {
  beforeAll(async () => {
    await insertAgent(t.sql, { id: "boss", handle: "boss", displayName: "Boss" });
    await insertAgent(t.sql, { id: "a", handle: "a", displayName: "A", reportsTo: "boss" });
    await insertAgent(t.sql, { id: "b", handle: "b", displayName: "B", reportsTo: "a" });
    await insertAgent(t.sql, { id: "boss2", handle: "boss2", displayName: "Boss2" });
    await insertAgent(t.sql, { id: "e", handle: "e", displayName: "E", reportsTo: "boss2" });
    await insertAgent(t.sql, {
      id: "c",
      handle: "c",
      displayName: "C",
      reportsTo: "boss2",
      archived: true,
    });
  });
  const tools = () => [
    listPeersTool({
      neighborhood: new Neighborhood(t.db),
      viewer: SYSTEM,
      statusOf: (a) => (a.id === "e" ? "errored" : "idle"),
      backgroundOf: () => undefined,
    }),
  ];

  test("list_peers relation below lists reports and deeper agents each with its manager (a direct report's is the caller), and no humans", async () => {
    const out = await callOf(tools(), "list_peers", { relation: "below" }, "boss");
    expect(out.peers).toEqual([
      expect.objectContaining({
        handle: "@a",
        kind: "agent",
        relation: "report",
        manager: `<@${testRef("boss")}|boss>`,
      }),
      expect.objectContaining({
        handle: "@b",
        kind: "agent",
        relation: "below",
        manager: `<@${testRef("a")}|a>`,
      }),
    ]);
    expect(out.peers.some((p: { kind: string }) => p.kind === "human")).toBe(false);
  });

  test("list_peers shows a session with relation session, its name and its first message's first line; reports includes it; a session sees its siblings as session", async () => {
    await insertAgent(t.sql, { id: "bp", handle: "bp", displayName: "BP" });
    await insertAgent(t.sql, { id: "bpr", handle: "bpr", displayName: "BPR", reportsTo: "bp" });
    for (const [id, name] of [
      ["bp1", "pricing"],
      ["bp2", "launch"],
    ] as const) {
      await insertAgent(t.sql, {
        id,
        handle: `bp-${name}`,
        displayName: `BP · ${name}`,
        reportsTo: "bp",
        kind: "session",
        sessionName: name,
        ...(name === "pricing" ? { firstMessage: "Own pricing." } : {}),
      });
    }
    const row = (handle: string, relation: string) => expect.objectContaining({ handle, relation });
    const parent = await callOf(tools(), "list_peers", {}, "bp");
    expect(parent.peers).toContainEqual(
      expect.objectContaining({
        handle: "@bp-pricing",
        relation: "session",
        displayName: "BP · pricing",
        sessionName: "pricing",
        firstLine: "Own pricing.",
      }),
    );
    expect(parent.peers).toContainEqual(row("@bpr", "report"));
    const reports = await callOf(tools(), "list_peers", { relation: "reports" }, "bp");
    expect(reports.peers.map((p: { handle: string }) => p.handle).sort()).toEqual([
      "@bp-launch",
      "@bp-pricing",
      "@bpr",
    ]);
    const below = await callOf(tools(), "list_peers", { relation: "below" }, "bp");
    expect(below.peers).toContainEqual(row("@bp-launch", "session"));
    expect(below.peers).toContainEqual(row("@bpr", "report"));
    const mine = await callOf(tools(), "list_peers", {}, "bp1");
    expect(mine.peers).toContainEqual(row("@bp", "manager"));
    expect(mine.peers).toContainEqual(
      expect.objectContaining({ handle: "@bp-launch", relation: "session", sessionName: "launch" }),
    );
    expect(mine.peers).toContainEqual(row("@bpr", "peer"));
    const peers = await callOf(tools(), "list_peers", { relation: "peers" }, "bp1");
    expect(peers.peers.map((p: { handle: string }) => p.handle).sort()).toEqual([
      "@bp-launch",
      "@bpr",
    ]);
    const rep = await callOf(tools(), "list_peers", { relation: "reports" }, "bp1");
    expect(rep.peers).toEqual([]);
  });

  test("list_peers relation manager returns only the manager", async () => {
    const out = await callOf(tools(), "list_peers", { relation: "manager" }, "a");
    expect(out.peers.map((p: { handle: string }) => p.handle)).toEqual(["@boss"]);
  });

  test("list_peers never lists an ex-main, even when archived agents are asked for", async () => {
    await insertAgent(t.sql, { id: "xm", handle: "xm", displayName: "XM" });
    await insertAgent(t.sql, {
      id: "xm1",
      handle: "xm-old",
      reportsTo: "xm",
      kind: "session",
      archivedAt: new Date(),
    });
    await t.sql`update agents set was_main_until = archived_at where id = 'xm1'`;
    const all = await callOf(
      tools(),
      "list_peers",
      { status: ["archived"], relation: "reports" },
      "xm",
    );
    expect(all.peers).toEqual([]);
  });

  test("list_peers lists a restored ex-main of an ordinary agent again", async () => {
    await insertAgent(t.sql, { id: "xr", handle: "xr", displayName: "XR" });
    await insertAgent(t.sql, { id: "xr1", handle: "xr-old", reportsTo: "xr", kind: "session" });
    await t.sql`update agents set was_main_until = now() - interval '1 hour' where id = 'xr1'`;
    const rep = await callOf(tools(), "list_peers", { relation: "reports" }, "xr");
    expect(rep.peers.map((p: { handle: string }) => p.handle)).toEqual(["@xr-old"]);
  });

  test("list_peers status filters by status; archived agents only when asked", async () => {
    const handles = async (args: unknown) =>
      (await callOf(tools(), "list_peers", args, "boss2")).peers.map(
        (p: { handle: string }) => p.handle,
      );
    expect(await handles({ relation: "reports", status: ["errored"] })).toEqual(["@e"]);
    expect(await handles({ relation: "reports" })).toEqual(["@e"]);
    expect(await handles({ relation: "reports", status: ["archived"] })).toEqual(["@c"]);
  });

  test("list_peers relation all lists every agent and the humans; with no relation it lists the neighborhood", async () => {
    const all = await callOf(tools(), "list_peers", { relation: "all" }, "a");
    expect(all.peers).toContainEqual(
      expect.objectContaining({ handle: "@lead", relation: "other" }),
    );
    expect(all.peers.filter((p: { kind: string }) => p.kind === "human")).toHaveLength(2);
    const hood = await callOf(tools(), "list_peers", {}, "a");
    expect(
      hood.peers.map((p: { handle: string; relation?: string }) => [p.handle, p.relation]),
    ).toEqual([
      ["@boss", "manager"],
      ["@b", "report"],
      ["@ana", undefined],
      ["@or", undefined],
    ]);
    const peers = await callOf(tools(), "list_peers", { relation: "peers" }, "a");
    expect(peers.peers.every((p: { kind: string }) => p.kind === "agent")).toBe(true);
  });

  test("list_peers lists the humans only with no relation or relation all, and no status filter", async () => {
    const humansOf = async (args: unknown) =>
      (await callOf(tools(), "list_peers", args, "a")).peers
        .filter((p: { kind: string }) => p.kind === "human")
        .map((p: { handle: string }) => p.handle);
    const humans = await humansOf({ relation: "all" });
    expect(humans).toHaveLength(2);
    expect(await humansOf({})).toEqual(humans);
    expect(await humansOf({ status: ["errored"] })).toEqual([]);
    expect(await humansOf({ relation: "all", status: ["errored"] })).toEqual([]);
    expect(await humansOf({ relation: "peers", status: ["errored"] })).toEqual([]);
  });
});
