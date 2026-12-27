import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Actor } from "@brownie/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { STOP_WAIT_MS } from "../drive/acl-sync.ts";
import { agentFolder, EVERYONE, projectFolder } from "../drive/layout.ts";
import { DriveTokens } from "../drive/tokens.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { HostIsolation } from "../runners/isolation/host.ts";
import { TOKEN_ROTATE_MS } from "../runners/isolation/host-shared.ts";
import { agentRowOf, makeTestApp, runtimeOf } from "../test/helpers.ts";
import { ARCHIVED_STOP_MS } from "./agent-runtime.ts";
import { ev, FakeDriver, type FakeProcess } from "./testing/fake-driver.ts";

// Archiving an agent on This machine (Host): its drive mount and tokens end with it, over the real app and isolation
// (a fake `mindmount`), the token timer's half hours passed by a fake clock.
let t: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let or: { id: string; ref: string };
let cpo: AgentRecord;
/** The owner of every drive token signed, in order. */
let signed: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  signed = [];
  const workload = DriveTokens.prototype.workload;
  vi.spyOn(DriveTokens.prototype, "workload").mockImplementation(function (
    this: DriveTokens,
    id,
    generation,
  ) {
    signed.push(id);
    return workload.call(this, id, generation);
  });
  driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const me = await t.signUpUser({ handle: "or", name: "Or" });
  const [p] = await t.sql<{ ref: string }[]>`select ref from principals where id = ${me.user.id}`;
  or = { id: me.user.id, ref: p?.ref ?? "" };
  await t.seedAgent({ handle: "cpo" });
  cpo = (await agentRowOf(t.app, "cpo")) as AgentRecord;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await t.close();
});

const human = (): Actor => ({ kind: "human", ref: or.ref, handle: "or" });
const archive = (a: { ref: string }) => t.app.agents.archive(a.ref, human(), { confirm: true });

/** Sends the agent a message and ends the turn it starts: a started, idle process. */
async function wake(a: { handle: string }): Promise<FakeProcess> {
  const before = driver.startsOf(a.handle).length;
  await t.app.router.send({ userId: or.id, handle: "or" }, [a.handle], "Do it", false);
  await vi.waitFor(() => expect(driver.startsOf(a.handle)).toHaveLength(before + 1), {
    timeout: 10_000,
  });
  const p = driver.startsOf(a.handle).at(-1) as FakeProcess;
  p.emit(...ev.fullTurn(`sess-${a.handle}`));
  await (await runtimeOf(t.app, a.handle))?.settled();
  return p;
}
async function sleep(a: { handle: string }) {
  const rt = await runtimeOf(t.app, a.handle);
  await rt?.hibernate("warm_window");
  await rt?.settled();
}
async function session(name: string) {
  const { session, started } = await t.app.sessions.start({
    agent: cpo,
    from: "empty",
    starter: { kind: "human", id: or.id },
    name,
    firstMessage: "Look.",
  });
  await started;
  await vi.waitFor(() => expect(driver.startsOf(session.handle)).toHaveLength(1), {
    timeout: 10_000,
  });
  const p = driver.startsOf(session.handle)[0] as FakeProcess;
  p.emit(...ev.fullTurn(`sess-${name}`));
  await (await runtimeOf(t.app, session.handle))?.settled();
  return { session, p };
}

const runDir = () => path.join(t.home, ".brownie", "run");
const mounted = (a: { ref: string }) => readdirSync(runDir()).includes(`${a.ref}.mount.json`);
const tokenOf = (a: { ref: string }) => readFileSync(path.join(runDir(), `${a.ref}.token`), "utf8");
/** How many tokens are signed for the agent in the next 60 minutes. */
async function signedInAnHour(a: { id: string }) {
  const from = signed.length;
  for (let i = 0; i < 2; i++) {
    await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
    await new Promise((r) => setTimeout(r, 200)); // the owner's row is read before each
  }
  return signed.slice(from).filter((id) => id === a.id).length;
}

test.each(["running", "asleep"] as const)(
  "archiving a %s agent ends its mount and its drive tokens, and a restore brings both back",
  async (how) => {
    const p = await wake(cpo);
    expect(mounted(cpo)).toBe(true);
    expect(await signedInAnHour(cpo)).toBe(2);
    if (how === "asleep") {
      await sleep(cpo);
      expect(mounted(cpo)).toBe(true);
    }

    await archive(cpo);

    expect(p.stopped).toBe(true);
    expect(mounted(cpo)).toBe(false);
    expect(await signedInAnHour(cpo)).toBe(0);

    await t.app.agents.unarchive(cpo.ref, human());
    const from = signed.length;
    await wake(cpo);
    expect(mounted(cpo)).toBe(true);
    expect(signed.slice(from)).toEqual([cpo.id]);
    expect(tokenOf(cpo)).not.toBe("");
    expect(await signedInAnHour(cpo)).toBe(2);
  },
  30_000,
);

test("a stop that fails doesn't fail the archive: no more tokens, and a restore has the mount and a new token", async () => {
  await wake(cpo);
  const stop = vi.spyOn(HostIsolation.prototype, "stop").mockRejectedValue(new Error("no"));

  expect(await archive(cpo)).toMatchObject({ ref: cpo.ref });

  expect(stop).toHaveBeenCalledWith({ ownerId: cpo.id, ownerRef: cpo.ref }, cpo.id);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(0);
  stop.mockRestore();

  await t.app.agents.unarchive(cpo.ref, human());
  const from = signed.length;
  await wake(cpo);
  expect(mounted(cpo)).toBe(true);
  expect(signed.slice(from)).toEqual([cpo.id]);
  expect(await signedInAnHour(cpo)).toBe(2);
}, 30_000);

/**
 * `HostIsolation.stop` never answers, and the archive's limit passes sooner: a wait of (nearly) `ARCHIVED_STOP_MS` takes
 * 200 ms, with `Date.now` moved on by the whole of it. `waited` is the sum of those waits. The lists' `STOP_WAIT_MS` ends
 * with `passListsWait`.
 */
function stopNeverAnswers() {
  const { setTimeout } = globalThis;
  const { now } = Date;
  let waited = 0;
  const listsWaits: (() => void)[] = [];
  const spies = [
    vi.spyOn(Date, "now").mockImplementation(() => now.call(Date) + waited),
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => {
      if (ms === STOP_WAIT_MS) listsWaits.push(fn);
      return ms > ARCHIVED_STOP_MS - 1000 && ms <= ARCHIVED_STOP_MS
        ? setTimeout(() => {
            waited += ms;
            fn();
          }, 200)
        : setTimeout(fn, ms);
    }) as typeof globalThis.setTimeout),
  ];
  const stop = vi
    .spyOn(HostIsolation.prototype, "stop")
    .mockImplementation(() => new Promise(() => {}));
  return {
    stop,
    waited: () => waited,
    passListsWait: () => {
      expect(listsWaits.length).toBeGreaterThan(0);
      for (const fn of listsWaits.splice(0)) fn();
    },
    restore: () => {
      for (const s of [...spies, stop]) s.mockRestore();
    },
  };
}
/** A seeded agent is on no list yet: a restore writes them. It is in one project. */
async function onLists() {
  await t.sql`insert into projects (id, name, name_key, folder) values (${PROJECT}, 'P', 'p', 'p')`;
  await t.sql`insert into project_agents (project_id, agent_id) values (${PROJECT}, ${cpo.id})`;
  await archive(cpo);
  await t.app.agents.unarchive(cpo.ref, human());
  expect(lists()).toEqual(ON);
}
const PROJECT = "7d1f3c52-6a0e-4f0b-9f38-2f0f4f1f0a11";
/** Whether the agent is on its own folder's list, the project's and Everyone's. */
const lists = () =>
  [agentFolder(cpo.ref), projectFolder("p"), EVERYONE].map((at) =>
    (t.drive.acl(at) ?? []).some((e) => e.principal.startsWith(`user:${cpo.id}.`)),
  );
const ON = [true, true, true];
const OFF = [false, false, false];
/** Long enough for a list write that isn't held to be seen. */
const aMoment = () => new Promise((r) => setTimeout(r, 300));
/** The process has a background task running: its stop cuts work short. */
async function busy(a: { handle: string }, p: FakeProcess) {
  p.emit(
    ev.taskStarted("t1", { callId: "u1" }),
    ev.background([{ taskId: "t1", description: "job" }]),
  );
  await (await runtimeOf(t.app, a.handle))?.settled();
}

test("an archive's lists wait for its process, then for its mount", async () => {
  await onLists();
  const p = await wake(cpo);
  p.holdStop = true;
  let endMount = () => {};
  const held = new Promise<void>((r) => {
    endMount = r;
  });
  const { stop } = HostIsolation.prototype;
  const stops = vi.spyOn(HostIsolation.prototype, "stop").mockImplementation(async function (
    this: HostIsolation,
    ...a
  ) {
    await held;
    return stop.apply(this, a);
  });
  const ended = archive(cpo);
  await vi.waitFor(() => expect(p.stopped).toBe(true));
  await aMoment();
  expect(lists()).toEqual(ON);
  p.releaseStop();
  await vi.waitFor(() => expect(stops).toHaveBeenCalled());
  await aMoment();
  expect(lists()).toEqual(ON);
  endMount();
  await ended;
  await vi.waitFor(() => expect(lists()).toEqual(OFF));
  expect(mounted(cpo)).toBe(false);
}, 30_000);

test("a stop that never answers holds up the archive for its limit, and its lists for 15 s", async () => {
  await onLists();
  await wake(cpo);
  await sleep(cpo);
  const slow = stopNeverAnswers();
  await archive(cpo);
  expect(slow.waited()).toBe(ARCHIVED_STOP_MS);
  await aMoment();
  expect(lists()).toEqual(ON);
  slow.passListsWait();
  await vi.waitFor(() => expect(lists()).toEqual(OFF));
  expect(await signedInAnHour(cpo)).toBe(0);
  slow.restore();
}, 30_000);

test("a stop that fails leaves the lists to the 15 s", async () => {
  await onLists();
  await wake(cpo);
  const slow = stopNeverAnswers();
  slow.stop.mockRejectedValue(new Error("no"));
  await archive(cpo);
  await aMoment();
  expect(lists()).toEqual(ON);
  slow.passListsWait();
  await vi.waitFor(() => expect(lists()).toEqual(OFF));
  slow.restore();
}, 30_000);

test("an agent restored while its lists wait stays on them", async () => {
  await onLists();
  await wake(cpo);
  await sleep(cpo);
  const slow = stopNeverAnswers();
  await archive(cpo);
  await t.app.agents.unarchive(cpo.ref, human());
  slow.passListsWait();
  await aMoment();
  expect(lists()).toEqual(ON);
  slow.restore();
}, 30_000);

test("a server that stops while an archive's lists wait writes them at its next start", async () => {
  await onLists();
  await wake(cpo);
  await sleep(cpo);
  const slow = stopNeverAnswers();
  await archive(cpo);
  slow.restore();
  await t.app.close();
  slow.passListsWait();
  await aMoment();
  expect(lists()).toEqual(ON);
  await t.reopen();
  expect(lists()).toEqual(OFF);
}, 30_000);

test("an agent's lists wait for the mount that its session's end is still stopping", async () => {
  await onLists();
  await wake(cpo);
  const one = await session("one");
  await sleep(cpo);
  let endMount = () => {};
  const held = new Promise<void>((r) => {
    endMount = r;
  });
  const host = HostIsolation.prototype as unknown as { endOnce(...a: unknown[]): Promise<void> };
  const { endOnce } = host;
  const ending = vi.spyOn(host, "endOnce").mockImplementation(async function (this: unknown, ...a) {
    // As the real one: from the start of its end, the mount isn't among the live ones.
    const { mounts } = this as { mounts: Map<unknown, unknown> };
    mounts.delete(a[0]);
    await held;
    return endOnce.apply(this, a);
  });
  await archive(one.session);
  expect(ending).toHaveBeenCalledTimes(1);

  await archive(cpo);
  await aMoment();
  expect(lists()).toEqual(ON);
  endMount();
  await vi.waitFor(() => expect(lists()).toEqual(OFF));
  expect(mounted(cpo)).toBe(false);
}, 40_000);

test("an agent archived with work cut short waits once for a stop that never answers, and can be restored", async () => {
  const p = await wake(cpo);
  await busy(cpo, p);
  const slow = stopNeverAnswers();

  await archive(cpo);

  expect(p.stopped).toBe(true);
  expect(slow.waited()).toBeLessThanOrEqual(ARCHIVED_STOP_MS);
  expect((await agentRowOf(t.app, "cpo"))?.errorKind).toBeNull();
  expect(await signedInAnHour(cpo)).toBe(0);
  slow.restore();

  await t.app.agents.unarchive(cpo.ref, human());
  await wake(cpo);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(2);
}, 30_000);

test.each(["asleep", "with work cut short"] as const)(
  "two sessions %s whose stops never answer hold up their agent's archive for one limit in all",
  async (how) => {
    await onLists();
    await wake(cpo);
    const sessions = [await session("one"), await session("two")];
    for (const s of sessions)
      if (how === "asleep") await sleep(s.session);
      else await busy(s.session, s.p);
    await sleep(cpo);
    const slow = stopNeverAnswers();

    let committed: number | undefined;
    const ended = archive(cpo);
    await vi.waitFor(
      async () => {
        expect((await agentRowOf(t.app, "cpo"))?.archivedAt).not.toBeNull();
        committed = slow.waited();
      },
      { timeout: 10_000, interval: 10 },
    );

    expect(committed).toBeLessThanOrEqual(ARCHIVED_STOP_MS);
    await ended;
    expect(lists()).toEqual(ON);
    slow.passListsWait();
    await vi.waitFor(() => expect(lists()).toEqual(OFF));
    for (const s of sessions) {
      const row = await agentRowOf(t.app, s.session.handle);
      expect(row?.archivedAt).not.toBeNull();
      expect(row?.errorKind).toBeNull();
    }
    expect(await signedInAnHour(cpo)).toBe(0);
    slow.restore();
  },
  30_000,
);

test("archiving a sleeping session beside a live one keeps the mount and its tokens", async () => {
  await wake(cpo);
  const one = await session("one");
  const two = await session("two");
  await sleep(one.session);
  await sleep(cpo);

  await archive(one.session);

  expect(two.p.stopped).toBe(false);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(2);
}, 30_000);

test("archiving a sleeping session with nothing else running ends the idle mount, and its agent's next start mounts again", async () => {
  await wake(cpo);
  const one = await session("one");
  await sleep(one.session);
  await sleep(cpo);

  await archive(one.session);

  expect(mounted(cpo)).toBe(false);
  expect(await signedInAnHour(cpo)).toBe(0);
  await wake(cpo);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(2);
}, 30_000);

test("archiving one session keeps the mount and tokens of its agent and its other session", async () => {
  await wake(cpo);
  const one = await session("one");
  const two = await session("two");

  await archive(one.session);

  expect(one.p.stopped).toBe(true);
  expect(two.p.stopped).toBe(false);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(2);
  // Its agent asleep, the other session alone keeps it.
  await sleep(cpo);
  expect(mounted(cpo)).toBe(true);
  expect(await signedInAnHour(cpo)).toBe(2);

  // Archiving the agent ends the session left, and the mount.
  await archive(cpo);
  expect(two.p.stopped).toBe(true);
  expect(mounted(cpo)).toBe(false);
  expect(await signedInAnHour(cpo)).toBe(0);
}, 30_000);

test("an agent archived while it starts gets no token, and no start failure is recorded", async () => {
  const ensure = HostIsolation.prototype.ensure;
  vi.spyOn(HostIsolation.prototype, "ensure").mockImplementationOnce(async function (
    this: HostIsolation,
    ...a
  ) {
    await t.sql`update agents set archived_at = now() where id = ${cpo.id}`;
    return ensure.apply(this, a);
  });

  await t.app.router.send({ userId: or.id, handle: "or" }, ["cpo"], "Do it", false);
  await (await runtimeOf(t.app, "cpo"))?.settled();

  expect(driver.startsOf("cpo")).toHaveLength(0);
  expect(signed).toEqual([]);
  expect((await agentRowOf(t.app, "cpo"))?.errorKind).toBeNull();
});
