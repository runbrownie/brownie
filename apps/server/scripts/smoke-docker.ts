// Live Docker check for S5 (spec §18.5). Not part of `pnpm test`.
// Needs Postgres (pnpm compose up -d), Docker with the local image brownie-base:dev, a real `claude` on the
// host PATH (credential verification runs there), the CLI bundle (pnpm build) and the
// OAuth token in ~/.brownie-spike/oauth-token. The token is read from that file at run time into a Brownie
// credential and is never printed: everything this script prints goes through `redact`.
// Uses a throwaway database, a temp BROWNIE_HOME, a temp git repo and a host skill; the server
// listens on 127.0.0.1 (Docker Desktop reaches it at host.docker.internal; on plain Linux set HOST per the README).
// Model: haiku. Warm window: 1 minute.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net, { type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createDb, MIGRATIONS_DIR, migrate } from "@brownie/db";
import { createTestDatabase } from "@brownie/db/testing";
import { type AnyEvent, refOf, type SessionEvent } from "@brownie/shared";
import Docker from "dockerode";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { SYSTEM } from "../src/principals/viewer.ts";
import { writeProfileFiles } from "../src/profiles/testing/profile-files.ts";
import { LABEL_AGENT_ID } from "../src/runners/isolation/docker/container-spec.ts";
import { dockerodeClient } from "../src/runtime/docker/client.ts";
import { A_HUMAN, principalSql, testRef } from "../src/test/principals.ts";
import { agentConfigDir, agentWorkdir } from "../src/workspace/paths.ts";
import { byHandle } from "./by-handle.ts";

const IMAGE = "brownie-base:dev";
const HANDLE = "smoke-dock";
const TOKEN_FILE = path.join(homedir(), ".brownie-spike", "oauth-token");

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
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]");
const say = (s: string) => console.log(redact(s));
let failures = 0;
const ok = (name: string, detail?: string) => say(`✔ ${name}${detail ? `\n    ${detail}` : ""}`);
const fail = (name: string, detail?: string) => {
  failures++;
  say(`✘ ${name}${detail ? `\n    ${detail}` : ""}`);
};
/** Prints the evidence on a pass too: the PR keeps this output. */
const check = (name: string, cond: boolean, detail?: string) =>
  cond ? ok(name, detail) : fail(name, detail);
class StopRun extends Error {}
/** A required step: on a throw it prints ✘ and stops the run (later steps depend on it). */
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
/** Required checks: stop the run when one fails, since the next steps build on it. */
const must = (name: string, cond: boolean, detail?: string) => {
  check(name, cond, detail);
  if (!cond) throw new StopRun();
};

// ---------- temp dirs ----------
// realpath: macOS tmpdir is a /var symlink; Brownie works with canonical paths (spec §10).
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-smoke-docker-")));
const brownieHome = path.join(root, "home");
const hostClaudeDir = path.join(root, "host-claude");
const hostSkillsDir = path.join(hostClaudeDir, "skills");
const repoDir = path.join(root, "smoke-repo");
const WORD = `OSPREY-${randomBytes(3).toString("hex").toUpperCase()}`;
const HERON_FACT = "HERON-DOCKER-OK";

// ---------- system/init capture and warnings from the server log (pino JSON lines, never printed raw) ----------
interface Init {
  skills: string[];
  cwd: string;
  model: string;
}
const inits: Init[] = [];
const serverWarnings: string[] = [];
const logStream = new Writable({
  write(chunk, _enc, cb) {
    for (const raw of String(chunk).split("\n")) {
      if (!raw.trim()) continue;
      try {
        const o = JSON.parse(raw) as Record<string, unknown> & {
          level?: number;
          line?: unknown;
          msg?: unknown;
          err?: unknown;
        };
        if (typeof o.line === "string" && o.line.includes('"subtype":"init"')) {
          const j = JSON.parse(o.line);
          if (j.type === "system" && j.subtype === "init")
            inits.push({
              skills: Array.isArray(j.skills) ? j.skills.map(String) : [],
              cwd: String(j.cwd ?? ""),
              model: String(j.model ?? ""),
            });
        }
        if ((o.level ?? 0) >= 40) {
          // The record's structured fields (pino's own bookkeeping left out), so a warning's `entry` is visible.
          const { level: _l, time: _t, pid: _p, hostname: _h, msg: _m, err: _e, ...fields } = o;
          serverWarnings.push(
            redact(
              `${o.msg ?? ""} ${o.err ? redact(JSON.stringify(o.err)).slice(0, 400) : ""} ${redact(JSON.stringify(fields)).slice(0, 600)}`,
            ),
          );
        }
      } catch {}
    }
    cb();
  },
});

// ---------- app and cleanup ----------
let app!: Awaited<ReturnType<typeof buildApp>>;
let appBuilt = false;
let agentId = "";
let tdb: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
let closeDb: (() => Promise<void>) | undefined;
let cleaned: Promise<void> | undefined;
const dk = new Docker();
const client = dockerodeClient();

function cleanup(): Promise<void> {
  cleaned ??= (async () => {
    if (appBuilt) {
      let closeErr = "";
      await app.close().catch((e) => {
        closeErr = String(e);
      });
      if (closeErr) fail("cleanup: closing the app failed", closeErr);
    }
    // Throwaway agent: remove its container (by label, so only this run's agent is touched).
    if (agentId) {
      try {
        const listed = await dk.listContainers({
          all: true,
          filters: { label: [`${LABEL_AGENT_ID}=${agentId}`] },
        });
        for (const c of listed) await dk.getContainer(c.Id).remove({ force: true });
      } catch (e) {
        console.error(redact(`cleanup: removing the container failed: ${e}`));
      }
    }
    try {
      await closeDb?.();
    } catch (e) {
      console.error(`cleanup: closing the db pool failed: ${e}`);
    }
    try {
      await tdb?.drop();
    } catch (e) {
      console.error(`cleanup: dropping the throwaway database failed: ${e}`);
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (e) {
      console.error(`cleanup: removing ${root} failed: ${e}`);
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

const all = async (): Promise<SessionEvent[]> => app.store.after(agentId, 0, 10_000);
const since = async (seq: number): Promise<SessionEvent[]> => app.store.after(agentId, seq, 10_000);
const lastSeq = async () => (await all()).at(-1)?.seq ?? 0;
const evs = (list: SessionEvent[]) => list.map((e) => e.event as AnyEvent);
const textOf = (es: AnyEvent[]) =>
  es.flatMap((e) => (e.type === "assistant_text" ? [e.text] : [])).join("\n");
const toolTrace = (es: AnyEvent[]) =>
  es
    .flatMap((e) =>
      e.type === "tool_call"
        ? [`${e.name}(${brief(JSON.stringify(e.input), 160)})`]
        : e.type === "tool_result"
          ? [`→${e.isError ? " ERROR" : ""} ${brief(e.text, 160)}`]
          : [],
    )
    .join(" | ");
const lifecycle = (es: AnyEvent[]) =>
  es
    .filter((e) =>
      [
        "process_started",
        "container",
        "exited",
        "cleanup",
        "hibernated",
        "background_work_lost",
        "error",
        "stop_escalated",
      ].includes(e.type),
    )
    .map((e) => brief(JSON.stringify(e), 200))
    .join("\n    ");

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

/** Sends a human message and waits for the turn it starts (the first origin-less turn_end after it). */
async function turn(body: string, ms = 240_000): Promise<{ from: number; events: AnyEvent[] }> {
  const from = await lastSeq();
  const rt = await byHandle(app, HANDLE);
  if (!rt) throw new Error(`no runtime for ${HANDLE}`);
  const [sent] = (
    await app.router.send({ userId: "smoke", handle: "smoke" }, [HANDLE], body, false)
  ).results;
  if (!sent || sent.status === "refused" || sent.status === "start_failed")
    throw new Error(
      `send to ${HANDLE} failed: ${sent?.status === "refused" ? sent.reason : sent?.note}`,
    );
  const got = await until(
    "the turn to end",
    async () => {
      const es = evs(await since(from));
      const err = es.find((e) => e.type === "error" && e.source !== "api");
      if (err) throw new Error(`start failed: ${brief(JSON.stringify(err))}`);
      return es.some((e) => e.type === "turn_end" && !e.originKind) ? es : undefined;
    },
    ms,
  );
  return { from, events: got };
}

/** The agent's container, found by its agent-id label (its name carries the server id). */
const inspect = async () => {
  const [c] = await dk.listContainers({
    all: true,
    filters: { label: [`${LABEL_AGENT_ID}=${agentId}`] },
  });
  if (!c) throw new Error("the agent has no container");
  return dk.getContainer(c.Id).inspect();
};
const exec = async (cmd: string[], user = "agent") =>
  client.execRun((await inspect()).Id, { cmd, user });
/** pid, comm, start time (clock ticks since boot: shared with the host kernel) and command line. */
const LIST_PROCS = [
  "for p in /proc/[0-9]*; do",
  'printf "%s\\t%s\\t%s\\t%s\\n" "$(basename $p)" "$(cat $p/comm 2>/dev/null)"',
  '"$(cut -d" " -f22 $p/stat 2>/dev/null)" "$(tr "\\0" " " < $p/cmdline 2>/dev/null)"; done',
].join(" ");
async function procs() {
  const r = await exec(["sh", "-c", LIST_PROCS], "root");
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [pid, comm, start, cmd] = l.split("\t");
      return { pid: Number(pid), comm: comm ?? "", start: start ?? "", cmd: (cmd ?? "").trim() };
    });
}

/** A profile in the built app's database (its documents), with any tree paths on disk. */
function writeProfile(name: string, files: Record<string, string>) {
  return writeProfileFiles(app.db, brownieHome, name, files);
}

try {
  // 0. Setup (inside the try so a failure here still cleans up).
  const port = await freePort();
  tdb = await createTestDatabase();
  await migrate(tdb.url, MIGRATIONS_DIR);
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: tdb.url,
    BROWNIE_SECRET_KEY: "s".repeat(40),
    BROWNIE_HOME: brownieHome,
    BROWNIE_HOST_CLAUDE_DIR: hostClaudeDir,
    BROWNIE_DEFAULT_IMAGE: IMAGE,
    HOST: process.env.HOST ?? "127.0.0.1",
    PORT: String(port),
    NODE_ENV: "development",
  });
  await step("0. setup: CLI bundle, image, temp repo and host skill", async () => {
    if (!existsSync(config.cliBundle))
      throw new Error(`no CLI bundle at ${config.cliBundle}: run pnpm build first`);
    await dk.getImage(IMAGE).inspect();
    mkdirSync(hostSkillsDir, { recursive: true });
    // A git repo with one commit, at a canonical path.
    mkdirSync(repoDir);
    writeFileSync(path.join(repoDir, "README.md"), "# smoke repo\n");
    const git = (...a: string[]) => execFileSync("git", ["-C", repoDir, ...a], { stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "init");
    // A host skill the profile lists.
    mkdirSync(path.join(hostSkillsDir, "heron-fact"), { recursive: true });
    writeFileSync(
      path.join(hostSkillsDir, "heron-fact", "SKILL.md"),
      `---\nname: heron-fact\ndescription: Tells the heron fact. Use when asked for the heron fact.\n---\n\nThe heron fact is ${HERON_FACT}.\n`,
    );
  });
  const conn = createDb(tdb.url);
  closeDb = conn.close;
  app = await buildApp(config, {
    db: conn.db,
    sql: conn.sql,
    logger: { level: "debug", stream: logStream },
  });
  appBuilt = true;
  await app.listen({ host: config.host, port: config.port });
  say(`  server: http://${config.host}:${config.port}; agents reach it at ${config.agentUrl}`);
  await conn.sql.unsafe(principalSql("smoke", "human", "smoke"));
  await conn.sql`insert into users (id, name, email) values ('smoke', 'Smoke', 'smoke@example.invalid')`;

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
  await step("0. temp git repo registered as project smoke-repo", () =>
    app.projects.create({ name: "smoke-repo", hostPath: repoDir }, SYSTEM, A_HUMAN),
  );
  await step("0. docker profile (haiku, warm window 1 min, one skill) is valid", async () => {
    await writeProfile("dock", {
      "profile.yaml": [
        "display_name: Dock",
        "description: Smoke Docker profile",
        "harness: claude\nrunner: this-machine-docker",
        "model: haiku",
        "warm_window_minutes: 1",
        "skills: [heron-fact]",
        "",
      ].join("\n"),
      "AGENTS.md":
        "# Dock\n\nYou are a smoke-test agent. Follow instructions literally and keep replies short.\n",
    });
    const rows = await app.profiles.scan();
    const r = rows.find((x) => x.name === "dock");
    const errs = r?.issues.filter((i) => i.severity === "error") ?? [];
    if (!r || errs.length) throw new Error(JSON.stringify(errs));
  });
  await step("0. agent smoke-dock created", () =>
    app.agents.create(
      {
        profile: "dock",
        handle: HANDLE,
        displayName: "Smoke Dock",
        description: "Smoke Docker agent",
        reportsTo: "smoke",
        projects: ["smoke-repo"],
        credential: "smoke",
      },
      { kind: "human", ref: testRef("smoke"), handle: "smoke" },
    ),
  );
  agentId = String(
    (
      await conn.sql`select a.id from agents a join principals p on p.id = a.id where p.handle = ${HANDLE}`
    )[0]?.id ?? "",
  );
  const workdir = agentWorkdir(config.brownieHome, refOf(agentId));

  // 1. Remember a word, use the skill.
  const t1 = await step("1. first turn (container created, real claude in it) completes", () =>
    turn(
      [
        `Remember this word for later: ${WORD}. Keep it in this conversation only: do not write it to any file or memory.`,
        "Then use the heron-fact skill and say the heron fact.",
      ].join("\n"),
    ),
  );
  const created = t1.events.find((e) => e.type === "container");
  check(
    "1. container created from brownie-base:dev",
    created?.type === "container" && created.action === "created" && created.image === IMAGE,
    brief(JSON.stringify(created)),
  );
  const init = inits.at(-1);
  check(
    "1. system/init lists the heron-fact skill, cwd = the workdir",
    Boolean(init) &&
      (init?.skills ?? []).some((s) => s.includes("heron-fact")) &&
      init?.cwd === workdir,
    `heron skills: ${(init?.skills ?? []).filter((s) => s.includes("heron")).join(", ")}; cwd: ${init?.cwd}; model: ${init?.model}`,
  );
  const t1Text = textOf(t1.events);
  // The behaviour, not the wording: the model may use the skill without naming it.
  const skillCall = t1.events.find(
    (e) =>
      e.type === "tool_call" &&
      e.name === "Skill" &&
      (e.input as { skill?: unknown } | null)?.skill === "heron-fact",
  );
  check(
    "1. the agent called the Skill tool for heron-fact and the reply has the heron fact",
    Boolean(skillCall) && t1Text.includes(HERON_FACT),
    `skill call: ${skillCall ? "yes" : "no"}; reply: ${brief(t1Text)}`,
  );
  // AC1 must prove the resumed session, not a file: nothing outside the conversation may hold the word.
  // The agent's own send_message reply is conversation (since S6 a reply goes through it), so it is not a leak.
  const t1Writes = t1.events.filter(
    (e) =>
      e.type === "tool_call" &&
      !e.name.endsWith("send_message") &&
      JSON.stringify(e.input).includes(WORD),
  );
  check(
    "1. the word was not written anywhere (no tool call carries it)",
    t1Writes.length === 0,
    `tools: ${toolTrace(t1.events) || "none"}`,
  );

  // 1b. Spec §10.3: the agent's config/ is never mounted. Run while the container is still warm from turn 1.
  // The in-container `test ! -e` proves something only because the workspace is mounted at its host path, so that is
  // asserted first. This agent has no bundled skills, so no mount source may be at or under config/ at all.
  // To see this step fail (once, by hand): in src/workspace/mounts.ts add
  // `{ source: path.join(path.dirname(i.workdir), "config"), target: path.join(path.dirname(i.workdir), "config"),
  // readOnly: true }` to `buildMounts` and make `checkMounts` return `mounts` as its first line; run, then revert.
  const configDir = agentConfigDir(config.brownieHome, refOf(agentId));
  const STEP_1B = "1b. config/ is not visible in the container";
  must(`${STEP_1B}: config/ exists on the host`, existsSync(configDir), configDir);
  const wsDir = await exec(["test", "-d", workdir]);
  must(
    `${STEP_1B}: the workspace is mounted at its host path`,
    wsDir.code === 0,
    `test -d ${workdir} → exit ${wsDir.code}`,
  );
  const noConfig = await exec(["sh", "-c", `test ! -e '${configDir}'`]);
  check(
    `${STEP_1B}: config/ doesn't exist inside`,
    noConfig.code === 0,
    `test ! -e ${configDir} → exit ${noConfig.code}`,
  );
  const lsWs = await exec(["ls", workdir]);
  check(
    `${STEP_1B}: ls of the workspace succeeds`,
    lsWs.code === 0,
    `ls ${workdir} → exit ${lsWs.code}: ${brief(lsWs.stdout)}`,
  );
  const sources = ((await inspect()).Mounts ?? []).map((m) => m.Source ?? "");
  const configMounts = sources.filter(
    (s) => s === configDir || s.startsWith(`${configDir}${path.sep}`),
  );
  check(
    `${STEP_1B}: docker inspect shows no mount source at or under config/`,
    sources.length > 0 && configMounts.length === 0,
    `mount sources: ${sources.join(", ")}`,
  );

  // 2. Hibernate after the 1-minute warm window; the container is stopped (kept).
  const hib = await step("2. hibernates after the warm window (≤ 3 min)", () =>
    until(
      "hibernated{warm_window}",
      async () =>
        evs(await since(t1.from)).find(
          (e) => e.type === "hibernated" && e.reason === "warm_window",
        ),
      180_000,
      1000,
    ),
  );
  say(`    ${brief(JSON.stringify(hib))}`);
  const afterHib = await inspect();
  check(
    "2. container stopped, not removed",
    afterHib.State.Running === false,
    `state: ${afterHib.State.Status}; id ${afterHib.Id.slice(0, 12)}`,
  );
  const status2 = (await byHandle(app, HANDLE))?.live().status;
  check("2. status hibernated", status2 === "hibernated", `status: ${status2}`);

  // 3. AC1: a message wakes it; it recalls the word.
  const t3 = await step("3. message wakes the agent and the turn completes", () =>
    turn("What is the word I asked you to remember earlier? Reply with only that word."),
  );
  const ps3 = t3.events.find((e) => e.type === "process_started");
  const c3 = t3.events.find((e) => e.type === "container");
  check(
    "3. container started again (same container) and the session resumed",
    c3?.type === "container" &&
      c3.action === "started" &&
      ps3?.type === "process_started" &&
      ps3.resumed === true &&
      (await inspect()).Id === afterHib.Id,
    `${brief(JSON.stringify(c3))}; ${brief(JSON.stringify(ps3))}`,
  );
  const t3Text = textOf(t3.events);
  check(
    "3. AC1: recalls the word from before hibernation",
    t3Text.includes(WORD),
    `reply: ${brief(t3Text)}`,
  );

  // 4. AC5: a file in the granted repo and a worktree; owner and `git worktree list` parity.
  // In the agent's own worktree: Brownie's CLAUDE.md tells agents not to change the main checkout.
  const wt = path.join(repoDir, ".worktrees", "smoke-wt");
  const ownedFile = path.join(wt, "smoke-owned.txt");
  const t4 = await step(
    "4. agent creates a worktree in the granted repo and writes a file in it",
    () =>
      turn(
        [
          "Run this one Bash command exactly as written, in a single Bash call, then reply DONE:",
          `git -C ${repoDir} worktree add -q -b smoke-wt ${wt} && echo SMOKE-OWNED > ${ownedFile}`,
        ].join("\n"),
      ),
  );
  const uid = process.getuid?.() ?? -1;
  const gid = process.getgid?.() ?? -1;
  say(`    tools: ${toolTrace(t4.events)}`);
  say(`    reply: ${brief(textOf(t4.events))}`);
  say(
    `    events: ${t4.events.map((e) => (e.type === "turn_end" ? `turn_end(${JSON.stringify(e)})` : e.type)).join(", ")}`,
  );
  const fst = existsSync(ownedFile) ? statSync(ownedFile) : undefined;
  check(
    "4. AC5: host stat owner of the agent's file = id -u (and the group = id -g)",
    fst?.uid === uid && fst?.gid === gid,
    `file uid:gid ${fst?.uid}:${fst?.gid}; host id -u:-g ${uid}:${gid}`,
  );
  const inUid = (await exec(["stat", "-c", "%u:%g", ownedFile])).stdout.trim();
  const ctrUid = (await exec(["id", "-u"])).stdout.trim();
  check(
    "4. AC5: in the container the file is owned by the host uid and the agent user is the host uid",
    inUid === `${uid}:${gid}` && ctrUid === String(uid),
    `container stat ${inUid}; container id -u ${ctrUid}`,
  );
  const hostList = execFileSync("git", ["-C", repoDir, "worktree", "list"]).toString();
  const ctrList = (await exec(["git", "-C", repoDir, "worktree", "list"])).stdout;
  check(
    "4. AC5: git worktree list is the same on the host and in the container",
    hostList === ctrList && hostList.includes(wt),
    `host:\n      ${hostList.trim().split("\n").join("\n      ")}\n    container:\n      ${ctrList.trim().split("\n").join("\n      ")}`,
  );

  // 5. AC2: a background `sleep 600` keeps the agent awake past the warm window.
  const t5 = await step("5. agent starts a background sleep 600", () =>
    turn(
      [
        "Start this exact Bash command in the background (Bash tool with run_in_background: true): sleep 600",
        "Use the description 'sleep 600'. Do not wait for it, do not check on it, do not stop it.",
        "Reply STARTED as soon as it is running.",
      ].join("\n"),
    ),
  );
  const bgStarted = t5.events.find((e) => e.type === "background_task_started");
  must(
    "5. background_task_started for the sleep",
    bgStarted?.type === "background_task_started",
    `${brief(JSON.stringify(bgStarted))}; tools: ${toolTrace(t5.events)}`,
  );
  const waitFrom = await lastSeq();
  const waitStart = Date.now();
  say("    waiting 80 s (warm window 60 s + 20 s)…");
  await sleep(80_000);
  const rt5 = await byHandle(app, HANDLE);
  const live5 = rt5?.live();
  const hib5 = evs(await since(waitFrom)).filter((e) => e.type === "hibernated");
  const sleepTasks = (live5?.background.tasks ?? []).filter((t) =>
    /sleep/i.test(t.description ?? ""),
  );
  const running5 = (await inspect()).State.Running;
  check(
    `5. AC2: still running ${Math.round((Date.now() - waitStart) / 1000)} s later (no hibernate), waiting on the sleep`,
    hib5.length === 0 &&
      live5?.status !== "hibernated" &&
      running5 === true &&
      sleepTasks.length === 1,
    `status: ${live5?.status}; container running: ${running5}; hibernated events: ${hib5.length}; background: ${brief(JSON.stringify(live5?.background))}`,
  );
  const sleepProc = (await procs()).find((p) => p.cmd === "sleep 600");
  must(
    "5. the sleep 600 runs in the container",
    Boolean(sleepProc),
    brief(JSON.stringify(sleepProc)),
  );

  // 6. Brownie is reachable from the container (spec §11.6). Since the messaging work BROWNIE_URL names the
  // agent listener, whose /api/status answers the version only (no database check).
  const curl = await exec(["curl", "-s", "--max-time", "10", `${config.agentUrl}/api/status`]);
  let statusBody: { version?: unknown; db?: unknown } = {};
  try {
    statusBody = JSON.parse(curl.stdout);
  } catch {}
  check(
    "6. curl $BROWNIE_URL/api/status from the container answers",
    curl.code === 0 && statusBody.db === undefined && typeof statusBody.version === "string",
    `GET ${config.agentUrl}/api/status → exit ${curl.code}: ${brief(curl.stdout)}`,
  );

  // 7. No sudo in agent containers (Q11b).
  const sudo = await exec(["sudo", "-n", "true"]);
  check(
    "7. sudo -n true fails in the container",
    sudo.code !== 0,
    `exit code ${sudo.code}: ${brief(sudo.stdout)}`,
  );

  // 8. AC4: SIGKILL of Claude in the container.
  const crashFrom = await lastSeq();
  const startedBefore = (await inspect()).State.StartedAt;
  const kill = await exec(["pkill", "-KILL", "-x", "claude"]);
  must("8. docker exec … pkill -KILL -x claude", kill.code === 0, `exit code ${kill.code}`);
  const recovered = await step("8. one notice-led resume completes (≤ 4 min)", () =>
    until(
      "the recovery turn",
      async () => {
        const es = evs(await since(crashFrom));
        const ps = es.findIndex((e) => e.type === "process_started");
        if (ps === -1) return undefined;
        return es.slice(ps).some((e) => e.type === "turn_end" && !e.originKind) ? es : undefined;
      },
      240_000,
    ),
  );
  // Give a second (wrong) resume time to show up before counting.
  await sleep(10_000);
  const crashEvents = evs(await since(crashFrom));
  say(`    events since the kill:\n    ${lifecycle(crashEvents)}`);
  const exited = recovered.find((e) => e.type === "exited");
  check(
    "8. exited unexpectedly (a crash)",
    exited?.type === "exited" && exited.expected === false,
    brief(JSON.stringify(exited)),
  );
  const cleanupEv = recovered.find((e) => e.type === "cleanup");
  const startedAfter = (await inspect()).State.StartedAt;
  check(
    "8. container stopped after the crash (cleanup event; started again for the resume)",
    cleanupEv?.type === "cleanup" &&
      cleanupEv.container === "stopped" &&
      startedAfter !== startedBefore,
    `${brief(JSON.stringify(cleanupEv))}; StartedAt ${startedBefore} → ${startedAfter}`,
  );
  const procsAfter = await procs();
  const oldSleep = procsAfter.find((p) => p.cmd === "sleep 600" && p.start === sleepProc?.start);
  check(
    "8. the background sleep 600 is gone",
    !oldSleep,
    `old sleep (start ${sleepProc?.start}): ${oldSleep ? "still running" : "gone"}; sleeps now: ${procsAfter.filter((p) => p.cmd.startsWith("sleep 600")).length}`,
  );
  const lost = recovered.find((e) => e.type === "background_work_lost");
  check(
    "8. background_work_lost{crash} names the sleep",
    lost?.type === "background_work_lost" &&
      lost.reason === "crash" &&
      lost.tasks.some((t) => /sleep/i.test(t.description ?? "")),
    brief(JSON.stringify(lost)),
  );
  const starts = crashEvents.filter((e) => e.type === "process_started");
  check(
    "8. exactly one automatic resume (process_started{crash_recovery, resumed})",
    starts.length === 1 &&
      starts[0]?.type === "process_started" &&
      starts[0].reason === "crash_recovery" &&
      starts[0].resumed === true,
    starts.map((s) => JSON.stringify(s)).join(", "),
  );
  const firstIn = recovered.find((e) => e.type === "message_in");
  const first = firstIn?.type === "message_in" ? firstIn.messages[0] : undefined;
  check(
    "8. the resume's first batch begins with the @brownie crash notice",
    first?.kind === "system" &&
      first.from === "@brownie" &&
      first.body.startsWith("Your previous process stopped unexpectedly"),
    brief(JSON.stringify(first)),
  );
  const claudes = procsAfter.filter((p) => p.comm === "claude");
  const live8 = (await byHandle(app, HANDLE))?.live();
  check(
    "8. the agent recovered: not errored, one claude in the container",
    live8?.status !== "errored" && claudes.length === 1,
    `status: ${live8?.status}; claudes: ${claudes.length}; reply: ${brief(textOf(recovered))}`,
  );
} catch (err) {
  if (!(err instanceof StopRun))
    fail(
      "unexpected error",
      redact(err instanceof Error ? (err.stack ?? err.message) : String(err)),
    );
} finally {
  if (failures && serverWarnings.length)
    say(`\nserver warnings (redacted):\n  ${serverWarnings.slice(-15).join("\n  ")}`);
  await cleanup();
}

console.log(failures ? `\nSmoke FAILED (${failures} failed).` : "\nSmoke passed.");
process.exit(failures ? 1 : 0);
