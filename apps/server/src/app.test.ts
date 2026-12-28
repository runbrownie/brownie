import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { ev, FakeDriver } from "./agents/testing/fake-driver.ts";
import { buildApp } from "./app.ts";
import { DriveError } from "./drive/client.ts";
import { DRIVE_ISSUER_MISMATCH } from "./drive/issuer.ts";
import { ADMIN_ONLY_ROOTS, accountFolder, agentFolder, EVERYONE } from "./drive/layout.ts";
import { createFakeDrive } from "./drive/testing/fake-drive.ts";
import { kitDoc, writeKitFiles } from "./kits/testing/kit-files.ts";
import { callTool, mcpCall } from "./mcp/testing/mcp-client.ts";
import { writeProfileFiles } from "./profiles/testing/profile-files.ts";
import { agentRowOf, makeTestApp, runtimeOf, signUp } from "./test/helpers.ts";

test("boot fails with the issuer message when the drive refuses the token", async () => {
  const drive = {
    ...createFakeDrive(),
    stat: async () => {
      throw new DriveError(401, "unauthorized", "The drive answered 401.");
    },
  };
  await expect(makeTestApp({ drive })).rejects.toThrow(DRIVE_ISSUER_MISMATCH);
});

test("boot fails on a drive server that is too old, before it changes anything there", async () => {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const root = { path: "/", name: "", kind: "dir", can_write: true };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/v1/openapi.json" ? { paths: {} } : root));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const driveUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const t = await makeTestApp();
  try {
    await expect(
      buildApp({ ...t.config, driveUrl }, { db: t.db, sql: t.sql, logger: false }),
    ).rejects.toThrow(`The drive server at ${driveUrl} is too old.`);
    expect(calls).toEqual(["GET /v1/stat?path=%2F", "GET /v1/openapi.json"]);
  } finally {
    await t.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("boot fails when the drive doesn't answer from the start, 10 seconds after it asked", async () => {
  const calls: string[] = [];
  const server = createServer((req) => void calls.push(`${req.method} ${req.url}`));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const driveUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const t = await makeTestApp();
  const wait = AbortSignal.timeout;
  const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => wait(50));
  try {
    await expect(
      buildApp({ ...t.config, driveUrl }, { db: t.db, sql: t.sql, logger: false }),
    ).rejects.toThrow(`Can't reach the drive at ${driveUrl}: The drive didn't answer in time.`);
    expect(limit.mock.calls).toEqual([[10_000]]);
    expect(calls).toEqual(["GET /v1/stat?path=%2F"]);
  } finally {
    limit.mockRestore();
    await t.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("boot writes the drive's ACLs: Everyone keeps history and the shared roots are admin only", async () => {
  const drive = createFakeDrive();
  const t = await makeTestApp({ drive });
  try {
    expect(drive.anchor(EVERYONE)).toBe("on");
    for (const root of ADMIN_ONLY_ROOTS) expect(drive.acl(root)).toEqual([]);
  } finally {
    await t.close();
  }
});

test.each([
  ["refuses it", new DriveError(500, "internal", "no"), true],
  ["doesn't answer", new DriveError(504, "timeout", "no answer"), false],
])("a ChatGPT account's list at boot: the drive %s", async (_, err, boots) => {
  const drive = createFakeDrive();
  const folder = accountFolder("acct");
  await drive.setAcl(folder, []);
  const { setAcl } = drive;
  drive.setAcl = async (at, entries) => {
    if (at === folder) throw err;
    return setAcl(at, entries);
  };
  const boot = makeTestApp({ drive });
  if (!boots) return expect(boot).rejects.toBe(err);
  await (await boot).close();
});

test("boot gives / and /agents empty lists, so only the server writes directly in them", async () => {
  const drive = createFakeDrive();
  const t = await makeTestApp({ drive });
  try {
    expect(drive.acl("/")).toEqual([]);
    expect(drive.acl("/agents")).toEqual([]);
  } finally {
    await t.close();
  }
});

test("boot goes on when the drive refuses an agent's folder, and logs it", async () => {
  const lines: string[] = [];
  const drive = createFakeDrive();
  const t = await makeTestApp({ drive, logStream: { write: (l) => void lines.push(l) } });
  try {
    const a = await t.seedAgent({ handle: "dev" });
    const b = await t.seedAgent({ handle: "other" });
    await drive.removeFolder(agentFolder(a.ref));
    await drive.write("/elsewhere/f", Buffer.from("f"));
    await drive.link(agentFolder(a.ref), "/elsewhere");
    await t.reopen();
    expect(drive.acl(agentFolder(a.ref))).toBeUndefined();
    expect(drive.acl(agentFolder(b.ref))).toBeDefined();
    expect(lines.filter((l) => l.includes("outside_folder") && l.includes(a.id))).toHaveLength(1);
  } finally {
    await t.close();
  }
});

test("the agent listener is up after buildApp, its port reaches the config, and close revokes tokens then closes it", async () => {
  const t = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  const port = t.app.agentListener.port;
  expect(port).toBeGreaterThan(0);
  expect(t.app.config.agentPort).toBe(port);
  const url = `http://127.0.0.1:${port}`;
  expect(await (await fetch(`${url}/api/status`)).json()).toEqual({
    version: expect.any(String),
    serverId: expect.any(String),
  });
  const { token } = t.app.agentTokens.mint("someone");
  await t.app.close();
  expect(t.app.agentTokens.verify(token)).toBeUndefined();
  await expect(fetch(`${url}/api/status`)).rejects.toThrow();
  await t.close();
});

/** Starts `handle` with a human message and an idle first turn; returns its live token. */
async function startIdle(
  t: Awaited<ReturnType<typeof makeTestApp>>,
  driver: FakeDriver,
  handle: string,
) {
  const { cookie } = await signUp(t.app, { handle: `h-${handle}` });
  await t.app.inject({
    method: "POST",
    url: `/api/messages`,
    headers: { cookie },
    payload: { to: [t.seededRef(handle)], body: "hi" },
  });
  const p = driver.startsOf(handle).at(-1);
  if (!p) throw new Error(`${handle} not started`);
  p.emit(...ev.fullTurn());
  await (await runtimeOf(t.app, handle))?.settled();
  return { proc: p, token: p.spec.env.BROWNIE_AGENT_TOKEN as string };
}

/** Every agent's tools: messaging (S6) and tasks (S8 §9). */
const BASE_TOOLS = [
  "comment_task",
  "create_task",
  "get_task",
  "list_peers",
  "list_projects",
  "list_tasks",
  "read_session",
  "reply",
  "request_access",
  "request_form",
  "request_handoff",
  "send_command",
  "send_message",
  "update_task",
];

/** S9 (Q12): persistent agents also list the schedule tools, and (B2 §7.1, on a harness with sessions) start_session
 *  with (B3 §8.1) archive_agent and unarchive_agent; a spawned agent never does. */
const PERSISTENT_TOOLS = [
  ...BASE_TOOLS,
  "archive_agent",
  "cancel_schedule",
  "list_schedules",
  "restart_agent",
  "schedule_message",
  "start_session",
  "unarchive_agent",
].sort();

test("tools per caller: spawner sees two more with the enum, others the messaging and task tools (spec §7.1, S8 §9)", async () => {
  const driver = new FakeDriver();
  const t = await makeTestApp({ harnesses: { claude: { driver } } });
  try {
    for (const [name, display] of [
      ["tech-lead", "Tech Lead"],
      ["developer", "Developer"],
    ]) {
      await writeProfileFiles(t.db, t.home, name as string, {
        "profile.yaml": `display_name: ${display}\ndescription: ${display}.\nharness: claude\nrunner: this-machine-host\n`,
        "AGENTS.md": `# ${display}\n`,
      });
    }
    await t.app.profiles.scan();
    await t.seedAgent({ handle: "lead", yaml: { may_spawn: ["tech-lead", "developer"] } });
    await t.seedAgent({ handle: "solo" });
    await t.seedAgent({ handle: "second", yaml: { may_spawn: ["developer"] } });
    const url = `http://127.0.0.1:${t.app.agentListener.port}`;
    const names = async (handle: string) => {
      const { token } = await startIdle(t, driver, handle);
      const r = await mcpCall(url, token, "tools/list", {});
      return r.json.result.tools as {
        name: string;
        inputSchema: { properties: Record<string, { enum?: string[] }> };
      }[];
    };
    const lead = await names("lead");
    expect(lead.map((x) => x.name).sort()).toEqual(
      [...PERSISTENT_TOOLS, "spawn_agent", "terminate_agent"].sort(),
    );
    expect(
      lead.find((x) => x.name === "spawn_agent")?.inputSchema.properties.profile?.enum,
    ).toEqual(["tech-lead", "developer"]);
    expect((await names("solo")).map((x) => x.name).sort()).toEqual(PERSISTENT_TOOLS);
    expect((await names("second")).map((x) => x.name).sort()).toEqual(
      [...PERSISTENT_TOOLS, "spawn_agent", "terminate_agent"].sort(),
    );
    // A spawned agent never spawns (depth one).
    const leadRow = await agentRowOf(t.app, "lead");
    const spawned = await t.app.spawner.spawn(
      leadRow?.id ?? "",
      { profile: "developer", suffix: "e1", description: "Builds it", prompt: "Build it" },
      null,
    );
    expect(spawned).toMatchObject({ ok: true, handle: expect.stringMatching(/^developer-e1-/) });
    const child = (spawned as { handle: string }).handle;
    // The brief wakes it: take that process's token once its first turn is over.
    await vi.waitFor(() => expect(driver.startsOf(child).length > 0).toBe(true));
    const p = driver.startsOf(child).at(-1);
    p?.emit(...ev.fullTurn());
    await (await runtimeOf(t.app, child))?.settled();
    const r = await mcpCall(url, p?.spec.env.BROWNIE_AGENT_TOKEN as string, "tools/list", {});
    expect((r.json.result.tools as { name: string }[]).map((x) => x.name).sort()).toEqual(
      BASE_TOOLS,
    );
  } finally {
    await t.close();
  }
});

test("a spawner's spawn_agent lists exactly its allowed profiles that exist and are valid; with none left it has only terminate_agent", async () => {
  const driver = new FakeDriver();
  const t = await makeTestApp({ harnesses: { claude: { driver } } });
  try {
    const profile = (name: string, yaml: string) =>
      writeProfileFiles(t.db, t.home, name, {
        "profile.yaml": yaml,
        "AGENTS.md": `# ${name}\n`,
      });
    await profile(
      "designer",
      "display_name: Designer\nharness: claude\nrunner: this-machine-host\ndescription: Designs UI flows and reviews visual changes.\nskills:\n  - frontend-design\n  - impeccable\n",
    );
    await profile(
      "reviewer",
      "display_name: Reviewer\nharness: claude\nrunner: this-machine-host\ndescription: Reviews PRs.\n",
    );
    // The designer's skills are installed host skills: a profile naming a missing one is invalid.
    for (const name of ["frontend-design", "impeccable"]) {
      const skill = path.join(t.hostSkillsDir, name);
      mkdirSync(skill, { recursive: true });
      writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);
    }
    await profile("broken", "harness: claude\ndisplay_name: [unclosed\n");
    // Not in anyone's allowlist: it must not appear.
    await profile(
      "other",
      "display_name: Other\nharness: claude\nrunner: this-machine-host\ndescription: Secret.\n",
    );
    await t.app.profiles.scan();
    await t.seedAgent({
      handle: "lead",
      yaml: { may_spawn: ["reviewer", "designer", "broken", "ghost"] },
    });
    await t.seedAgent({ handle: "stale", yaml: { may_spawn: ["broken", "ghost"] } });
    const url = `http://127.0.0.1:${t.app.agentListener.port}`;
    const tools = async (handle: string) => {
      const { token } = await startIdle(t, driver, handle);
      const r = await mcpCall(url, token, "tools/list", {});
      return r.json.result.tools as {
        name: string;
        description: string;
        inputSchema: { properties: Record<string, { enum?: string[] }> };
      }[];
    };
    const spawn = (await tools("lead")).find((x) => x.name === "spawn_agent");
    expect(spawn?.inputSchema.properties.profile?.enum).toEqual(["reviewer", "designer"]);
    expect(spawn?.description.split("\n\nYour profiles:\n")[1]).toBe(
      [
        "- designer (Claude Code): Designs UI flows and reviews visual changes. Skills: frontend-design, impeccable",
        "- reviewer (Claude Code): Reviews PRs.",
      ].join("\n"),
    );
    // Nothing it may spawn exists: no spawn_agent, but it can still end children it has.
    const names = (await tools("stale")).map((x) => x.name);
    expect(names).not.toContain("spawn_agent");
    expect(names).toContain("terminate_agent");
  } finally {
    await t.close();
  }
});

test("an agent token never reaches the logs, on the agent listener or the REST API", async () => {
  const lines: string[] = [];
  const driver = new FakeDriver();
  const t = await makeTestApp({
    harnesses: { claude: { driver } },
    logStream: { write: (l) => void lines.push(l) },
  });
  try {
    await t.seedAgent({ handle: "dev" });
    const { token } = await startIdle(t, driver, "dev");
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const url = `http://127.0.0.1:${t.app.agentListener.port}`;
    await callTool(url, token, "list_peers", {});
    await callTool(url, token, "send_message", { to: ["@h-dev"], body: "for the inbox" });
    await expect(callTool(url, `${token}x`, "list_peers", {})).rejects.toThrow("401");
    for (const route of ["/api/agents", "/api/inbox", "/api/messages/nope", "/api/projects"]) {
      const r = await t.app.inject({
        method: "GET",
        url: route,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(r.statusCode, route).toBe(401);
    }
    const out = lines.join("");
    expect(out).toContain('"url":"/mcp"'); // the listener's request lines are there
    expect(out).not.toContain(token);
  } finally {
    await t.close();
  }
});

test("boot creates the default kit's kit.yaml, and leaves an existing default as it is", async () => {
  const t = await makeTestApp();
  try {
    const yaml = async () => (await kitDoc(t.db, "default", "kit.yaml"))?.content;
    expect(await yaml()).toBe("description: Every agent carries this kit first.\n");
    await writeKitFiles(t.db, t.home, "default", { "kit.yaml": "description: [\n" });
    const next = await t.reopen();
    expect(await yaml()).toBe("description: [\n");
    expect(next.app.kits).toBeDefined();
  } finally {
    await t.close();
  }
});
