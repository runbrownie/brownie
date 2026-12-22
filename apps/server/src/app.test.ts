import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { ev, FakeDriver } from "./agents/testing/fake-driver.ts";
import { DriveError } from "./drive/client.ts";
import { DRIVE_ISSUER_MISMATCH } from "./drive/issuer.ts";
import { ADMIN_ONLY_ROOTS, TEAM } from "./drive/layout.ts";
import { createFakeDrive } from "./drive/testing/fake-drive.ts";
import { callTool, mcpCall } from "./mcp/testing/mcp-client.ts";
import { agentRowOf, makeTestApp, runtimeOf, signUp } from "./test/helpers.ts";

test("buildApp canonicalizes BROWNIE_HOME with realpath", async () => {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-link-")));
  mkdirSync(path.join(tmp, "real"));
  symlinkSync(path.join(tmp, "real"), path.join(tmp, "link"));
  const t = await makeTestApp({ env: { BROWNIE_HOME: path.join(tmp, "link") } });
  try {
    expect(t.app.config.brownieHome).toBe(realpathSync(path.join(tmp, "link")));
    expect(t.app.config.brownieHome).toBe(path.join(tmp, "real"));
  } finally {
    await t.close();
  }
});

test("boot fails with the issuer message when the drive refuses the token", async () => {
  const drive = {
    ...createFakeDrive(),
    stat: async () => {
      throw new DriveError(401, "unauthorized", "The drive answered 401.");
    },
  };
  await expect(makeTestApp({ drive })).rejects.toThrow(DRIVE_ISSUER_MISMATCH);
});

test("boot writes the drive's ACLs: /team keeps history and the shared roots are admin only", async () => {
  const drive = createFakeDrive();
  const t = await makeTestApp({ drive });
  try {
    expect(drive.anchor(TEAM)).toBe("on");
    for (const root of ADMIN_ONLY_ROOTS) expect(drive.acl(root)).toEqual([]);
  } finally {
    await t.close();
  }
});

test("the agent listener is up after buildApp, its port reaches the config, and close revokes tokens then closes it", async () => {
  const t = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  const port = t.app.agentListener.port;
  expect(port).toBeGreaterThan(0);
  expect(t.app.config.agentPort).toBe(port);
  expect(t.app.config.agentUrl).toBe(`http://host.docker.internal:${port}`);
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
      const dir = path.join(t.brownieHome, "profiles", name as string);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "profile.yaml"),
        `display_name: ${display}\ndescription: ${display}.\nharness: claude\nruntime: local\n`,
      );
      writeFileSync(path.join(dir, "AGENTS.md"), `# ${display}\n`);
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
    const profile = (name: string, yaml: string) => {
      const dir = path.join(t.brownieHome, "profiles", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "profile.yaml"), yaml);
      writeFileSync(path.join(dir, "AGENTS.md"), `# ${name}\n`);
    };
    profile(
      "designer",
      "display_name: Designer\nharness: claude\nruntime: local\ndescription: Designs UI flows and reviews visual changes.\nskills:\n  - frontend-design\n  - impeccable\n",
    );
    profile(
      "reviewer",
      "display_name: Reviewer\nharness: claude\nruntime: local\ndescription: Reviews PRs.\n",
    );
    // The designer's skills are installed host skills: a profile naming a missing one is invalid.
    for (const name of ["frontend-design", "impeccable"]) {
      const skill = path.join(t.hostSkillsDir, name);
      mkdirSync(skill, { recursive: true });
      writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);
    }
    profile("broken", "harness: claude\ndisplay_name: [unclosed\n");
    // Not in anyone's allowlist: it must not appear.
    profile(
      "other",
      "display_name: Other\nharness: claude\nruntime: local\ndescription: Secret.\n",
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
    for (const route of ["/api/agents", "/api/inbox", "/api/messages/nope"]) {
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

test("boot creates kits/default/kit.yaml, and leaves an existing default as it is", async () => {
  const t = await makeTestApp();
  try {
    const file = path.join(t.brownieHome, "kits", "default", "kit.yaml");
    expect(readFileSync(file, "utf8")).toBe("description: Every agent carries this kit first.\n");
    writeFileSync(file, "description: [\n");
    const next = await t.reopen();
    expect(readFileSync(file, "utf8")).toBe("description: [\n");
    expect(next.app.kits).toBeDefined();
  } finally {
    await t.close();
  }
});
