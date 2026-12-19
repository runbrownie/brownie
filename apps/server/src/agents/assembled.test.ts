import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { createFakeClaude, type FakeClaude } from "@brownie/harness/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import WebSocket from "ws";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { listenOrClose } from "../shutdown.ts";
import { agentRefOf, makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";
import { grantedNames } from "../test/secrets-line.ts";
import { agentWorkdir } from "../workspace/paths.ts";
import { TURN_CUT_OFF } from "./notices.ts";
import { agentDoc, docAt, setAgentDocs } from "./testing/config-agents.ts";

/**
 * A Host agent's `CLAUDE_CONFIG_DIR` as the start names it: these apps inject a fake drive, so nothing is mounted and
 * the drive root is `<BROWNIE_HOME>/drive/<ref>` (`HostIsolation.paths`).
 */
const configDirOf = (home: string, ref: string) =>
  path.join(home, "drive", ref, "agents", ref, ".claude-config");
/** The `CLAUDE.md` the start wrote for that config folder, read back from the app's fake drive. */
const generatedClaudeMd = (configDir: string) => {
  const home = configDir.slice(0, configDir.lastIndexOf("/drive/"));
  const file = `${configDir.slice(configDir.lastIndexOf("/agents/"))}/CLAUDE.md`;
  const body = driveOfHome(home).files().get(file);
  if (!body) throw new Error(`no ${file} on the drive`);
  return body.toString("utf8");
};

const fake = createFakeClaude({ scenario: "reply" });
let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
beforeAll(async () => {
  // no harness overrides: the real Claude driver, pointed at the fake executable
  t = await makeTestApp({ env: { BROWNIE_CLAUDE_BIN: fake.bin } });
  await t.seedAgent();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

// the driver probes `claude --version` first; the fake logs that as a start too
const sessionStarts = () =>
  fake.log().filter((e) => e.kind === "start" && !e.argv.includes("--version"));

const until = async (pred: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 250; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};

test("message API → envelope on stdin → persisted events with seq → WS frames, in order", async () => {
  await t.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (t.app.server.address() as AddressInfo).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
    headers: { cookie, origin: TEST_ORIGIN },
  });
  const seen: number[] = [];
  ws.on("message", (d) => {
    const f = JSON.parse(String(d));
    if (f.type === "session_event") seen.push(f.event.seq);
  });
  await new Promise((r) => ws.once("open", r));
  ws.send(
    JSON.stringify({ type: "subscribe", agent: await agentRefOf(t.app, "dev"), afterSeq: 0 }),
  );

  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [t.seededRef("dev")], body: "hello", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  await until(
    async () =>
      (
        await t.app.inject({
          method: "GET",
          url: `/api/agents/${await agentRefOf(t.app, "dev")}`,
          headers: { cookie },
        })
      ).json().agent.status === "idle",
  );

  const stdin = fake.log().filter((e) => e.kind === "stdin" && JSON.parse(e.line).type === "user");
  // The agent ended its turn without answering the human: the runtime sends the end-of-loop reminder.
  expect(stdin).toHaveLength(2);
  expect(JSON.parse(stdin[0]?.kind === "stdin" ? stdin[0].line : "{}").message.content).toMatch(
    /^<brownie-message from="<@[0-9a-z]{8}\|or>" from_kind="human" kind="message" to="<@[0-9a-z]{8}\|[a-z0-9-]+>" urgent="false" id="[0-9a-f-]+">\nhello\n<\/brownie-message>$/,
  );
  expect(JSON.parse(stdin[1]?.kind === "stdin" ? stdin[1].line : "{}").message.content).toContain(
    "Before you go idle:",
  );
  const start = sessionStarts()[0];
  expect(start?.kind === "start" && start.env.DATABASE_URL).toBeUndefined();
  expect(start?.kind === "start" && start.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("test-token");
  expect(start?.kind === "start" && start.env.CLAUDE_CONFIG_DIR).toBe(
    configDirOf(t.brownieHome, t.seededRef("dev")),
  );

  const page = (
    await t.app.inject({
      method: "GET",
      url: `/api/agents/${await agentRefOf(t.app, "dev")}/events`,
      headers: { cookie },
    })
  ).json();
  const types = page.events.map((e: { event: { type: string } }) => e.event.type);
  expect(types).toEqual([
    "process_started",
    "message_in",
    "session_started",
    "mcp_unavailable", // the fake Claude lists no Brownie MCP server
    "turn_started",
    "assistant_text",
    "usage",
    "turn_end",
    "message_in", // the end-of-loop reminder, and the turn that ends on it
    "turn_started",
    "usage",
    "turn_end",
  ]);
  await until(() => seen.length === 12);
  expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  ws.close();
});

test("server restart: graceful stop, then the next message resumes the same session", async () => {
  const before = (
    await t.app.inject({
      method: "GET",
      url: `/api/agents/${await agentRefOf(t.app, "dev")}/events`,
      headers: { cookie },
    })
  ).json();
  const sessionId = before.events.find(
    (e: { event: { type: string } }) => e.event.type === "session_started",
  ).event.sessionId;
  await t.app.close(); // runtimes.stopAll(): close stdin → fake exits 0
  expect(
    fake
      .log()
      .filter((e) => e.kind === "exit")
      .at(-1),
  ).toMatchObject({ code: 0 });

  const next = await t.reopen({ env: { BROWNIE_CLAUDE_BIN: fake.bin } });
  // the session cookie is still valid: sessions live in the same DB and the secret is the same
  const res = await next.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [t.seededRef("dev")], body: "again", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  await until(() => sessionStarts().length === 2);
  const start = sessionStarts().at(-1);
  expect(start?.kind === "start" && start.argv).toEqual(
    expect.arrayContaining(["--resume", sessionId]),
  );
});

// ---------- restarts (spec §5.7, §6.6): never two processes for one session ----------

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const startsOf = (f: FakeClaude) =>
  f.log().flatMap((e) => (e.kind === "start" && !e.argv.includes("--version") ? [e] : []));
const statusOf = async (app: FastifyInstance, c: string) =>
  (
    await app.inject({
      method: "GET",
      url: `/api/agents/${await agentRefOf(app, "dev")}`,
      headers: { cookie: c },
    })
  ).json().agent.status;
const post = async (app: FastifyInstance, c: string, body: string) =>
  app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: c },
    payload: { to: [await agentRefOf(app, "dev")], body, urgent: false },
  });

test("assembled: app.close() with a live agent, reopen(): exactly one claude process per agent", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  try {
    await w.seedAgent();
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    expect((await post(w.app, c, "hello")).statusCode).toBe(202);
    await until(async () => (await statusOf(w.app, c)) === "idle");
    const first = startsOf(f)[0]?.pid ?? 0;
    expect(alive(first)).toBe(true);
    await w.app.close();
    expect(alive(first)).toBe(false);

    const next = await w.reopen({ env });
    expect(startsOf(f)).toHaveLength(1); // nothing pending: the boot woke nobody
    expect((await post(next.app, c, "again")).statusCode).toBe(202);
    await until(async () => (await statusOf(next.app, c)) === "idle");
    const pids = startsOf(f).map((s) => s.pid);
    expect(pids).toHaveLength(2);
    expect(pids.filter(alive)).toEqual([pids[1]]);
  } finally {
    await w.close();
  }
}, 20_000);

test("assembled: a server that died mid-turn: the next boot reaps the leftover claude and resumes once", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  const leftover = spawn(f.bin, ["-p"], { stdio: ["pipe", "ignore", "ignore"] });
  try {
    const agent = await w.seedAgent();
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    await w.app.close();
    // What a server killed mid-turn leaves: its Claude still running, journaled, and an open turn.
    await until(() => startsOf(f).length === 1);
    const pid = leftover.pid ?? 0;
    const start = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
    })
      .toString()
      .trim()
      .replace(/\s+/g, " ");
    const journal = { proc: { pid, start }, tasks: [], crons: [], takenAt: "" };
    await w.sql`update agents set runtime_journal = ${JSON.stringify(journal)}::jsonb where id = ${agent.id}`;
    await w.sql`insert into turns (id, agent_id, started_at) values (${randomUUID()}, ${agent.id}, now())`;

    const next = await w.reopen({ env });
    // Reaped before the server listens; the resume is a new process, the only one.
    expect(alive(pid)).toBe(false);
    await until(async () => (await statusOf(next.app, c)) === "idle");
    const pids = startsOf(f).map((s) => s.pid);
    expect(pids).toHaveLength(2);
    expect(pids.filter(alive)).toEqual([pids[1]]);
    const page = (
      await next.app.inject({
        method: "GET",
        url: `/api/agents/${await agentRefOf(next.app, "dev")}/events`,
        headers: { cookie: c },
      })
    ).json();
    const types = page.events.map((e: { event: { type: string } }) => e.event.type);
    expect(types.slice(0, 2)).toEqual(["reconciled", "process_started"]);
    expect(page.events[0].event).toEqual({
      type: "reconciled",
      killedProcesses: 1,
      stoppedContainer: false,
    });
    expect(page.events[1].event.reason).toBe("boot_resume");
  } finally {
    leftover.kill("SIGKILL");
    await w.close();
  }
}, 20_000);

test("assembled: graceful shutdown mid-turn → next boot delivers the turn_cut_off notice once", async () => {
  const f = createFakeClaude({
    scenario: {
      onUser: [
        { emit: { fixture: "interrupt-then-message", lines: [1, 3] } },
        { longTool: 30_000 },
      ],
    },
  });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  try {
    await w.seedAgent();
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    expect((await post(w.app, c, "long job")).statusCode).toBe(202);
    await until(
      async () =>
        (
          await w.app.inject({
            method: "GET",
            url: `/api/agents/${await agentRefOf(w.app, "dev")}`,
            headers: { cookie: c },
          })
        ).json().agent.turnOpen === true,
    );
    // Close stdin, 3 s of grace, SIGTERM: the turn is cut short by the shutdown.
    await w.app.close();
    const notices = () =>
      w.sql`select state from messages where notice = 'turn_cut_off' order by created_at`;
    expect(await notices()).toEqual([{ state: "pending" }]);

    // The next boot resumes the session with a fake that answers.
    createFakeClaude({ scenario: "reply", dir: f.dir });
    const next = await w.reopen({ env });
    await until(async () => (await statusOf(next.app, c)) === "idle");
    const resumed = startsOf(f).at(-1);
    expect(resumed?.argv).toContain("--resume");
    const written = f
      .log()
      .flatMap((e) =>
        e.kind === "stdin" && JSON.parse(e.line).type === "user"
          ? [JSON.parse(e.line).message.content as string]
          : [],
      );
    const restartedNotices = written.filter((l) => l.includes(TURN_CUT_OFF));
    expect(restartedNotices).toHaveLength(1);
    expect(restartedNotices[0]).toMatch(
      /^<brownie-message from="@brownie" from_kind="system" kind="system"/,
    );
    expect(await notices()).toEqual([{ state: "delivered" }]);
    expect(
      (
        await w.sql`select attempting from agents where id = (select id from principals where handle = 'dev')`
      )[0]?.attempting,
    ).toBe(false);

    // Delivered once: a further restart has nothing to resume.
    await next.app.close();
    const third = await w.reopen({ env: { BROWNIE_CLAUDE_BIN: f.bin } });
    expect(await statusOf(third.app, c)).toBe("hibernated");
    expect(startsOf(f)).toHaveLength(2);
  } finally {
    await w.close();
  }
}, 30_000);

test("assembled: a listen that fails after the boot woke an agent closes the app; no claude process is left", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  const taken = net.createServer();
  await new Promise<void>((r) => taken.listen(0, "127.0.0.1", r));
  const port = (taken.address() as AddressInfo).port;
  try {
    const agent = await w.seedAgent();
    const { user } = await w.signUpUser({ handle: "or" });
    await w.app.close();
    await w.sql`insert into messages (id, from_id, to_id, body, urgent, recipient_ids)
                values (${randomUUID()}, ${user.id}, ${agent.id}, 'waiting', false, ${[agent.id]})`;
    const next = await w.reopen({ env });
    await until(() => startsOf(f).length === 1); // the boot woke it before any listen
    const pid = startsOf(f)[0]?.pid ?? 0;
    const log: string[] = [];
    await expect(
      listenOrClose(
        () => next.app.listen({ port, host: "127.0.0.1" }),
        () => next.app.close(),
        (m) => log.push(m),
      ),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(alive(pid)).toBe(false);
    expect(log).toEqual([]);
  } finally {
    await new Promise((r) => taken.close(r));
    await w.close();
  }
}, 20_000);

// ---------- secrets by key (spec §6, §11): REST → agent.yaml → start env ----------

const GH_ACME = "fake-acme-bot-value";
const GH_PERSONAL = "fake-personal-value";
/** The secret names a start told its agent about, joined by ", ": the instructions' line, read from the start's Claude config dir. `undefined` is "no line"; a positive test must `toBe` a string, so it can't pass vacuously. */
const namedIn = (env: Record<string, string | undefined>) => {
  const md = generatedClaudeMd(env.CLAUDE_CONFIG_DIR ?? "");
  expect(md).not.toContain("Environment variables provided to you");
  return grantedNames(md)?.join(", ");
};

test("assembled secrets: two GitHub tokens are named to the process under their own env names, their values never in its env; a display-name edit restarts nothing", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  try {
    await w.seedAgent({
      yaml: { secrets: { GH_TOKEN: "acme-bot-token", GH_TOKEN_PERSONAL: "personal-github-token" } },
    });
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    for (const [key, displayName, value] of [
      ["acme-bot-token", "Acme bot", GH_ACME],
      ["personal-github-token", "Personal", GH_PERSONAL],
    ]) {
      const res = await w.app.inject({
        method: "POST",
        url: "/api/secrets",
        headers: { cookie: c },
        payload: { key, displayName, value },
      });
      expect(res.statusCode).toBe(201);
    }

    expect((await post(w.app, c, "hello")).statusCode).toBe(202);
    await until(async () => (await statusOf(w.app, c)) === "idle");
    const first = startsOf(f);
    expect(first).toHaveLength(1);
    const e1 = first[0]?.env ?? {};
    expect(e1).not.toHaveProperty("GH_TOKEN");
    expect(e1).not.toHaveProperty("GH_TOKEN_PERSONAL");
    expect(Object.values(e1)).not.toContain(GH_ACME);
    expect(Object.values(e1)).not.toContain(GH_PERSONAL);
    expect(namedIn(e1)).toBe("GH_TOKEN, GH_TOKEN_PERSONAL");
    const pid = first[0]?.pid ?? 0;

    // A display-name edit: the value is the same, so nothing is restarted.
    const patch = await w.app.inject({
      method: "PATCH",
      url: "/api/secrets/acme-bot-token",
      headers: { cookie: c },
      payload: { displayName: "Acme CI bot" },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().secret.displayName).toBe("Acme CI bot");
    await new Promise((r) => setTimeout(r, 300));
    expect(startsOf(f)).toHaveLength(1);
    expect(alive(pid)).toBe(true);
    expect(await statusOf(w.app, c)).toBe("idle");

    // The next start (after a server restart) is the same: names only.
    await w.app.close();
    const next = await w.reopen({ env });
    expect((await post(next.app, c, "again")).statusCode).toBe(202);
    await until(async () => startsOf(f).length === 2);
    const e2 = startsOf(f)[1]?.env ?? {};
    expect(Object.values(e2)).not.toContain(GH_ACME);
    expect(Object.values(e2)).not.toContain(GH_PERSONAL);
    expect(namedIn(e2)).toBe("GH_TOKEN, GH_TOKEN_PERSONAL");
  } finally {
    await w.close();
  }
}, 30_000);

// ---------- kits (T-4 PR 4 done-whens 1 and 2): REST → kit.yaml → ConfigChanges → runtime → start env ----------

const NEW_TOKEN_VALUE = "fake-new-kit-token-value-k4q7";

const kitHashes = async (app: FastifyInstance, c: string, name: string) =>
  Object.fromEntries(
    (await app.inject({ method: "GET", url: `/api/kits/${name}`, headers: { cookie: c } }))
      .json()
      .kit.files.map((f: { file: string; hash: string | null }) => [f.file, f.hash]),
  ) as Record<string, string | null>;
/** A human's kit.yaml write through `PUT /api/kits/:name/files`, over the current hash. */
const putKitYaml = async (app: FastifyInstance, c: string, name: string, content: string) => {
  const h = await kitHashes(app, c, name);
  const r = await app.inject({
    method: "PUT",
    url: `/api/kits/${name}/files`,
    headers: { cookie: c },
    payload: { files: { "kit.yaml": { content, baseHash: h["kit.yaml"] } } },
  });
  expect(r.statusCode).toBe(200);
};
const createKit = async (app: FastifyInstance, c: string, name: string, yaml: string) => {
  const r = await app.inject({
    method: "POST",
    url: "/api/kits",
    headers: { cookie: c },
    payload: { name },
  });
  expect(r.statusCode).toBe(201);
  await putKitYaml(app, c, name, yaml);
};
const createSecret = async (app: FastifyInstance, c: string, key: string, value: string) => {
  const r = await app.inject({
    method: "POST",
    url: "/api/secrets",
    headers: { cookie: c },
    payload: { key, displayName: key, value },
  });
  expect(r.statusCode).toBe(201);
};

test("assembled kits: kit secret reaches carriers by name: a human adds NEW_TOKEN to kit github; the live carriers restart when idle and start told of it, the archived one never starts", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const env = { BROWNIE_CLAUDE_BIN: f.bin };
  const w = await makeTestApp({ env });
  try {
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    await createSecret(w.app, c, "new-token", NEW_TOKEN_VALUE);
    await createKit(w.app, c, "github", "description: GitHub.\n");
    for (const handle of ["dev", "ops", "old"])
      await w.seedAgent({ handle, yaml: { kits: ["github"] } });
    const archived = await w.app.inject({
      method: "POST",
      url: `/api/agents/${w.seededRef("old")}/archive`,
      headers: { cookie: c },
    });
    expect(archived.statusCode).toBe(200);

    const startsFor = (handle: string) => {
      const dir = configDirOf(w.brownieHome, w.seededRef(handle));
      return startsOf(f).filter((s) => s.env.CLAUDE_CONFIG_DIR === dir);
    };
    const statusFor = async (handle: string) =>
      (
        await w.app.inject({
          method: "GET",
          url: `/api/agents/${w.seededRef(handle)}`,
          headers: { cookie: c },
        })
      ).json().agent.status;
    const message = async (handle: string, body: string) => {
      const r = await w.app.inject({
        method: "POST",
        url: "/api/messages",
        headers: { cookie: c },
        payload: { to: [w.seededRef(handle)], body, urgent: false },
      });
      expect(r.statusCode).toBe(202);
    };

    for (const handle of ["dev", "ops"]) await message(handle, "hello");
    await until(
      async () => (await statusFor("dev")) === "idle" && (await statusFor("ops")) === "idle",
    );
    for (const handle of ["dev", "ops"]) {
      expect(startsFor(handle)).toHaveLength(1);
      expect(namedIn(startsFor(handle)[0]?.env ?? {})).toBeUndefined();
    }

    // The human's edit: the carriers are idle, so each restarts (hibernates to apply) without a message.
    await putKitYaml(
      w.app,
      c,
      "github",
      "description: GitHub.\nsecrets:\n  NEW_TOKEN: new-token\n",
    );
    await until(
      async () =>
        (await statusFor("dev")) === "hibernated" && (await statusFor("ops")) === "hibernated",
    );
    for (const handle of ["dev", "ops"]) await message(handle, "again");
    await until(() => startsFor("dev").length === 2 && startsFor("ops").length === 2);
    for (const handle of ["dev", "ops"]) {
      const started = startsFor(handle)[1]?.env ?? {};
      expect(started).not.toHaveProperty("NEW_TOKEN");
      expect(Object.values(started).includes(NEW_TOKEN_VALUE)).toBe(false);
      expect(namedIn(started)).toBe("NEW_TOKEN");
    }
    // The archived carrier is never started.
    expect(startsFor("old")).toEqual([]);
    expect(await statusFor("old")).not.toBe("idle");
  } finally {
    await w.close();
  }
}, 30_000);

test("assembled kits: sources and collisions: kits github then acme both set GH_TOKEN; the agent's config marks kit acme the source and kit github overridden", async () => {
  const w = await makeTestApp();
  try {
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    await createSecret(w.app, c, "personal-token", "fake-personal-kit-value");
    await createSecret(w.app, c, "acme-bot-token", "fake-acme-kit-value");
    await createKit(w.app, c, "github", "secrets:\n  GH_TOKEN: personal-token\n");
    await createKit(w.app, c, "acme", "secrets:\n  GH_TOKEN: acme-bot-token\n");
    await w.seedAgent({ handle: "dev", yaml: { kits: ["github", "acme"] } });
    const r = await w.app.inject({
      method: "GET",
      url: `/api/agents/${w.seededRef("dev")}/config`,
      headers: { cookie: c },
    });
    expect(r.statusCode).toBe(200);
    const caps = r.json().capabilities;
    expect(caps.kits.map((k: { name: string }) => k.name)).toEqual(["default", "github", "acme"]);
    expect(caps.env.find((e: { key: string }) => e.key === "GH_TOKEN")).toEqual({
      key: "GH_TOKEN",
      value: { kind: "secret", key: "acme-bot-token", displayName: "acme-bot-token" },
      source: { kind: "kit", name: "acme" },
      overridden: [
        {
          source: { kind: "kit", name: "github" },
          value: { kind: "secret", key: "personal-token", displayName: "personal-token" },
        },
      ],
    });
    expect(r.body).not.toContain("fake-personal-kit-value");
    expect(r.body).not.toContain("fake-acme-kit-value");
  } finally {
    await w.close();
  }
}, 30_000);

// ---------- fast create (T-4 PR 5 done-whens): REST → agent.yaml → start with the only credential and no model ----------

test("fast create answers: a handle and a manager make an agent that starts with the only credential and passes no model, and its reply reaches the human", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const w = await makeTestApp({
    env: { BROWNIE_CLAUDE_BIN: f.bin },
  });
  try {
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    const cred = await w.app.inject({
      method: "POST",
      url: "/api/credentials",
      headers: { cookie: c },
      payload: {
        name: "work",
        harness: "claude",
        kind: "oauth_token",
        value: "fake-work-token-f5a1",
      },
    });
    expect(cred.statusCode).toBe(201);
    expect(
      (await w.app.inject({ method: "GET", url: "/api/profiles", headers: { cookie: c } })).json()
        .profiles,
    ).toEqual([]);

    const created = await w.app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { cookie: c },
      payload: {
        harness: "claude",
        handle: "dev",
        reportsTo: await w.refOf("or"),
        runner: "this-machine-host",
      },
    });
    expect(created.statusCode).toBe(201);
    const ref = created.json().agent.ref as string;

    const sent = await w.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: c },
      payload: { to: [ref], body: "hello", urgent: false },
    });
    expect(sent.statusCode).toBe(202);
    // The credential's own verification also ran the fake (`--model haiku`): pick the agent's session by its config dir.
    const dir = configDirOf(w.brownieHome, ref);
    const sessionStart = () => startsOf(f).find((s) => s.env.CLAUDE_CONFIG_DIR === dir);
    await until(async () => sessionStart() !== undefined);
    const start = sessionStart();
    expect(start?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("fake-work-token-f5a1");
    expect(start?.argv).not.toContain("--model");

    // The reply reaches the human: the agent went idle after a turn and its events carry the assistant text.
    await until(
      async () =>
        (
          await w.app.inject({ method: "GET", url: `/api/agents/${ref}`, headers: { cookie: c } })
        ).json().agent.status === "idle",
    );
    const events = (
      await w.app.inject({
        method: "GET",
        url: `/api/agents/${ref}/events`,
        headers: { cookie: c },
      })
    ).json().events as { event: { type: string } }[];
    expect(events.map((e) => e.event.type)).toContain("assistant_text");
  } finally {
    await w.close();
  }
}, 30_000);

test("save as profile and re-create: the copy keeps persona, settings, kits and secrets, and drops credential, projects, may_spawn and workspace files; it starts", async () => {
  const f = createFakeClaude({ scenario: "reply" });
  const w = await makeTestApp({
    env: { BROWNIE_CLAUDE_BIN: f.bin },
  });
  try {
    const c = (await w.signUpUser({ handle: "or" })).cookie;
    await createSecret(w.app, c, "bot", "fake-bot-token-value-q9");
    await createKit(w.app, c, "github", "description: GitHub.\n");
    const lead = await w.seedAgent({
      handle: "lead",
      yaml: {
        kits: ["github"],
        secrets: { GH_TOKEN: "bot" },
        projects: ["site"],
        may_spawn: ["helper"],
        model: "opus",
      },
    });
    // Its avatar is on the drive: Save as profile and the copy carry it (skills: profile-copy.test.ts).
    await w.drive.write(
      `/avatars/${lead.ref}.svg`,
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    );
    await setAgentDocs(w.app.db, lead.ref, {
      "persona.md": "# Lead\nYou lead a team.\n",
      "settings.json": '{"permissions":{"allow":["Read"]}}\n',
    });
    const leadWork = w.seededWorkdir("lead");
    mkdirSync(leadWork, { recursive: true });
    writeFileSync(path.join(leadWork, "notes.txt"), "lead's private notes");

    const saved = await w.app.inject({
      method: "POST",
      url: "/api/profiles",
      headers: { cookie: c },
      payload: { name: "lead-copy", fromAgent: lead.ref, description: "Leads a team." },
    });
    expect(saved.statusCode).toBe(201);

    const created = await w.app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { cookie: c },
      payload: { handle: "lead2", reportsTo: await w.refOf("or"), profile: "lead-copy" },
    });
    expect(created.statusCode).toBe(201);
    const ref2 = created.json().agent.ref as string;

    expect((await w.drive.read(`/avatars/${ref2}.svg`))?.body.toString()).toContain("<svg");
    for (const file of ["persona.md", "settings.json"] as const)
      expect(await agentDoc(docAt(w.app.db, ref2, file))).toBe(
        await agentDoc(docAt(w.app.db, lead.ref, file)),
      );
    const yamlOf = async (ref: string) =>
      (await import("yaml")).parse(await agentDoc(docAt(w.app.db, ref, "agent.yaml"))) as Record<
        string,
        unknown
      >;
    const { credential, projects, may_spawn, ...kept } = await yamlOf(lead.ref);
    expect([credential, projects, may_spawn].every((v) => v !== undefined)).toBe(true);
    const { credential: cred2, ...copy } = await yamlOf(ref2);
    expect(cred2).toBeTruthy();
    expect(copy).toEqual(kept);
    expect(copy).toMatchObject({ kits: ["github"], secrets: { GH_TOKEN: "bot" } });

    const work2 = agentWorkdir(w.brownieHome, ref2);
    expect(readdirSync(work2)).not.toContain("notes.txt");

    const sent = await w.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie: c },
      payload: { to: [ref2], body: "hello", urgent: false },
    });
    expect(sent.statusCode).toBe(202);
    const dir2 = configDirOf(w.brownieHome, ref2);
    const start2 = () => startsOf(f).find((s) => s.env.CLAUDE_CONFIG_DIR === dir2);
    await until(async () => start2() !== undefined);
    expect(start2()?.env).not.toHaveProperty("GH_TOKEN");
    expect(Object.values(start2()?.env ?? {}).includes("fake-bot-token-value-q9")).toBe(false);
    expect(namedIn(start2()?.env ?? {})).toBe("GH_TOKEN");
  } finally {
    await w.close();
  }
}, 30_000);
