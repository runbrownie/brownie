import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { claudeProjectDirName } from "@brownie/harness";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { ConfigResolver } from "../agents/config-resolver.ts";
import { TURN_CUT_OFF } from "../agents/notices.ts";
import { checkSpawner, SPAWNER_MOVED } from "../agents/start.ts";
import { agentDoc, docAt, setAgentDocs, testConfigStore } from "../agents/testing/config-agents.ts";
import { ev } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { RuntimeHarness } from "../agents/testing/runtime-harness.ts";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import { AclSync, type SkillCarrier } from "../drive/acl-sync.ts";
import { DriveError } from "../drive/client.ts";
import { accountFolder, agentFolder, claudeConfigFolder, EVERYONE } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { subjectOf } from "../drive/tokens.ts";
import { startAgentListener } from "../mcp/listener.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { createMoveOnStart, moveWorkload, runnerWriter } from "./move.ts";
import { reconcileRunner } from "./reconcile.ts";
import { RunnerRegistry } from "./registry.ts";
import { upsertThisMachineRunners } from "./runners-service.ts";
import { createFakeRunner, type FakeRunner } from "./testing/fake-runner.ts";
import type { RunnerBrowser, WorkloadSpec } from "./types.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let ids: Record<"docker" | "host", string>;
beforeAll(async () => {
  t = await createTestDb();
  await upsertThisMachineRunners(t.db);
  const rows = await t.db.select().from(schema.runners);
  const idOf = (n: string) => rows.find((r) => r.name === n)?.id as string;
  ids = { docker: idOf("this-machine-docker"), host: idOf("this-machine-host") };
});
afterAll(() => t.close());
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const log = { debug() {}, info() {}, warn() {}, error() {} };
const listenerLog = {
  ...log,
  fatal() {},
  trace() {},
  silent() {},
  level: "info",
  child() {
    return listenerLog;
  },
} as never;
const HOST_CWD = (ref: string) => `/fake/${ref}/brownie/agents/${ref}`;
const DOCKER_CWD = "/home/agent";

const runner = (kind: "docker" | "host"): FakeRunner =>
  createFakeRunner({ isolation: kind, id: ids[kind], name: `this-machine-${kind}` });

/** An agent row recorded on `on` (null: nothing recorded), with a workload there when `on` is given. */
async function agent(
  o: {
    on?: FakeRunner | null;
    kind?: "persistent" | "ephemeral" | "session";
    reportsTo?: string;
    terminated?: boolean;
  } = {},
) {
  const id = randomUUID();
  await insertAgent(t.sql, {
    id,
    handle: `a-${id.slice(0, 8)}`,
    ...(o.kind ? { kind: o.kind } : {}),
    ...(o.reportsTo ? { reportsTo: o.reportsTo } : {}),
    ...(o.terminated ? { terminatedAt: new Date() } : {}),
  });
  const ref = testRef(id);
  if (o.on) {
    await t.db
      .update(schema.agents)
      .set({ workloadRunnerId: o.on.id })
      .where(eq(schema.agents.id, id));
    await o.on.isolation.ensure(
      { ownerId: id, ownerRef: ref, agentId: id } as WorkloadSpec,
      new AbortController().signal,
    );
  }
  return { id, ref };
}

const record = async (id: string, db = t.db) => {
  const [r] = await agentRecords(db, SYSTEM, eq(schema.agents.id, id));
  if (!r) throw new Error(`no agent ${id}`);
  return r;
};

function setup(
  from: FakeRunner | undefined,
  to: FakeRunner,
  o: {
    browsers?: {
      remove(agentId: string, why: "ended", o?: { runner?: RunnerBrowser }): Promise<void>;
      deleteProfile(agentId: string, o?: { runner?: RunnerBrowser }): Promise<void>;
    };
    accountCarriers?: () => Promise<AccountCarrier[]>;
    skillCarriers?: () => Promise<SkillCarrier[]>;
  } = {},
) {
  const drive = createFakeDrive();
  const aclWarnings: object[] = [];
  const acl = new AclSync({
    db: t.db,
    drive,
    // Everyone's folder is new on each test's drive, which has a warning of its own.
    log: { warn: (o) => void ("agent" in o && aclWarnings.push(o)), error() {} },
    ...(o.accountCarriers ? { accountCarriers: o.accountCarriers } : {}),
    ...(o.skillCarriers ? { skillCarriers: o.skillCarriers } : {}),
  });
  const errors: { o: object; msg: string }[] = [];
  const warnings: { fields: object; msg: string }[] = [];
  const tokens = new AgentTokens();
  const lock = new KeyedMutex();
  const configs = testConfigStore(t.db, mkdtempSync(path.join(tmpdir(), "move-")), lock, drive);
  const deps = {
    from,
    to,
    drive,
    db: t.db,
    acl,
    tokens,
    setRunner: runnerWriter(configs, lock),
    log: {
      ...log,
      warn: (fields: object, msg: string) => void warnings.push({ fields, msg }),
      error: (o: object, msg: string) => void errors.push({ o, msg }),
    },
    ...(o.browsers ? { browsers: o.browsers } : {}),
  };
  const move = async (a: { id: string }, sessions: { id: string; ref: string }[] = []) =>
    moveWorkload(deps, await record(a.id), sessions);
  return { drive, acl, tokens, lock, configs, deps, errors, move, warnings, aclWarnings };
}

const transcript = (ref: string, cwd: string, session?: string) =>
  `${claudeConfigFolder(ref, session)}/projects/${claudeProjectDirName(cwd)}/s1.jsonl`;

test("a move renames the Claude transcript folders to the new cwd", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, move } = setup(host, docker);
  const a = await agent({ on: host });
  const s = await agent({ kind: "session", reportsTo: a.id });
  await drive.write(transcript(a.ref, HOST_CWD(a.ref)), Buffer.from("main"));
  await drive.write(transcript(a.ref, HOST_CWD(a.ref), s.ref), Buffer.from("session"));

  await move(a, [s]);

  expect((await drive.read(transcript(a.ref, DOCKER_CWD)))?.body.toString()).toBe("main");
  expect((await drive.read(transcript(a.ref, DOCKER_CWD, s.ref)))?.body.toString()).toBe("session");
  expect(await drive.stat(transcript(a.ref, HOST_CWD(a.ref)))).toBeUndefined();
  expect(await drive.stat(transcript(a.ref, HOST_CWD(a.ref), s.ref))).toBeUndefined();
  expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
});

test.each(["missing", "there"])(
  "a conversation folder that leads out of the agent's folder stays, and the move finishes (new folder %s)",
  async (target) => {
    const host = runner("host");
    const docker = runner("docker");
    const { drive, move, warnings } = setup(host, docker);
    const a = await agent({ on: host });
    const s = await agent({ kind: "session", reportsTo: a.id });
    await drive.write("/elsewhere/f", Buffer.from("f"));
    await drive.link(`${claudeConfigFolder(a.ref)}/projects`, "/elsewhere");
    const from = transcript(a.ref, HOST_CWD(a.ref));
    await drive.write(from, Buffer.from("main"));
    if (target === "there")
      await drive.write(
        transcript(a.ref, DOCKER_CWD).replace("s1.jsonl", "s2.jsonl"),
        Buffer.from("new"),
      );
    await drive.write(transcript(a.ref, HOST_CWD(a.ref), s.ref), Buffer.from("session"));

    await move(a, [s]);

    expect((await drive.read(from))?.body.toString()).toBe("main");
    expect((await drive.read(transcript(a.ref, DOCKER_CWD, s.ref)))?.body.toString()).toBe(
      "session",
    );
    expect(warnings).toEqual([
      {
        fields: expect.objectContaining({ agent: a.id }),
        msg: "a conversation folder wasn't moved",
      },
    ]);
    expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
  },
);

test("a move finishes when the drive refuses the agent's list, and its reports have theirs", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, move, aclWarnings } = setup(host, docker);
  const a = await agent({ on: host });
  const b = await agent({ reportsTo: a.id });
  await drive.write("/elsewhere/f", Buffer.from("f"));
  await drive.link(agentFolder(a.ref), "/elsewhere");

  await move(a);

  expect(aclWarnings).toEqual([
    {
      agent: a.id,
      path: agentFolder(a.ref),
      code: "outside_folder",
      err: expect.objectContaining({ code: "outside_folder" }),
    },
  ]);
  for (const p of [agentFolder(a.ref), "/elsewhere"]) expect(drive.acl(p)).toBeUndefined();
  expect(drive.acl(agentFolder(b.ref))).toHaveLength(2);
  expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
});

test("another failure to move a conversation folder fails the move", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, move } = setup(host, docker);
  const a = await agent({ on: host });
  await drive.write(transcript(a.ref, HOST_CWD(a.ref)), Buffer.from("main"));
  drive.move = async () => {
    throw new DriveError(502, "drive_error", "The drive is down.");
  };

  await expect(move(a)).rejects.toThrow("The drive is down.");
  expect((await record(a.id)).workloadRunnerId).toBe(host.id);
});

test("moving off This machine (Host) deletes nothing", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, move } = setup(host, docker);
  const a = await agent({ on: host });
  await drive.write(`${agentFolder(a.ref)}/notes.md`, Buffer.from("keep"));

  await move(a);

  // Stopped (its processes end, the mount detaches), never removed: the home is the host user's own.
  expect(host.isolation.stopCalls.map((c) => c.ownerId)).toEqual([a.id]);
  expect(host.isolation.removeCalls).toEqual([]);
  expect((await drive.read(`${agentFolder(a.ref)}/notes.md`))?.body.toString()).toBe("keep");
  expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
});

test("moving off an unreachable runner skips its stop and remove and still moves", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, move } = setup(docker, host);
  const a = await agent({ on: docker });
  await drive.write(transcript(a.ref, DOCKER_CWD), Buffer.from("main"));
  docker.connection.setState({ state: "unreachable", reason: "connection refused" });

  await move(a);

  expect(docker.isolation.stopCalls).toEqual([]);
  expect(docker.isolation.removeCalls).toEqual([]);
  // What the server still did for the old workload (Docker: its token writes) stops, with no call to the runner.
  expect(docker.isolation.forgetCalls).toEqual([{ ownerId: a.id, ownerRef: a.ref }]);
  expect((await drive.read(transcript(a.ref, HOST_CWD(a.ref))))?.body.toString()).toBe("main");
  expect((await record(a.id)).workloadRunnerId).toBe(host.id);
  expect((await record(a.id)).driveGeneration).toBe(1);

  // The old runner comes back: its reconcile removes the old workload, since the agent's runner of record is another.
  docker.connection.setState({ state: "ready" });
  const back = await reconcileRunner({ runner: docker, db: t.db, serverId: "s", log });
  expect(back.removed).toBe(1);
  expect(docker.isolation.workloads.has(a.id)).toBe(false);
});

test("after a move the old drive token matches no ACL entry", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, acl, move } = setup(host, docker);
  const a = await agent({ on: host });
  const report = await agent({ reportsTo: a.id });
  await acl.syncAll();
  /** Every ACL entry on the agent's own folder, its report's folder (a manager's view) and Everyone's. */
  const principals = () =>
    [agentFolder(a.ref), agentFolder(report.ref), EVERYONE].flatMap((p) =>
      (drive.acl(p) ?? []).map((e) => e.principal),
    );
  const before = principals();
  expect(before.filter((p) => p === `user:${subjectOf(a.id, 0)}`)).toHaveLength(3);

  await move(a);

  const after = principals();
  expect(after).not.toContain(`user:${subjectOf(a.id, 0)}`);
  expect(after.filter((p) => p === `user:${subjectOf(a.id, 1)}`)).toHaveLength(3);
  // The report's own subject didn't change.
  expect(after).toContain(`user:${subjectOf(report.id, 0)}`);
});

test("after a move the old agent token is refused by the listener", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { tokens, move } = setup(host, docker);
  const listener = await startAgentListener({
    hosts: ["127.0.0.1"],
    port: 0,
    allowedSources: ["127.0.0.0/8", "::1/128"],
    version: "9.9.9",
    serverId: async () => "11111111-2222-4333-8444-555555555555",
    tokens,
    isEnded: async () => false,
    mcp: async () => new Response("{}", { status: 200 }),
    secrets: async () => ({ ok: true, secrets: [] }),
    gitCredential: async () => undefined,
    harnessHook: () => undefined,
    log: listenerLog,
  });
  closers.push(listener.close);
  const a = await agent({ on: host });
  const s = await agent({ kind: "session", reportsTo: a.id });
  const own = tokens.mint(a.id).token;
  const session = tokens.mint(s.id).token;
  const other = tokens.mint(randomUUID()).token;
  const call = (token: string) =>
    fetch(`http://127.0.0.1:${listener.port}/mcp`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.status);
  expect(await call(own)).toBe(200);

  await move(a, [s]);

  expect(await call(own)).toBe(401);
  expect(await call(session)).toBe(401);
  // Only the moved agent's tokens go.
  expect(await call(other)).toBe(200);
});

test("a move puts the new generation on the agent's ChatGPT account folder", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const a = await agent({ on: host });
  const { drive, acl, move } = setup(host, docker, {
    accountCarriers: async () => [
      { accountKey: "acct", credential: "work", agents: [{ ...a, handle: "a" }] },
    ],
  });
  await acl.syncAll();
  const list = () => drive.acl(accountFolder("acct"));
  expect(list()).toEqual([{ principal: `user:${subjectOf(a.id, 0)}`, write: true }]);

  await move(a);

  expect(list()).toEqual([{ principal: `user:${subjectOf(a.id, 1)}`, write: true }]);
});

test("a drive error during a move still revokes the tokens and moves the spawned agents", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, acl, tokens, move } = setup(docker, host);
  closers.push(async () => acl.stop());
  const a = await agent({ on: docker });
  const s = await agent({ kind: "session", reportsTo: a.id });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  await setAgentDocs(t.db, child.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
  });
  await acl.syncAll();
  const minted = [a, s, child].map((x) => tokens.mint(x.id).token);
  const setAcl = drive.setAcl;
  /** Which of the tokens still worked at each list write. */
  const valid: boolean[] = [];
  drive.setAcl = async () => {
    valid.push(tokens.verify(minted[0] as string) !== undefined);
    throw new DriveError(500, "internal", "the drive is broken");
  };

  await move(a, [s]);

  expect(minted.map((x) => tokens.verify(x))).toEqual([undefined, undefined, undefined]);
  // They are revoked before the first list is written.
  expect(valid.length).toBeGreaterThan(0);
  expect(valid).not.toContain(true);
  for (const x of [a, child])
    expect(await record(x.id)).toMatchObject({ workloadRunnerId: host.id, driveGeneration: 1 });
  expect(await agentDoc(docAt(t.db, child.ref, "agent.yaml"))).toContain(
    "runner: this-machine-host",
  );

  // The drive works again: the retry writes the new generation, with nothing else asking for it.
  drive.setAcl = setAcl;
  const principals = (p: string) => (drive.acl(p) ?? []).map((e) => e.principal);
  await expect
    .poll(
      () =>
        [agentFolder(a.ref), agentFolder(child.ref), EVERYONE].every((p) =>
          principals(p).includes(`user:${subjectOf(a.id, 1)}`),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  for (const p of [agentFolder(a.ref), agentFolder(child.ref), EVERYONE])
    for (const x of [a, child]) expect(principals(p)).not.toContain(`user:${subjectOf(x.id, 0)}`);
}, 20_000);

/** Three spawned agents of `a` on `on`, in the order a move takes them, each with a transcript there. */
async function threeSpawned(
  a: { id: string },
  on: FakeRunner,
  drive: ReturnType<typeof createFakeDrive>,
) {
  const made = [];
  for (let i = 0; i < 3; i++) made.push(await agent({ on, kind: "ephemeral", reportsTo: a.id }));
  for (const c of made) {
    await setAgentDocs(t.db, c.ref, { "agent.yaml": `harness: claude\nrunner: ${on.name}\n` });
    await drive.write(transcript(c.ref, on.isolation.paths(c.ref).cwd), Buffer.from(c.ref));
  }
  return made.sort((x, y) => (x.id < y.id ? -1 : 1)) as [Agent, Agent, Agent];
}
type Agent = Awaited<ReturnType<typeof agent>>;

/** The line for a spawned agent `on` a runner its spawner isn't on after the move. */
const leftBehind = (handle: string, on: string, spawnerOn: string) =>
  `@${handle} couldn't move with its spawner: it keeps its config and generation on ${on}, and can't start until its spawner, now on ${spawnerOn}, is back there or spawns it again`;

/** A start's check that a spawned agent is on its spawner's runner, by both agents' configs. */
async function startCheck(configs: ReturnType<typeof setup>["configs"], id: string) {
  const resolver = {
    effective: async (x: { ref: string }) => ({
      config: { runner: await configs.runnerOf(x.ref) },
    }),
  } as unknown as ConfigResolver;
  const child = await record(id);
  return checkSpawner({ db: t.db, resolver }, child, await resolver.effective(child));
}

/** A third runner, on another Docker machine. */
async function thirdRunner() {
  const name = `third-${randomUUID().slice(0, 8)}`;
  const [row] = await t.db
    .insert(schema.runners)
    .values({ name, connection: "ssh", isolation: "docker", sshHost: "127.0.0.1", sshUser: "u" })
    .returning({ id: schema.runners.id });
  return createFakeRunner({ isolation: "docker", id: row?.id as string, name });
}

test("a spawned agent that can't be moved keeps its config, generation and transcript on its old runner and can't start until its spawner is back, and the others move", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, configs, deps, errors, move } = setup(docker, host);
  const a = await agent({ on: docker });
  await setAgentDocs(t.db, a.ref, { "agent.yaml": `harness: claude\nrunner: ${host.name}\n` });
  const [first, second, third] = await threeSpawned(a, docker, drive);
  const broken = new DriveError(500, "internal", "the drive is broken");
  const rename = drive.move;
  drive.move = async (from, to) => {
    if (from.includes(second.ref)) throw broken;
    return rename(from, to);
  };
  const text = async (c: Agent, cwd: string) =>
    (await drive.read(transcript(c.ref, cwd)))?.body.toString();

  await move(a);

  for (const c of [first, third]) {
    expect(await record(c.id)).toMatchObject({ workloadRunnerId: host.id, driveGeneration: 1 });
    expect(await configs.runnerOf(c.ref)).toBe(host.name);
    expect(await text(c, HOST_CWD(c.ref))).toBe(c.ref);
  }
  expect(await record(second.id)).toMatchObject({
    workloadRunnerId: docker.id,
    driveGeneration: 0,
  });
  expect(await configs.runnerOf(second.ref)).toBe(docker.name);
  expect(await text(second, DOCKER_CWD)).toBe(second.ref);
  expect(docker.isolation.workloads.has(second.id)).toBe(true);
  const { handle } = await record(second.id);
  expect(errors).toEqual([
    {
      o: { err: broken, agent: second.id, handle, runner: docker.name, spawnerRunner: host.name },
      msg: leftBehind(handle, docker.name, host.name),
    },
  ]);

  // It can't start until its spawner is back there (or spawns it again, as a new agent).
  await expect(startCheck(configs, second.id)).rejects.toThrow(SPAWNER_MOVED);
  drive.move = rename;
  await setAgentDocs(t.db, a.ref, { "agent.yaml": `harness: claude\nrunner: ${docker.name}\n` });
  await moveWorkload({ ...deps, from: host, to: docker }, await record(a.id), []);
  await expect(startCheck(configs, second.id)).resolves.toMatchObject({ spawner: { id: a.id } });
  expect(await text(second, DOCKER_CWD)).toBe(second.ref);
  // It was there already: nothing of it moved, and nothing more is logged.
  expect(await record(second.id)).toMatchObject({
    workloadRunnerId: docker.id,
    driveGeneration: 0,
  });
  expect(host.isolation.stopCalls.map((c) => c.ownerId)).not.toContain(second.id);
  expect(errors).toHaveLength(1);
});

test("a later move of the spawner leaves a spawned agent that was left behind untouched and logs it once", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const third = await thirdRunner();
  const { drive, configs, deps, errors, move } = setup(docker, host);
  const a = await agent({ on: docker });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  const yaml = `harness: claude\nrunner: ${docker.name}\n`;
  await setAgentDocs(t.db, child.ref, { "agent.yaml": yaml });
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));
  const rename = drive.move;
  drive.move = async () => {
    throw new DriveError(500, "internal", "the drive is broken");
  };
  await move(a);
  drive.move = rename;
  expect(errors).toHaveLength(1);
  errors.length = 0;
  const stopped: string[] = [];
  const stopForMove = async (id: string) => {
    stopped.push(id);
    return true;
  };

  await moveWorkload({ ...deps, from: host, to: third, stopForMove }, await record(a.id), []);

  expect((await record(a.id)).workloadRunnerId).toBe(third.id);
  expect(await record(child.id)).toMatchObject({ workloadRunnerId: docker.id, driveGeneration: 0 });
  expect(await configs.runnerOf(child.ref)).toBe(docker.name);
  expect((await drive.read(transcript(child.ref, DOCKER_CWD)))?.body.toString()).toBe("child");
  expect(docker.isolation.workloads.has(child.id)).toBe(true);
  expect(stopped).toEqual([]);
  expect(host.isolation.stopCalls.map((c) => c.ownerId)).not.toContain(child.id);
  const { handle } = await record(child.id);
  // The move knows the runner it is on by its id only.
  expect(errors).toEqual([
    {
      o: { agent: child.id, handle, runner: docker.id, spawnerRunner: third.name },
      msg: leftBehind(handle, `runner ${docker.id}`, third.name),
    },
  ]);
});

test("a spawned agent whose move failed after its transcripts were renamed gets them back when its spawner is back", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, deps, errors, move } = setup(docker, host);
  const a = await agent({ on: docker });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  const s = await agent({ kind: "session", reportsTo: child.id });
  const yaml = `harness: claude\nrunner: ${docker.name}\n`;
  await setAgentDocs(t.db, child.ref, { "agent.yaml": yaml });
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));
  await drive.write(transcript(child.ref, DOCKER_CWD, s.ref), Buffer.from("session"));
  docker.isolation.onRemove = async (w) => {
    if (w.ownerId === child.id) throw new Error("the workload can't be removed");
    return { container: "removed" };
  };
  await move(a);
  // The failed move left both under the new runner's folder name.
  expect(errors).toHaveLength(1);
  expect(await drive.stat(transcript(child.ref, HOST_CWD(child.ref)))).toBeDefined();
  expect(await drive.stat(transcript(child.ref, HOST_CWD(child.ref), s.ref))).toBeDefined();

  await moveWorkload({ ...deps, from: host, to: docker }, await record(a.id), []);

  expect((await drive.read(transcript(child.ref, DOCKER_CWD)))?.body.toString()).toBe("child");
  expect((await drive.read(transcript(child.ref, DOCKER_CWD, s.ref)))?.body.toString()).toBe(
    "session",
  );
  expect(await drive.stat(transcript(child.ref, HOST_CWD(child.ref)))).toBeUndefined();
  expect(await drive.stat(transcript(child.ref, HOST_CWD(child.ref), s.ref))).toBeUndefined();
  expect(await record(child.id)).toMatchObject({ workloadRunnerId: docker.id, driveGeneration: 0 });
  expect(await agentDoc(docAt(t.db, child.ref, "agent.yaml"))).toBe(yaml);
  expect(errors).toHaveLength(1);
});

test("a spawned agent already on its spawner's new runner with nothing under the old folder name is left as it is", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, tokens, errors, move } = setup(host, docker);
  const a = await agent({ on: host });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  const yaml = `harness: claude\nrunner: ${docker.name}\n`;
  await setAgentDocs(t.db, child.ref, { "agent.yaml": yaml });
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));
  const token = tokens.mint(child.id).token;
  const renamed: string[] = [];
  const rename = drive.move;
  drive.move = async (from, to) => {
    renamed.push(from);
    return rename(from, to);
  };

  await move(a);

  expect(renamed).toEqual([]);
  expect((await drive.read(transcript(child.ref, DOCKER_CWD)))?.body.toString()).toBe("child");
  expect(await record(child.id)).toMatchObject({ workloadRunnerId: docker.id, driveGeneration: 0 });
  expect(await agentDoc(docAt(t.db, child.ref, "agent.yaml"))).toBe(yaml);
  expect(docker.isolation.workloads.has(child.id)).toBe(true);
  expect(tokens.verify(token)).toBeDefined();
  expect(errors).toEqual([]);
});

test("a spawned agent on the right runner whose conversation can't be brought back is logged as such, and the others go on", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, errors, move } = setup(host, docker);
  const a = await agent({ on: host });
  const [first, second, third] = await threeSpawned(a, host, drive);
  // Two are on the new runner already, with their transcripts still under the old one's folder name.
  for (const c of [first, second])
    await t.db
      .update(schema.agents)
      .set({ workloadRunnerId: docker.id })
      .where(eq(schema.agents.id, c.id));
  const broken = new DriveError(500, "internal", "the drive is broken");
  const rename = drive.move;
  drive.move = async (from, to) => {
    if (from.includes(first.ref)) throw broken;
    return rename(from, to);
  };

  await move(a);

  const { handle } = await record(first.id);
  expect(errors).toEqual([
    {
      o: { err: broken, agent: first.id, handle, runner: docker.name, spawnerRunner: docker.name },
      msg: `@${handle} is on the right runner, ${docker.name}, but its conversation couldn't be brought back`,
    },
  ]);
  for (const c of [second, third])
    expect((await drive.read(transcript(c.ref, DOCKER_CWD)))?.body.toString()).toBe(c.ref);
  expect((await record(second.id)).driveGeneration).toBe(0);
  expect(await record(third.id)).toMatchObject({ workloadRunnerId: docker.id, driveGeneration: 1 });
});

test("a spawned agent that can't be moved off an unreachable runner still loses its and its sessions' tokens", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, tokens, errors, move } = setup(docker, host);
  const a = await agent({ on: docker });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  const s = await agent({ kind: "session", reportsTo: child.id });
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));
  const minted = [child, s].map((x) => tokens.mint(x.id).token);
  docker.connection.setState({ state: "unreachable", reason: "connection refused" });
  drive.move = async () => {
    throw new DriveError(500, "internal", "the drive is broken");
  };

  await move(a);

  expect(errors).toHaveLength(1);
  expect((await record(child.id)).workloadRunnerId).toBe(docker.id);
  expect(minted.map((x) => tokens.verify(x))).toEqual([undefined, undefined]);
});

test("a move from a runner that isn't live here takes the spawned agents along", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { configs, errors, move } = setup(undefined, host);
  const a = await agent({ on: docker });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  await setAgentDocs(t.db, child.ref, {
    "agent.yaml": `harness: claude\nrunner: ${docker.name}\n`,
  });

  await move(a);

  expect((await record(child.id)).workloadRunnerId).toBe(host.id);
  expect(await configs.runnerOf(child.ref)).toBe(host.name);
  expect(errors).toEqual([]);
});

test("a spawned agent that moved but whose agent.yaml can't be written can't start, is logged as such, and moves with its spawner's next move", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, configs, deps, errors } = setup(docker, host);
  const a = await agent({ on: docker });
  await setAgentDocs(t.db, a.ref, { "agent.yaml": `harness: claude\nrunner: ${host.name}\n` });
  const [first, second, third] = await threeSpawned(a, docker, drive);
  const broken = new Error("the config can't be written");
  const setRunner: typeof deps.setRunner = async (child, name) => {
    if (child.id === second.id) throw broken;
    await deps.setRunner(child, name);
  };

  await moveWorkload({ ...deps, setRunner }, await record(a.id), []);

  for (const c of [first, second, third])
    expect((await record(c.id)).workloadRunnerId).toBe(host.id);
  expect(await configs.runnerOf(third.ref)).toBe(host.name);
  const { handle } = await record(second.id);
  expect(errors).toEqual([
    {
      o: { err: broken, agent: second.id, handle, runner: host.name, spawnerRunner: host.name },
      msg: `@${handle} moved from ${docker.name} to ${host.name} with its spawner, but its agent.yaml couldn't be changed to name ${host.name}, so its start is refused`,
    },
  ]);
  await expect(startCheck(configs, second.id)).rejects.toThrow(SPAWNER_MOVED);

  // Its workload is where its spawner's is, whatever its config names: the next move takes it, and its config follows.
  const next = await thirdRunner();
  await moveWorkload({ ...deps, from: host, to: next }, await record(a.id), []);
  expect(await record(second.id)).toMatchObject({ workloadRunnerId: next.id, driveGeneration: 2 });
  expect(await configs.runnerOf(second.ref)).toBe(next.name);
  expect((await drive.read(transcript(second.ref, DOCKER_CWD)))?.body.toString()).toBe(second.ref);
  expect(errors).toHaveLength(1);
});

test("a drive that fails from the first list write on stops no job of the move, the skills' included", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const a = await agent({ on: docker });
  const skill = "/library/src/a-skill";
  let skillJobs = 0;
  const { drive, acl, tokens, move } = setup(docker, host, {
    skillCarriers: async () => {
      skillJobs++;
      return [{ folder: skill, refs: [a.ref] }];
    },
  });
  closers.push(async () => acl.stop());
  await acl.syncAll();
  const before = [{ principal: `user:${subjectOf(a.id, 0)}`, write: false }];
  expect(drive.acl(skill)).toEqual(before);
  const spawned = await threeSpawned(a, docker, drive);
  const token = tokens.mint(a.id).token;
  const real = { ...drive };
  const fail = async () => {
    throw new DriveError(500, "internal", "the drive is broken");
  };
  drive.setAcl = async () => {
    for (const k of Object.keys(real) as (keyof typeof real)[])
      if (!["acl", "acls", "anchor", "files", "hold", "holdAll", "waiting", "within"].includes(k))
        Object.assign(drive, { [k]: fail });
    return fail();
  };
  skillJobs = 0;

  await move(a);

  expect(await record(a.id)).toMatchObject({ workloadRunnerId: host.id, driveGeneration: 1 });
  expect(tokens.verify(token)).toBeUndefined();
  expect(skillJobs).toBe(1);
  expect(drive.acl(skill)).toEqual(before);
  for (const c of spawned)
    expect(await record(c.id)).toMatchObject({ workloadRunnerId: docker.id, driveGeneration: 0 });

  // The drive works again: the skill's list gets the new generation.
  Object.assign(drive, real);
  await expect
    .poll(() => drive.acl(skill), { timeout: 10_000 })
    .toEqual([{ principal: `user:${subjectOf(a.id, 1)}`, write: false }]);
}, 20_000);

test("a move takes the agent's live spawned agents along", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const { drive, move } = setup(docker, host);
  const a = await agent({ on: docker });
  const s = await agent({ kind: "session", reportsTo: a.id });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  const ofSession = await agent({ on: docker, kind: "ephemeral", reportsTo: s.id });
  const ended = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id, terminated: true });
  for (const c of [child, ofSession])
    await setAgentDocs(t.db, c.ref, {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    });
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));

  await move(a, [s]);

  for (const c of [child, ofSession]) {
    expect((await record(c.id)).workloadRunnerId).toBe(host.id);
    expect((await record(c.id)).driveGeneration).toBe(1);
    expect(docker.isolation.workloads.has(c.id)).toBe(false);
    expect(await agentDoc(docAt(t.db, c.ref, "agent.yaml"))).toContain("runner: this-machine-host");
  }
  expect((await drive.read(transcript(child.ref, HOST_CWD(child.ref))))?.body.toString()).toBe(
    "child",
  );
  // A terminated spawned agent stays where it was: the reaper removes its workload.
  expect((await record(ended.id)).workloadRunnerId).toBe(docker.id);
  expect(docker.isolation.workloads.has(ended.id)).toBe(true);
});

test("a move stops its running spawned agents before renaming any transcript folder", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const { drive, move } = setup(docker, host);
  const a = await agent({ on: docker });
  const child = await agent({ on: docker, kind: "ephemeral", reportsTo: a.id });
  await setAgentDocs(t.db, child.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
  });
  await drive.write(transcript(a.ref, DOCKER_CWD), Buffer.from("main"));
  await drive.write(transcript(child.ref, DOCKER_CWD), Buffer.from("child"));
  const steps: string[] = [];
  docker.isolation.onStop = async (w, agentId) => {
    steps.push(
      `stop ${w.ownerId === child.id ? "child" : "agent"} by ${agentId === child.id ? "child" : (agentId ?? "-")}`,
    );
    return undefined;
  };
  const rename = drive.move.bind(drive);
  drive.move = async (from, to) => {
    steps.push("rename");
    return rename(from, to);
  };

  await move(a);

  // The running child is stopped as its own process leaving (a workload stop alone would leave it running), before
  // the first rename.
  expect(steps.indexOf("stop child by child")).toBeGreaterThanOrEqual(0);
  expect(steps.indexOf("stop child by child")).toBeLessThan(steps.indexOf("rename"));
  expect((await drive.read(transcript(child.ref, HOST_CWD(child.ref))))?.body.toString()).toBe(
    "child",
  );
});

test("a move closes the browsers of the agent and its sessions before removing its workload", async () => {
  const docker = runner("docker");
  const host = runner("host");
  const steps: string[] = [];
  const { move } = setup(docker, host, {
    browsers: {
      remove: async (id) => {
        steps.push(`browser ${id}`);
      },
      deleteProfile: async (id) => {
        steps.push(`profile ${id}`);
      },
    },
  });
  const a = await agent({ on: docker });
  const s = await agent({ kind: "session", reportsTo: a.id });
  docker.isolation.onRemove = async () => {
    steps.push("remove");
    return { container: "removed" };
  };

  await move(a, [s]);

  expect(steps).toEqual([
    `browser ${a.id}`,
    `browser ${s.id}`,
    `profile ${a.id}`,
    `profile ${s.id}`,
    "remove",
  ]);
});

test("a start whose agent names another runner than its runner of record moves first", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const drive = createFakeDrive();
  const lock = new KeyedMutex();
  const configs = testConfigStore(t.db, mkdtempSync(path.join(tmpdir(), "move-")), lock, drive);
  const hosts = new WorkspaceHosts();
  const moveOnStart = createMoveOnStart({
    db: t.db,
    runners: RunnerRegistry.fixed([{ runner: host }, { runner: docker }]),
    lock,
    hosts,
    configs,
    drive,
    acl: new AclSync({ db: t.db, drive }),
    tokens: new AgentTokens(),
  });
  const a = await agent({ on: host });
  const s = await agent({ kind: "session", reportsTo: a.id });
  const fresh = await agent({ on: null });
  for (const x of [a, fresh])
    await setAgentDocs(t.db, x.ref, {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    });

  // Another process of the workspace still runs: the start is refused and nothing moves.
  hosts.acquire(a.id, s.id);
  // The move waits, naming the runner by its label.
  await expect(moveOnStart(await record(a.id))).rejects.toMatchObject({
    name: "MovePendingError",
    from: "This machine (Host)",
    to: "This machine (Docker)",
  });
  expect((await record(a.id)).workloadRunnerId).toBe(host.id);
  hosts.release(a.id, s.id);

  // A session's start moves its owner's workspace.
  await moveOnStart(await record(s.id));
  expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
  expect(host.isolation.stopCalls.map((c) => c.ownerId)).toEqual([a.id]);
  // On its runner of record now: the next start moves nothing.
  await moveOnStart(await record(a.id));
  expect((await record(a.id)).driveGeneration).toBe(1);
  // Nothing recorded yet: the first ensure records the runner, nothing moves.
  await moveOnStart(await record(fresh.id));
  expect((await record(fresh.id)).workloadRunnerId).toBeNull();
  expect((await record(fresh.id)).driveGeneration).toBe(0);
});

test("moving a This machine Host agent deletes its browser profile", async () => {
  const host = runner("host");
  const docker = runner("docker");
  const hostBrowser = {} as RunnerBrowser;
  host.isolation.browser = hostBrowser;
  // A profile is never shared between runners (its browser runs as the server's uid on Host and as 1000 on Docker):
  // the move removes the browser's container, then deletes the profile of the agent and of each session, both on the
  // runner left (its labels), never on the agent's new one.
  const steps: string[] = [];
  const onHost = (o?: { runner?: RunnerBrowser }) => (o?.runner === hostBrowser ? "host" : "?");
  const { move } = setup(host, docker, {
    browsers: {
      remove: async (id, _why, o) => {
        steps.push(`browser ${id} on ${onHost(o)}`);
      },
      deleteProfile: async (id, o) => {
        steps.push(`profile ${id} on ${onHost(o)}`);
      },
    },
  });
  const a = await agent({ on: host });
  const s = await agent({ kind: "session", reportsTo: a.id });

  await move(a, [s]);

  expect(steps).toEqual([
    `browser ${a.id} on host`,
    `browser ${s.id} on host`,
    `profile ${a.id} on host`,
    `profile ${s.id} on host`,
  ]);
  // Nothing of the Host home is deleted: the workload isn't removed.
  expect(host.isolation.removeCalls).toEqual([]);
  expect((await record(a.id)).workloadRunnerId).toBe(docker.id);
});

/** A spawner on This machine (Host) and its spawned agent's own runtime, mid-turn on its spawner's runner. */
async function spawnedMidTurn() {
  const h = new RuntimeHarness();
  await h.setup();
  closers.push(() => h.close());
  await upsertThisMachineRunners(h.t.db);
  const rows = await h.t.db.select().from(schema.runners);
  const on = (kind: "docker" | "host") =>
    createFakeRunner({
      isolation: kind,
      id: rows.find((r) => r.name === `this-machine-${kind}`)?.id as string,
      name: `this-machine-${kind}`,
    });
  const host = on("host");
  const docker = on("docker");
  const spawner = randomUUID();
  await insertAgent(h.t.sql, { id: spawner, handle: `sp-${spawner.slice(0, 8)}` });
  await h.t.db
    .update(schema.agents)
    .set({ workloadRunnerId: host.id })
    .where(eq(schema.agents.id, spawner));
  const rt = await h.makeRuntime({
    runner: host,
    seed: (id) =>
      h.t.db
        .update(schema.agents)
        .set({ kind: "ephemeral", reportsTo: spawner, workloadRunnerId: host.id })
        .where(eq(schema.agents.id, id))
        .then(() => undefined),
  });
  const child = h.agentId;
  await h.send("hi");
  h.driver.last.emit(ev.session("sess-1"), ev.turn());
  await rt.settled();
  // What a stop through the runner does to a running process: it is killed under its runtime.
  host.isolation.onStop = async (_w, agentId) => {
    if (agentId === child && !h.driver.last.exited) h.driver.last.exit(137);
    return undefined;
  };
  const spawnerRow = await record(spawner, h.t.db);
  const events = async () => (await h.store.after(child, 0, 1000)).map((e) => e.event);
  return { h, rt, host, docker, spawnerRow, child, events };
}

test("a spawner's move stops a running spawned agent with no crash", async () => {
  const { h, rt, host, docker, spawnerRow, child, events } = await spawnedMidTurn();
  const drive = createFakeDrive();

  await moveWorkload(
    {
      from: host,
      to: docker,
      drive,
      db: h.t.db,
      acl: new AclSync({ db: h.t.db, drive }),
      tokens: new AgentTokens(),
      stopForMove: async (id, move) => (id === child ? rt.stopForMove(move) : false),
    },
    spawnerRow,
    [],
  );
  await rt.settled();

  expect(await events()).toContainEqual(
    expect.objectContaining({ type: "hibernated", reason: "moved" }),
  );
  expect((await events()).filter((e) => e.type === "exited")).toEqual([
    expect.objectContaining({ expected: true }),
  ]);
  expect(rt.live().status).toBe("hibernated");
  expect(rt.live().errorKind).toBeUndefined();
  // No crash recovery starts it again on the runner it left.
  expect(h.driver.starts).toHaveLength(1);
  const [row] = await h.t.sql`select status, error_kind from agents where id = ${child}`;
  expect(row).toEqual({ status: "hibernated", error_kind: null });
  expect((await record(child, h.t.db)).workloadRunnerId).toBe(docker.id);
});

test("a spawned agent's move stop records the runner it moves to and its spawner", async () => {
  const { h, rt, host, docker, spawnerRow, child, events } = await spawnedMidTurn();
  const drive = createFakeDrive();

  await moveWorkload(
    {
      from: host,
      to: docker,
      drive,
      db: h.t.db,
      acl: new AclSync({ db: h.t.db, drive }),
      tokens: new AgentTokens(),
      stopForMove: async (id, move) => (id === child ? rt.stopForMove(move) : false),
    },
    spawnerRow,
    [],
  );
  await rt.settled();

  // Recorded as it is written: a later rename or delete of the runner never changes the row.
  expect(await events()).toContainEqual({
    type: "hibernated",
    reason: "moved",
    runner: "this-machine-docker",
    by: `<@${spawnerRow.ref}>`,
  });
});

/** The spawner's start that moves it (and its spawned agent) from This machine (Host) to This machine (Docker). */
async function moveOnStartOf(
  s: Awaited<ReturnType<typeof spawnedMidTurn>>,
  o: { fail?: boolean } = {},
) {
  const drive = createFakeDrive();
  const lock = new KeyedMutex();
  const configs = testConfigStore(s.h.t.db, mkdtempSync(path.join(tmpdir(), "move-")), lock, drive);
  await setAgentDocs(s.h.t.db, s.spawnerRow.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
  });
  const acl = new AclSync({ db: s.h.t.db, drive });
  if (o.fail) {
    // The move renames the spawner's transcript folder after it stopped the spawned agent.
    const stat = drive.stat;
    const own = claudeConfigFolder(s.spawnerRow.ref);
    drive.stat = async (p) => {
      if (p.startsWith(own)) throw new Error("the drive can't be read");
      return stat(p);
    };
  }
  return createMoveOnStart({
    db: s.h.t.db,
    runners: RunnerRegistry.fixed([{ runner: s.host }, { runner: s.docker }]),
    lock,
    configs,
    drive,
    acl,
    tokens: new AgentTokens(),
    stopForMove: async (id, move) => (id === s.child ? s.rt.stopForMove(move) : false),
    wakeAfterMove: async (id) => {
      if (id === s.child) await s.rt.wakeAfterMove();
    },
  });
}

const sentBodies = (s: Awaited<ReturnType<typeof spawnedMidTurn>>) =>
  (s.h.driver.last.sent ?? []).flat().map((m) => m.body);

test("spawned agents running before a move are woken after it", async () => {
  const s = await spawnedMidTurn();

  await (await moveOnStartOf(s))(s.spawnerRow);
  await s.rt.settled();

  // Woken as after a Restart: the same session resumes and is nudged that its turn was cut off.
  expect(s.h.driver.starts).toHaveLength(2);
  expect(s.h.driver.last.opts.resumeSessionId).toBe("sess-1");
  expect(sentBodies(s)[0]).toBe(TURN_CUT_OFF);
  expect(await s.events()).toContainEqual(
    expect.objectContaining({ type: "process_started", reason: "queued_items" }),
  );
});

test("spawned agents running before a move that fails are woken after it", async () => {
  const s = await spawnedMidTurn();

  await expect((await moveOnStartOf(s, { fail: true }))(s.spawnerRow)).rejects.toThrow(
    "the drive can't be read",
  );
  await s.rt.settled();

  expect(s.h.driver.starts).toHaveLength(2);
  expect(sentBodies(s)[0]).toBe(TURN_CUT_OFF);
});
