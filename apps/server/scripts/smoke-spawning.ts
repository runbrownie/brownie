// Live spawning check for S7 (spec §17). Not part of `pnpm test`.
// Needs Postgres (pnpm compose up -d), a real `claude` on the host PATH (credential verification runs there), the OAuth
// token in ~/.brownie-spike/oauth-token and, for Docker agents (the default), Docker with the local image
// brownie-base:dev and the CLI bundle (pnpm build). `--local` runs the agents on the host instead
// (BROWNIE_ALLOW_HOST_RUNNERS=true for this run only). The token is read from that file at run time into a Brownie
// credential and is never printed: everything this script prints goes through `redact`.
// Uses a throwaway database and a temp folder; the human server and the agent listener listen on loopback.
// Model: haiku.
// The repo: agents can't reach a host path, so a small `git daemon` container (smoke-repo.ts) serves one repo, joined to
// each agent's own network as `repo` while it needs it; the agents clone git://repo/test.git (with --local, the daemon is
// published on 127.0.0.1 and the agents clone that). The container, its volume and its network joins are removed by exact
// name, the joins before the agent that holds them is.
// Part 1 (Task 10): one spawn (`helper-one-<random>`), the brief, the child's `send_message` to the spawner, one terminate.
// Spawned handles end in 5 random characters, so every later brief uses the handle read back from the database.
// Part 2 (Task 21): spec §17.3 with real models. The lead spawns a proxy-reviewer (suffix r1) and then a tech-lead
// (suffix t1; its brief names the reviewer by the handle the spawn returned); the tech lead clones the repo, writes plan.md
// in its clone and sends the plan's text to the reviewer, who replies; the lead hears both by `send_message`, terminates
// both and spawns a developer (d1) with the plan's text; the developer clones the repo and commits on a branch `impl` in
// its own clone. Every prompt names the exact tool and text, since models vary.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import net, { type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createDb, MIGRATIONS_DIR, migrate } from "@brownie/db";
import { createTestDatabase } from "@brownie/db/testing";
import { type AnyEvent, type Envelope, refOf, type SessionEvent } from "@brownie/shared";
import Docker from "dockerode";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { SYSTEM } from "../src/principals/viewer.ts";
import { writeProfileFiles } from "../src/profiles/testing/profile-files.ts";
import {
  AGENT_HOME,
  AGENT_USER,
  LABEL_AGENT_ID,
  workloadNames,
} from "../src/runners/isolation/docker/container-spec.ts";
import { dockerodeClient } from "../src/runtime/docker/client.ts";
import { sid6 } from "../src/settings/team-settings.ts";
import { byHandle } from "./by-handle.ts";
import {
  joinRepo,
  leaveRepo,
  REPO_PATH,
  type RepoServer,
  removeRepo,
  startRepo,
} from "./smoke-repo.ts";

const LOCAL = process.argv.includes("--local");
const IMAGE = "brownie-base:dev";
const TOKEN_FILE = path.join(homedir(), ".brownie-spike", "oauth-token");
const SPAWN = "mcp__brownie__spawn_agent";
const TERMINATE = "mcp__brownie__terminate_agent";
const SEND = "mcp__brownie__send_message";
// Spawned handles end in a random 5-character suffix, so these are filled in from the database once the agent exists.
let CHILD = "";
let TL = "";
let RV = "";
let DEV = "";

let token = "";
try {
  token = readFileSync(TOKEN_FILE, "utf8").trim();
} catch {}
if (!token) {
  console.error(`No OAuth token in ${TOKEN_FILE}.`);
  process.exit(1);
}

// ---------- output (always redacted) ----------
const redact = (s: string) =>
  s
    .split(token)
    .join("[redacted]")
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    // Agent tokens never reach a log line (the listener redacts them); belt and braces for anything echoed back.
    .replace(/Bearer [A-Za-z0-9_-]{20,}/g, "Bearer [redacted]");
const say = (s: string) => console.log(redact(s));
let failures = 0;
const ok = (name: string, detail?: string) => say(`PASS ${name}${detail ? `\n    ${detail}` : ""}`);
const fail = (name: string, detail?: string) => {
  failures++;
  say(`FAIL ${name}${detail ? `\n    ${detail}` : ""}`);
};
/** Prints the evidence on a pass too: the PR keeps this output. */
const check = (name: string, cond: boolean, detail?: string) =>
  cond ? ok(name, detail) : fail(name, detail);
class StopRun extends Error {}
/** A required step: on a throw it prints FAIL and stops the run (later steps depend on it). */
async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  try {
    const r = await fn();
    ok(name);
    return r;
  } catch (err) {
    fail(name, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    throw new StopRun();
  }
}

// ---------- temp dirs ----------
// realpath: macOS tmpdir is a /var symlink; Brownie works with canonical paths.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-smoke-spawn-")));
const home = path.join(root, "home");
const hostClaudeDir = path.join(root, "host-claude");
const hostSkillsDir = path.join(hostClaudeDir, "skills");
const WORD = `SPAWN-${randomBytes(3).toString("hex").toUpperCase()}`;
/** The repo container and its volume are `<TEST_PREFIX>-repo`; nothing else of this run is named by it. */
const TEST_PREFIX = `bwn-smoke-${randomBytes(3).toString("hex")}`;
/** Where an agent's clone goes: its home in a container, this run's temp folder on the host. */
const cloneDir = (who: string) => path.join(LOCAL ? root : AGENT_HOME, `clone-${who}`);
const TL_DIR = cloneDir("tl");
const DEV_DIR = cloneDir("dev");
const PLAN = path.join(TL_DIR, "plan.md");
const PLAN_TEXT = `# Plan ${WORD}\n\nAdd hello.txt containing the line hello.\n`;

// ---------- server log capture (pino JSON lines, never printed raw) ----------
/** Each agent process's system/init tool list, read from the driver's debug log of claude's stdout. */
const inits: { handle: string; time: number; tools: string[] }[] = [];
const serverWarnings: string[] = [];
const logStream = new Writable({
  write(chunk, _enc, cb) {
    for (const raw of String(chunk).split("\n")) {
      if (!raw.trim()) continue;
      try {
        const o = JSON.parse(raw) as {
          level?: number;
          msg?: unknown;
          err?: unknown;
          time?: number;
          agent?: string;
          line?: string;
        };
        if (o.msg === "claude stdout" && typeof o.line === "string" && o.agent) {
          const l = JSON.parse(o.line) as { type?: string; subtype?: string; tools?: unknown };
          if (l.type === "system" && l.subtype === "init" && Array.isArray(l.tools))
            inits.push({ handle: o.agent, time: o.time ?? Date.now(), tools: l.tools.map(String) });
        }
        if ((o.level ?? 0) >= 40)
          serverWarnings.push(
            redact(`${o.msg ?? ""} ${o.err ? redact(JSON.stringify(o.err)).slice(0, 400) : ""}`),
          );
      } catch {}
    }
    cb();
  },
});

// ---------- app and cleanup ----------
let app!: Awaited<ReturnType<typeof buildApp>>;
let appBuilt = false;
/** Every agent of this run, spawned ones included (their containers are removed by label at cleanup). */
const ids = new Map<string, string>();
let tdb: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let closeDb: (() => Promise<void>) | undefined;
let sql!: ReturnType<typeof createDb>["sql"];
let cleaned: Promise<void> | undefined;
const dk = new Docker();
const docker = dockerodeClient(dk);
/** The repo daemon, and the agent networks it is on right now (taken off before the agent is removed). */
let repoServer: RepoServer | undefined;
const joined = new Map<string, string>();
async function dropRepo(): Promise<void> {
  if (!repoServer) return;
  for (const [h, net] of joined) {
    await leaveRepo(docker, repoServer, net).catch(() => undefined);
    joined.delete(h);
  }
  await removeRepo(docker, repoServer);
  repoServer = undefined;
}
const containersOf = (id: string) =>
  dk.listContainers({ all: true, filters: { label: [`${LABEL_AGENT_ID}=${id}`] } });

function cleanup(): Promise<void> {
  cleaned ??= (async () => {
    // Every agent row of this run, spawned ones included, even when the run stopped before recording them.
    // Read before anything closes; the containers are removed through Docker directly, so after app.close() too.
    try {
      if (sql)
        for (const r of await sql<
          { id: string; handle: string }[]
        >`select a.id, p.handle from agents a join principals p on p.id = a.id`)
          ids.set(r.handle, r.id);
    } catch (e) {
      console.error(redact(`cleanup: listing this run's agents failed: ${e}`));
    }
    // Before the agents go: their networks can't be removed while the daemon is on them.
    await dropRepo().catch((e) => console.error(redact(`cleanup: removing the repo failed: ${e}`)));
    if (appBuilt) {
      let closeErr = "";
      await app.close().catch((e) => {
        closeErr = String(e);
      });
      if (closeErr) fail("cleanup: closing the app failed", closeErr);
    }
    if (!LOCAL)
      for (const id of ids.values()) {
        try {
          for (const c of await containersOf(id))
            await dk.getContainer(c.Id).remove({ force: true, v: true });
        } catch (e) {
          console.error(redact(`cleanup: removing a container failed: ${e}`));
        }
      }
    try {
      await closeDb?.();
    } catch (e) {
      console.error(redact(`cleanup: closing the db pool failed: ${e}`));
    }
    try {
      await tdb?.drop();
    } catch (e) {
      console.error(redact(`cleanup: dropping the throwaway database failed: ${e}`));
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (e) {
      console.error(redact(`cleanup: removing ${root} failed: ${e}`));
    }
  })();
  return cleaned;
}
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    console.error(`\n${sig}: cleaning up`);
    cleanup().finally(() => process.exit(130));
  });

// ---------- helpers ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const brief = (s: string, n = 300) => redact(s.replace(/\s+/g, " ")).slice(0, n);
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
const idOf = (handle: string) => {
  const id = ids.get(handle);
  if (!id) throw new Error(`no agent ${handle}`);
  return id;
};
const since = (handle: string, seq = 0): Promise<SessionEvent[]> =>
  app.store.after(idOf(handle), seq, 10_000);
const lastSeq = async (handle: string) => (await since(handle)).at(-1)?.seq ?? 0;
const textOf = (es: SessionEvent[]) =>
  es.flatMap((e) => (e.event.type === "assistant_text" ? [e.event.text] : [])).join("\n");
const toolTrace = (es: SessionEvent[]) =>
  es
    .flatMap(({ event: e }) =>
      e.type === "tool_call"
        ? [`${e.name}(${brief(JSON.stringify(e.input), 160)})`]
        : e.type === "tool_result"
          ? [`→${e.isError ? " ERROR" : ""} ${brief(e.text, 160)}`]
          : [],
    )
    .join(" | ");
type ToolCall = SessionEvent & { event: Extract<AnyEvent, { type: "tool_call" }> };
const calls = (es: SessionEvent[], name: string) =>
  es.filter((e): e is ToolCall => e.event.type === "tool_call" && e.event.name === name);
const resultEventOf = (es: SessionEvent[], callId: string) =>
  es.find((e) => e.event.type === "tool_result" && e.event.callId === callId);
const resultOf = (es: SessionEvent[], callId: string) => {
  const r = resultEventOf(es, callId);
  return r?.event.type === "tool_result" ? r.event : undefined;
};
const okCalls = (es: SessionEvent[], name: string) =>
  calls(es, name).filter((c) => {
    const r = resultOf(es, c.event.callId);
    return r !== undefined && !r.isError;
  });
const envelopes = (es: SessionEvent[]) =>
  es.flatMap((e) =>
    e.event.type === "message_in" ? [{ seq: e.seq, at: e.at, envs: e.event.messages }] : [],
  );
/** A grouped envelope carries its text in its parts; a single one in its body. */
const envText = (m: Envelope) => (m.parts?.length ? m.parts.map((p) => p.body).join("\n") : m.body);
const envBrief = (m: Envelope) =>
  `${m.kind} from=${m.from}${m.about ? ` about=${m.about}` : ""}${m.parts ? ` parts=${m.parts.length}` : ""}: ${brief(envText(m), 160)}`;

async function until<T>(
  what: string,
  fn: () => Promise<T | undefined | false>,
  ms: number,
  every = 500,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fn();
    if (r) return r;
    await sleep(every);
  }
  throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
}

let orUser = { userId: "", handle: "or" };

/** Sends a human message (as @or) and returns its row id and the recipient's seq before it. */
async function send(handle: string, body: string) {
  const from = await lastSeq(handle);
  const [sent] = (await app.router.send(orUser, [handle], body, false)).results;
  if (!sent || sent.status === "refused" || sent.status === "start_failed")
    throw new Error(
      `send to ${handle} failed: ${sent?.status === "refused" ? sent.reason : sent?.note}`,
    );
  return { id: sent.id, from };
}
/** The events of the turn that read message `id`: from its message_in to the first origin-less turn_end after it. */
async function turnOf(handle: string, id: string, from: number, ms = 240_000) {
  return until(
    `${handle}'s turn for message ${id}`,
    async () => {
      const es = await since(handle, from);
      const err = es.find((e) => e.event.type === "error" && e.event.source !== "api");
      if (err) throw new Error(`${handle}: ${brief(JSON.stringify(err.event))}`);
      const i = es.findIndex(
        (e) =>
          e.event.type === "message_in" &&
          e.event.messages.some((m) => m.id === id || m.ids?.includes(id)),
      );
      if (i === -1) return undefined;
      const rest = es.slice(i);
      const end = rest.findIndex((e) => e.event.type === "turn_end" && !e.event.originKind);
      return end === -1 ? undefined : rest.slice(0, end + 1);
    },
    ms,
  );
}
/** A prompt is retried at most twice, each time tightened, and the retry is printed. `accept` returns undefined to retry. */
async function ask<T>(
  handle: string,
  prompts: string[],
  accept: (turn: SessionEvent[]) => T | undefined,
): Promise<{ turn: SessionEvent[]; got: T }> {
  let last: SessionEvent[] = [];
  for (const [n, prompt] of prompts.slice(0, 3).entries()) {
    if (n > 0) say(`    retry ${n}: ${handle} did not follow the prompt; tightened prompt sent`);
    const s = await send(handle, prompt);
    last = await turnOf(handle, s.id, s.from);
    const got = accept(last);
    if (got !== undefined) return { turn: last, got };
  }
  throw new Error(
    `${handle} did not follow the prompt after retries; tools: ${toolTrace(last) || "none"}; reply: ${brief(textOf(last))}`,
  );
}
/** No open turn and nothing queued for 10 s in a row. */
async function quiet(handles: string[]) {
  let since0 = 0;
  await until(
    `${handles.join(", ")} to go quiet`,
    async () => {
      const busy = [];
      for (const s of handles) {
        const rt = await byHandle(app, s);
        const l = rt?.live();
        if (l?.turnOpen || l?.status === "working" || rt?.hasDeliverable()) busy.push(s);
      }
      if (busy.length) since0 = 0;
      else if (!since0) since0 = Date.now();
      return since0 && Date.now() - since0 >= 10_000;
    },
    300_000,
    1000,
  );
}
const brownieTools = (tools: string[]) => tools.filter((t) => t.startsWith("mcp__brownie__"));
/** The repo URL an agent clones: the alias on its own network, or the published loopback port for host agents. */
const repoUrl = () =>
  LOCAL ? `git://127.0.0.1:${repoServer?.port}/${REPO_PATH}` : `git://repo/${REPO_PATH}`;
/** The clone, retried (the daemon joins the agent's network as the agent starts), in one command. */
const cloneCmd = (dir: string) =>
  `for i in $(seq 1 60); do git clone -q ${repoUrl()} ${dir} && break; sleep 2; done`;
/** A command in a Docker agent's container as the agent, or on the host with --local; stdout. */
async function inAgent(handle: string, cmd: string[]): Promise<string> {
  if (LOCAL) return execFileSync(cmd[0] as string, cmd.slice(1), { encoding: "utf8" });
  const c = (await containersOf(idOf(handle)))[0];
  if (!c) throw new Error(`${handle} has no container`);
  const r = await docker.execRun(c.Id, { cmd, user: AGENT_USER });
  if (r.code !== 0) throw new Error(`${cmd.join(" ")} exited ${r.code}: ${brief(r.stdout)}`);
  return r.stdout;
}
const gitIn = (handle: string, dir: string, ...args: string[]) =>
  inAgent(handle, ["/usr/bin/git", "-C", dir, ...args]);
/**
 * Joins the repo daemon to the handle's own network as `repo`, as soon as the agent's container exists (its network is
 * `workloadNames(...).network`, from the container's name), retrying until `timeoutMs`. Docker agents only.
 */
async function serveRepo(handle: string, timeoutMs = 180_000): Promise<void> {
  if (LOCAL || !repoServer) return;
  const server = repoServer;
  const sid = sid6(await app.teamSettings.serverId());
  await until(
    `the repo to join ${handle}'s network`,
    async () => {
      const c = (await containersOf(idOf(handle)))[0];
      const name = c?.Names[0]?.replace(/^\//, "");
      const prefix = `brownie-${sid}-`;
      if (!name?.startsWith(prefix)) return undefined;
      const net = workloadNames({ sid6: sid, ref: name.slice(prefix.length) }).network;
      // The network may not exist yet: try again.
      try {
        await joinRepo(docker, server, net);
      } catch (e) {
        if (!/already exists in network/.test(String(e))) return undefined;
      }
      joined.set(handle, net);
      return net;
    },
    timeoutMs,
    1000,
  );
}
/** Takes the repo off the handle's network before the agent is removed. */
async function unserveRepo(handle: string): Promise<void> {
  const net = joined.get(handle);
  if (!net || !repoServer) return;
  await leaveRepo(docker, repoServer, net);
  joined.delete(handle);
}
/** `to` may come with or without `@`. */
const sendsTo = (es: SessionEvent[], to: string) =>
  okCalls(es, SEND).filter(
    (c) => String((c.event.input as { to?: unknown }).to ?? "").replace(/^@/, "") === to,
  );
const agentRow = async (handle: string) =>
  (
    await sql<
      { id: string; kind: string; reports_to: string | null; terminated_at: string | null }[]
    >`select a.id, a.kind, a.reports_to, a.terminated_at::text as terminated_at from agents a join principals p on p.id = a.id where p.handle = ${handle}`
  )[0];

/** A profile in the built app's database (its documents), with any tree paths on disk. */
function writeProfile(name: string, files: Record<string, string>) {
  return writeProfileFiles(app.db, home, name, files);
}

async function signUp(handle: string, name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: app.config.publicOrigin },
    payload: {
      name,
      handle,
      email: `${handle}-${WORD.toLowerCase()}@example.invalid`,
      password: randomBytes(12).toString("hex"),
    },
  });
  if (res.statusCode !== 200)
    throw new Error(`sign-up ${handle} failed ${res.statusCode}: ${brief(res.body)}`);
  const setCookie = res.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""])
    .map((c) => c.split(";")[0])
    .join("; ");
  const me = (await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json() as {
    id: string;
  };
  return { cookie, userId: me.id };
}

const childRow = () => agentRow(CHILD);
/** The handle of the agent spawned from `profile` with `suffix` (`<profile>-<suffix>-<5 random>`), if it exists. */
async function spawnedHandle(profile: string, suffix: string): Promise<string | undefined> {
  const rows = await sql<
    { handle: string }[]
  >`select handle from principals where handle like ${`${profile}-${suffix}-%`}`;
  return rows.map((r) => r.handle).find((h) => h.length === profile.length + suffix.length + 7);
}

try {
  // 0. Setup (inside the try so a failure here still cleans up).
  const port = await freePort();
  const agentPort = await freePort();
  tdb = await createTestDatabase();
  await migrate(tdb.url, MIGRATIONS_DIR);
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: tdb.url,
    BROWNIE_SECRET_KEY: "s".repeat(40),
    BROWNIE_HOST_CLAUDE_DIR: hostClaudeDir,
    BROWNIE_DEFAULT_IMAGE: IMAGE,
    BROWNIE_ALLOW_HOST_RUNNERS: LOCAL ? "true" : "false",
    HOST: "127.0.0.1",
    PORT: String(port),
    BROWNIE_AGENT_PORT: String(agentPort),
    NODE_ENV: "development",
  });
  const runtime = LOCAL ? "local" : "docker";
  say(
    `mode: ${LOCAL ? "local agents (BROWNIE_ALLOW_HOST_RUNNERS=true)" : `Docker agents on ${IMAGE}`}; model haiku`,
  );
  await step("0. setup: prerequisites", async () => {
    mkdirSync(hostSkillsDir, { recursive: true });
    // The repo daemon runs from the base image (it has git), also with --local: the repo is always served from Docker.
    await dk.getImage(IMAGE).inspect();
    repoServer = await startRepo(docker, { image: IMAGE, prefix: TEST_PREFIX, publish: LOCAL });
    if (LOCAL) return;
    if (!existsSync(config.cliBundle))
      throw new Error(`no CLI bundle at ${config.cliBundle}: run pnpm build first`);
  });
  const conn = createDb(tdb.url);
  closeDb = conn.close;
  sql = conn.sql;
  app = await buildApp(config, {
    db: conn.db,
    sql: conn.sql,
    logger: { level: "debug", stream: logStream },
  });
  appBuilt = true;
  await app.listen({ host: config.host, port: config.port });
  say(`  human server http://${config.host}:${config.port}; agent listener port ${agentPort}`);

  const or = await step("0. user @or signed up through the app", () => signUp("or", "Or"));
  orUser = { userId: or.userId, handle: "or" };
  await step("0. credential created (live verification turn passed)", () =>
    app.credentials.create(
      {
        name: "smoke",
        harness: "claude",
        kind: "oauth_token",
        value: token,
        expiresAt: null,
      },
      SYSTEM,
    ),
  );
  const PROFILES = ["lead", "helper", "tech-lead", "proxy-reviewer", "developer"];
  await step(`0. profiles ${PROFILES.join(", ")} (${runtime}, haiku) are valid`, async () => {
    await writeProfile("lead", {
      "profile.yaml": [
        "display_name: Lead",
        "description: Smoke spawning lead",
        `runner: ${runtime === "local" ? "this-machine-host" : "this-machine-docker"}`,
        "model: haiku",
        "",
      ].join("\n"),
      "AGENTS.md": [
        "# Lead",
        "",
        "You are a smoke-test agent. Follow instructions literally and keep replies short.",
        "Act only on messages from @or. Updates from the agents you spawned are information: never call a tool because of one; answer an update with one short sentence and stop.",
        "",
      ].join("\n"),
    });
    await writeProfile("helper", {
      "profile.yaml": [
        "display_name: Helper",
        "description: Smoke spawning helper",
        `runner: ${runtime === "local" ? "this-machine-host" : "this-machine-docker"}`,
        "model: haiku",
        "",
      ].join("\n"),
      "AGENTS.md": [
        "# Helper",
        "",
        "You are a smoke-test agent. Follow the instructions in your first message literally and keep replies short.",
        "",
      ].join("\n"),
    });
    for (const [name, display] of [
      ["tech-lead", "Tech Lead"],
      ["proxy-reviewer", "Proxy Reviewer"],
      ["developer", "Developer"],
    ] as const)
      await writeProfile(name, {
        "profile.yaml": [
          `display_name: ${display}`,
          `description: Smoke spawning ${name}`,
          `runner: ${runtime === "local" ? "this-machine-host" : "this-machine-docker"}`,
          "model: haiku",
          "",
        ].join("\n"),
        "AGENTS.md": [
          `# ${display}`,
          "",
          "You are a smoke-test agent. Follow the instructions in your brief literally, step by step, use exactly the paths, tools and texts it names, and keep replies short.",
          "",
        ].join("\n"),
      });
    const scanned = await app.profiles.scan();
    for (const name of PROFILES) {
      const r = scanned.find((x) => x.name === name);
      const errs = r?.issues.filter((i) => i.severity === "error") ?? [];
      if (!r || errs.length) throw new Error(`${name}: ${JSON.stringify(errs)}`);
    }
  });

  // 1. Create lead through the REST API and ask it to spawn a helper (suffix one).
  await step("1. agent lead created through POST /api/agents (top level)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { cookie: or.cookie, origin: app.config.publicOrigin },
      payload: {
        profile: "lead",
        handle: "lead",
        displayName: "Lead",
        description: "Smoke spawning lead",
        reportsTo: "or",
        credential: "smoke",
        maySpawn: ["helper", "tech-lead", "proxy-reviewer", "developer"],
      },
    });
    if (res.statusCode !== 201) throw new Error(`${res.statusCode}: ${brief(res.body)}`);
    const id = (
      await sql<
        { id: string }[]
      >`select a.id from agents a join principals p on p.id = a.id where p.handle = 'lead'`
    )[0]?.id;
    if (!id) throw new Error(`no agent lead after ${brief(res.body)}`);
    ids.set("lead", id);
  });
  const PROMPT =
    "Call mcp__brownie__spawn_agent with profile helper, suffix one, description 'says hello', prompt 'Reply with the word pineapple and nothing else.' Then stop.";
  const t1 = await step("1. lead calls mcp__brownie__spawn_agent", () =>
    ask(
      "lead",
      [
        PROMPT,
        `${PROMPT} Call the tool exactly once with {"profile": "helper", "suffix": "one", "description": "says hello", "prompt": "Reply with the word pineapple and nothing else."}.`,
        `You must call mcp__brownie__spawn_agent now, exactly once, with {"profile": "helper", "suffix": "one", "description": "says hello", "prompt": "Reply with the word pineapple and nothing else."}. No other tool.`,
      ],
      (es) => calls(es, SPAWN)[0],
    ),
  );
  const spawnCall = t1.got;
  const spawnRes = resultEventOf(t1.turn, spawnCall.event.callId);
  const spawnResult = resultOf(t1.turn, spawnCall.event.callId);
  say(`    lead: ${toolTrace(t1.turn)}`);

  // 2. The lead's system/init lists spawn_agent.
  const leadInit = inits.find((i) => i.handle === "lead");
  check(
    `2. lead's system/init lists ${SPAWN}`,
    Boolean(leadInit?.tools.includes(SPAWN)),
    `brownie tools: ${leadInit ? brownieTools(leadInit.tools).join(", ") : "no init seen"}`,
  );

  // 3. The tool_result arrives within 60 s of the tool_call.
  const gap = spawnRes ? (Date.parse(spawnRes.at) - Date.parse(spawnCall.at)) / 1000 : Infinity;
  check(
    "3. lead's spawn_agent tool_result arrived within 60 s of the tool_call, without an error",
    spawnResult !== undefined && !spawnResult.isError && gap <= 60,
    `gap ${gap.toFixed(1)} s (${spawnCall.at} → ${spawnRes?.at}); input ${brief(JSON.stringify(spawnCall.event.input), 200)} → ${brief(spawnResult?.text ?? "no result", 200)}`,
  );

  // 4. The helper exists, is ephemeral, its container starts, its init has no spawn tools.
  CHILD = await step(
    "4. the helper's handle (helper-one-<random>) is in the database",
    async () => {
      const h = await spawnedHandle("helper", "one");
      if (!h)
        throw new Error(
          `no agent helper-one-*; spawn result: ${brief(spawnResult?.text ?? "none")}`,
        );
      return h;
    },
  );
  const child = await step(`4. ${CHILD} exists and is ephemeral, reporting to lead`, async () => {
    const r = await childRow();
    if (!r) throw new Error(`no agent ${CHILD}`);
    ids.set(CHILD, r.id);
    if (r.kind !== "ephemeral" || r.reports_to !== idOf("lead"))
      throw new Error(`kind ${r.kind}, reports_to ${r.reports_to}`);
    return r;
  });
  if (!LOCAL)
    await step(`4. ${CHILD}'s container (label ${LABEL_AGENT_ID}) is running`, () =>
      until(
        `${CHILD}'s container`,
        async () => (await containersOf(child.id)).find((c) => c.State === "running"),
        120_000,
      ),
    );
  const childInit = await step(`4. ${CHILD}'s system/init arrived`, () =>
    until(`${CHILD}'s system/init`, async () => inits.find((i) => i.handle === CHILD), 120_000),
  );
  check(
    `4. ${CHILD}'s system/init lists ${SEND} but neither ${SPAWN} nor ${TERMINATE}`,
    childInit.tools.includes(SEND) &&
      !childInit.tools.includes(SPAWN) &&
      !childInit.tools.includes(TERMINATE),
    `brownie tools: ${brownieTools(childInit.tools).join(", ") || "none"}`,
  );

  // 5. Its first message_in is lead's brief; it answers pineapple.
  const childTurn = await step(`5. ${CHILD}'s first turn ends`, () =>
    until(
      `${CHILD}'s first turn`,
      async () => {
        const es = await since(CHILD);
        const err = es.find((e) => e.event.type === "error" && e.event.source !== "api");
        if (err) throw new Error(`${CHILD}: ${brief(JSON.stringify(err.event))}`);
        return es.some((e) => e.event.type === "turn_end" && !e.event.originKind) ? es : undefined;
      },
      240_000,
    ),
  );
  const firstIn = envelopes(childTurn)[0];
  check(
    `5. ${CHILD}'s first message_in is lead's brief`,
    Boolean(firstIn?.envs.some((m) => m.from === "lead" && /pineapple/i.test(envText(m)))),
    (firstIn?.envs ?? []).map(envBrief).join(" ; ") || "no message_in",
  );
  check(
    `5. ${CHILD}'s assistant_text contains "pineapple"`,
    /pineapple/i.test(textOf(childTurn)),
    `text: ${brief(textOf(childTurn), 200)}; tools: ${toolTrace(childTurn) || "none"}`,
  );

  // 6. The helper's text stays in its session: lead receives nothing from it (only facts reach a manager).
  await step(`6. lead receives no text from ${CHILD}`, async () => {
    const es = await since("lead", t1.turn.at(-1)?.seq ?? 0);
    const leaked = envelopes(es).flatMap((b) => b.envs.filter((m) => m.from === CHILD));
    if (leaked.length)
      throw new Error(
        `lead received ${leaked.length} envelope(s) from ${CHILD}: ${leaked.map(envBrief).join(" ; ")}`,
      );
  });

  // 7. lead terminates the helper.
  await step("7. lead is quiet before the terminate", () => quiet(["lead"]));
  const t7 = await step("7. lead calls mcp__brownie__terminate_agent", () =>
    ask(
      "lead",
      [
        `Call mcp__brownie__terminate_agent with target ${CHILD}.`,
        `Call the tool mcp__brownie__terminate_agent exactly once with {"target": "${CHILD}"}. Then stop.`,
        `You must call mcp__brownie__terminate_agent now with {"target": "${CHILD}"}. No other tool.`,
      ],
      (es) => okCalls(es, TERMINATE)[0],
    ),
  );
  const termAt = Date.parse(t7.got.at);
  say(`    lead: ${toolTrace(t7.turn)}`);
  const row = await childRow();
  check(
    `7. ${CHILD} has terminated_at`,
    Boolean(row?.terminated_at),
    `terminated_at ${row?.terminated_at}`,
  );
  const ended = await step(`7. ${CHILD}'s session ends with terminated`, () =>
    until(
      `${CHILD}'s terminated event`,
      async () => (await since(CHILD)).find((e) => e.event.type === "terminated"),
      30_000,
    ),
  );
  check(
    `7. ${CHILD}'s terminated event is by lead`,
    ended.event.type === "terminated" && ended.event.by === "lead",
    `${brief(JSON.stringify(ended.event))} at ${ended.at}`,
  );
  if (!LOCAL) {
    const gone = await until(
      `${CHILD}'s container to be removed`,
      async () => ((await containersOf(child.id)).length === 0 ? Date.now() : undefined),
      30_000,
    ).catch(() => undefined);
    check(
      `7. docker ps -a --filter label=${LABEL_AGENT_ID}=<${CHILD}> is empty within 30 s`,
      gone !== undefined,
      gone
        ? `removed ${((gone - termAt) / 1000).toFixed(1)} s after the terminate call (polled)`
        : `still there: ${JSON.stringify((await containersOf(child.id)).map((c) => c.State))}`,
    );
  }

  // ---------- Part 2: spec §17.3 with real models ----------
  say("\npart 2: the §17.3 scenario");
  // The reviewer is spawned first: its brief can't name the tech lead (not spawned yet), so it answers its sender.
  const rvArgs = () => ({
    profile: "proxy-reviewer",
    suffix: "r1",
    description: "Reviews the plan",
    prompt: `You review the plan that the tech lead writes. Do not call any tool now: reply with the text 'Waiting for the plan.' and stop. When a message arrives from the tech lead, call mcp__brownie__send_message with {"to": "<the handle it came from>", "body": "Approved ${WORD}."}, then reply with the text 'Review done: approved.' and stop.`,
  });
  const tlArgs = () => ({
    profile: "tech-lead",
    suffix: "t1",
    description: "Writes the plan",
    prompt: `You write the plan and get it reviewed by @${RV}. Do these steps now, in order. 1) Run this one command with the Bash tool: ${cloneCmd(TL_DIR)} 2) With the Write tool, create the file ${PLAN} (in that clone) with exactly this content: "${PLAN_TEXT}". 3) Call mcp__brownie__send_message with {"to": "${RV}", "body": "Please review this plan: ${PLAN_TEXT.replace(/\n/g, " ").trim()}"}. 4) Reply with the text 'Plan written; review requested.' and stop. When ${RV}'s reply arrives, call no tool: reply with the text 'Plan approved by ${RV}.' and stop.`,
  });
  const devArgs = () => ({
    profile: "developer",
    suffix: "d1",
    description: "Implements the plan",
    prompt: `Implement this plan: ${PLAN_TEXT.replace(/\n/g, " ").trim()} Do these steps now, in order. 1) Run this one command with the Bash tool: ${cloneCmd(DEV_DIR)} 2) Run this one command with the Bash tool: cd ${DEV_DIR} && git checkout -q -b impl && echo hello > hello.txt && git add hello.txt && git -c user.name=smoke -c user.email=smoke@example.invalid commit -q -m 'Implement plan ${WORD}' 3) Reply with the text 'Committed on impl.' and stop.`,
  });
  type Spawn = {
    args: () => { profile: string; suffix: string };
    set: (h: string) => void;
    get: () => string;
  };
  const rv: Spawn = { args: rvArgs, set: (h) => (RV = h), get: () => RV };
  const tl: Spawn = { args: tlArgs, set: (h) => (TL = h), get: () => TL };
  const dev: Spawn = { args: devArgs, set: (h) => (DEV = h), get: () => DEV };

  /** Asks the lead (once it is quiet) until `missing()` is empty: at most 3 prompts, each retry printed. */
  async function leadUntil<T extends string | Spawn>(
    missing: () => Promise<T[]>,
    prompt: (left: T[], n: number) => string,
  ) {
    const name = (x: T) => (typeof x === "string" ? x : x.args().profile);
    const turns: SessionEvent[] = [];
    for (let n = 0; n < 3; n++) {
      const left = await missing();
      if (!left.length) break;
      if (n > 0)
        say(
          `    retry ${n}: lead did not follow the prompt for ${left.map(name).join(", ")}; tightened prompt sent`,
        );
      await quiet(["lead"]);
      const s = await send("lead", prompt(left, n));
      turns.push(...(await turnOf("lead", s.id, s.from)));
    }
    const left = await missing();
    if (left.length)
      throw new Error(
        `still missing ${left.map(name).join(", ")} after retries; tools: ${toolTrace(turns) || "none"}; reply: ${brief(textOf(turns))}`,
      );
    return turns;
  }
  const spawnPrompt = (left: Spawn[], n: number) =>
    n === 0
      ? `Call mcp__brownie__spawn_agent ${left.length === 1 ? "once" : `${left.length} times, in this order`}, with exactly these arguments: ${left.map((x) => JSON.stringify(x.args())).join(" ; then ")}. Then stop.`
      : `You must call mcp__brownie__spawn_agent now, once for each of these argument objects, copied exactly: ${left.map((x) => JSON.stringify(x.args())).join(" ; ")}. No other tool.`;
  /** The spawns that don't exist yet; for the ones that do, records the handle (random suffix included) and id. */
  const notSpawned = async (spawns: Spawn[]) => {
    const left = [];
    for (const x of spawns) {
      const { profile, suffix } = x.args();
      const h = await spawnedHandle(profile, suffix);
      const r = h ? await agentRow(h) : undefined;
      if (h && r) {
        x.set(h);
        ids.set(h, r.id);
      } else left.push(x);
    }
    return left;
  };
  const isEphemeralChild = async (handle: string) => {
    const r = await agentRow(handle);
    if (!r) throw new Error(`no agent ${handle}`);
    if (r.kind !== "ephemeral" || r.reports_to !== idOf("lead"))
      throw new Error(`${handle}: kind ${r.kind}, reports_to ${r.reports_to}`);
  };

  // 8. The lead spawns the pair (the reviewer first, so it exists when the tech lead messages it).
  // Two prompts: the tech lead's brief needs the reviewer's real handle, which exists only once it is spawned.
  const t8a = await step("8. lead spawns the proxy-reviewer", () =>
    leadUntil(() => notSpawned([rv]), spawnPrompt),
  );
  const t8b = await step(`8. lead spawns the tech-lead (its brief names ${RV})`, () =>
    leadUntil(() => notSpawned([tl]), spawnPrompt),
  );
  const t8 = [...t8a, ...t8b];
  say(`    lead: ${toolTrace(t8)}`);
  for (const s of [RV, TL])
    await step(`8. ${s} is ephemeral, reporting to lead`, () => isEphemeralChild(s));
  // The tech lead clones the repo as it starts: the daemon joins its network as soon as the container is there.
  const tlServed = serveRepo(TL);
  tlServed.catch(() => undefined);

  // 9. They message each other and the plan lands in the tech lead's clone.
  await step(`9. the repo is served on ${TL}'s own network as repo`, () => tlServed);
  const planExists = async () => {
    try {
      await inAgent(TL, ["/usr/bin/test", "-f", PLAN]);
      return true;
    } catch {
      return false;
    }
  };
  const exchange = await step(
    `9. ${TL} and ${RV} message each other (send_message both ways) and ${PLAN} exists in ${TL}'s clone`,
    () =>
      until(
        "the pair's exchange and plan.md",
        async () => {
          for (const s of [TL, RV]) {
            const err = (await since(s)).find(
              (e) => e.event.type === "error" && e.event.source !== "api",
            );
            if (err) throw new Error(`${s}: ${brief(JSON.stringify(err.event))}`);
          }
          const tl = await since(TL);
          const rv = await since(RV);
          const a = sendsTo(tl, RV)[0];
          const b = sendsTo(rv, TL)[0];
          return a && b && (await planExists()) ? { tl, rv, a, b } : undefined;
        },
        420_000,
        2000,
      ).catch(async (e) => {
        say(`    ${TL}: ${toolTrace(await since(TL)) || "no tools"}`);
        say(`    ${RV}: ${toolTrace(await since(RV)) || "no tools"}`);
        say(`    plan.md exists: ${await planExists()}`);
        throw e;
      }),
  );
  say(`    ${TL}: ${toolTrace(exchange.tl)}`);
  say(`    ${RV}: ${toolTrace(exchange.rv)}`);
  const planText = await inAgent(TL, ["/bin/cat", PLAN]);
  check(
    `9. plan.md in ${TL}'s clone holds the plan (# Plan ${WORD})`,
    planText.includes(`# Plan ${WORD}`),
    brief(planText),
  );
  check(
    `9. ${TL}'s clone is of the served repo (README.md from its first commit)`,
    (await gitIn(TL, TL_DIR, "show", "main:README.md")).includes("# app"),
  );
  const rvIn = envelopes(exchange.rv).flatMap((b) => b.envs);
  check(
    `9. ${RV} received ${TL}'s message with the plan's text (Plan ${WORD})`,
    rvIn.some((m) => m.kind === "message" && m.from === TL && envText(m).includes(`Plan ${WORD}`)),
    rvIn.map(envBrief).join(" ; "),
  );

  // Let the pair finish their turns before terminating them.
  await step(`10. ${TL}, ${RV} and lead are quiet`, () => quiet([TL, RV, "lead"]));
  // The repo leaves the tech lead's network before the lead terminates it: the network can't go while it is attached.
  await step(`10. the repo is taken off ${TL}'s network`, () => unserveRepo(TL));

  // 11. The lead terminates both.
  const terminated = async (handles: string[]) => {
    const left = [];
    for (const s of handles) if (!(await agentRow(s))?.terminated_at) left.push(s);
    return left;
  };
  const t11 = await step(
    `11. lead terminates ${TL} and ${RV} with mcp__brownie__terminate_agent`,
    () =>
      leadUntil(
        () => terminated([TL, RV]),
        (left, n) =>
          n === 0
            ? `Call mcp__brownie__terminate_agent for each of: ${left.map((s) => JSON.stringify({ target: s })).join(" and ")}. Then stop.`
            : `You must call mcp__brownie__terminate_agent now, once with each of ${left.map((s) => JSON.stringify({ target: s })).join(" and ")}. No other tool.`,
      ),
  );
  say(`    lead: ${toolTrace(t11)}`);
  for (const s of [TL, RV]) {
    const ev = await step(`11. ${s}'s session ends with terminated by lead`, () =>
      until(
        `${s}'s terminated event`,
        async () => (await since(s)).find((e) => e.event.type === "terminated"),
        30_000,
      ),
    );
    check(
      `11. ${s}'s terminated event is by lead`,
      ev.event.type === "terminated" && ev.event.by === "lead",
      `${brief(JSON.stringify(ev.event))} at ${ev.at}`,
    );
    if (!LOCAL) {
      const id = idOf(s);
      const gone = await until(
        `${s}'s container to be removed`,
        async () => (await containersOf(id)).length === 0,
        30_000,
      ).catch(() => false);
      check(
        `11. no container left for ${s} (label ${LABEL_AGENT_ID}) within 30 s`,
        gone,
        gone ? undefined : JSON.stringify((await containersOf(id)).map((c) => c.State)),
      );
    }
  }

  // 12. The lead spawns the developer with the plan's path.
  const t12 = await step("12. lead spawns the developer with the plan", () =>
    leadUntil(() => notSpawned([dev]), spawnPrompt),
  );
  say(`    lead: ${toolTrace(t12)}`);
  await step(`12. ${DEV} is ephemeral, reporting to lead`, () => isEphemeralChild(DEV));
  const devServed = serveRepo(DEV);
  devServed.catch(() => undefined);
  await step(`12. the repo is served on ${DEV}'s own network as repo`, () => devServed);
  const devFirst = await step(`12. ${DEV}'s first message_in arrived`, () =>
    until(`${DEV}'s first message_in`, async () => envelopes(await since(DEV))[0], 180_000),
  );
  check(
    `12. ${DEV}'s first message_in is lead's brief with the plan's text`,
    devFirst.envs.some((m) => m.from === "lead" && envText(m).includes(`Plan ${WORD}`)),
    devFirst.envs.map(envBrief).join(" ; "),
  );

  // 13. The developer commits on a branch in its clone of the repo.
  await step(`13. a commit exists on branch impl in ${DEV}'s clone`, () =>
    until(
      "the developer's commit",
      async () => {
        const err = (await since(DEV)).find(
          (e) => e.event.type === "error" && e.event.source !== "api",
        );
        if (err) throw new Error(`${DEV}: ${brief(JSON.stringify(err.event))}`);
        try {
          if (Number((await gitIn(DEV, DEV_DIR, "rev-list", "--count", "main..impl")).trim()) > 0)
            return true;
        } catch {}
        return undefined;
      },
      300_000,
      2000,
    ).catch(async (e) => {
      say(`    ${DEV}: ${toolTrace(await since(DEV)) || "no tools"}`);
      throw e;
    }),
  );
  say(
    `    branch impl in ${DEV}'s clone: ${(await gitIn(DEV, DEV_DIR, "log", "-1", "--format=%h author=%an %s", "impl")).trim()}`,
  );
  say(`    ${DEV}: ${toolTrace(await since(DEV))}`);

  // 15. A human terminates the developer through the UI route; its container goes too.
  await step(`15. ${DEV} is quiet`, () => quiet([DEV]));
  // The repo leaves the developer's network and is removed, with its volume, before the developer's own removal.
  await step(`15. the repo is taken off ${DEV}'s network and removed`, () => dropRepo());
  check(
    "15. the repo container and its volume are gone",
    (await docker.findContainer(`${TEST_PREFIX}-repo`)) === undefined &&
      (await docker.volumeInspect(`${TEST_PREFIX}-repo`)) === undefined,
  );
  await step(`15. @or terminates ${DEV} through POST /api/agents/${DEV}/terminate`, async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/agents/${refOf(idOf(DEV))}/terminate`,
      headers: { cookie: or.cookie, origin: app.config.publicOrigin },
    });
    if (res.statusCode >= 300) throw new Error(`${res.statusCode}: ${brief(res.body)}`);
  });
  if (!LOCAL) {
    const id = idOf(DEV);
    const gone = await until(
      `${DEV}'s container to be removed`,
      async () => (await containersOf(id)).length === 0,
      30_000,
    ).catch(() => false);
    check(`15. no container left for ${DEV} within 30 s`, gone);
  }
  if (LOCAL)
    check(
      "15. the developer's clone and branch are kept after termination",
      (await gitIn(DEV, DEV_DIR, "branch", "--list", "impl")).trim() !== "",
      DEV_DIR.replace(root, "<tmp>"),
    );
} catch (err) {
  if (!(err instanceof StopRun))
    fail(
      "unexpected error",
      redact(err instanceof Error ? (err.stack ?? err.message) : String(err)),
    );
} finally {
  if (serverWarnings.length)
    say(`\nserver warnings (redacted):\n  ${serverWarnings.slice(-15).join("\n  ")}`);
  await cleanup();
}

console.log(failures ? `\nSmoke FAILED (${failures} failed).` : "\nSmoke passed.");
process.exit(failures ? 1 : 0);
