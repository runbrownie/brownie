// Spec §8.3 and the PR 1 done-when: a config-change restart never interrupts a turn or background work, and the agent
// resumes its session. Ambient tasks don't keep the agent busy; a crash mid-turn recovers on the same session.
// Task 15b (CTO spike, 2026-11-29): a resumed session doesn't continue a cut-off turn by itself, so every stop that cut
// a turn short is followed by one fixed `turn_cut_off` nudge; a restart never leaves the agent believing a watch runs.
import { type ConfigSnapshot, describeChanges } from "@brownie/shared";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
import { notices, TASKS_STOPPED, TURN_CUT_OFF } from "./notices.ts";
import { ev, type FakeProcess } from "./testing/fake-driver.ts";
import { dockerSpec, okSpec, RuntimeHarness, testEffective } from "./testing/runtime-harness.ts";

const h = new RuntimeHarness();
beforeAll(() => h.setup());
afterAll(() => h.close());
beforeEach(async () => {
  await h.makeRuntime();
});

const events = async () => (await h.store.after(h.agentId, 0, 1000)).map((e) => e.event);
const batches = (p: FakeProcess | undefined) => (p?.sent ?? []).map((b) => b.map((m) => m.body));

/** The config on disk after the save: the agent's model set to opus (the fake started with none). */
const saved: ConfigSnapshot = {
  doc: { yaml: { model: "opus" }, settings: {}, mcp: { mcpServers: {} } },
  library: { skills: {} },
  persona: null,
};

/** A saved config change, as `ConfigChanges.apply` hands it to a running agent: the notice, then the restart check. */
async function saveChange(): Promise<string[]> {
  const started = h.rt.started;
  if (!started) throw new Error("not started");
  const changes = describeChanges(started, saved);
  expect(changes).not.toEqual([]);
  await h.rt.recordConfigNotice(changes);
  await h.rt.requestRestart({ current: async () => saved });
  await h.rt.settled();
  return changes;
}

/** A started, idle process on session sess-1. */
async function idle() {
  await h.send("hi");
  await h.answeredTurn("sess-1");
}

/** The next message starts a new process: it resumes sess-1 and its first input leads with the change notice. */
async function expectResumedWithNotice(changes: string[]) {
  await h.send("next");
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  expect(batches(h.driver.last)[0]).toEqual([notices.configChanged(changes), "next"]);
}

test("config change mid-turn waits for turn_end, then hibernates for apply_changes and resumes with the notice", async () => {
  await idle();
  await h.send("work");
  h.driver.last.emit(ev.turn()); // the turn holds
  await h.rt.settled();
  const changes = await saveChange();
  expect(h.driver.last.stopped).toBe(false);
  expect(h.rt.live().restartPending).toBe(true);
  expect((await events()).map((e) => e.type)).not.toContain("hibernated");

  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect((await events()).at(-1)).toMatchObject({ type: "hibernated", reason: "apply_changes" });
  expect(h.rt.live()).toMatchObject({ status: "hibernated", restartPending: false });
  await expectResumedWithNotice(changes);
});

test("a background task blocks the restart until it clears; then the restart resumes the session", async () => {
  await h.send("hi");
  h.driver.last.emit(...ev.fullTurn("sess-1"), ev.background([{ taskId: "t1" }]));
  await h.rt.settled();
  const changes = await saveChange();
  expect(h.driver.last.stopped).toBe(false);
  expect(h.rt.live()).toMatchObject({ restartPending: true, restartWaitingOn: 1 });

  h.driver.last.emit(ev.background([]));
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect((await events()).at(-1)).toMatchObject({ type: "hibernated", reason: "apply_changes" });
  await expectResumedWithNotice(changes);
});

test("an ambient task doesn't block the restart", async () => {
  await h.send("hi");
  h.driver.last.emit(...ev.fullTurn("sess-1"), ev.background([{ taskId: "m1", ambient: true }]));
  await h.rt.settled();
  const changes = await saveChange();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect(
    (await events()).find((e) => e.type === "hibernated" && e.reason === "apply_changes"),
  ).toBeDefined();
  // The ambient task died with the process: the agent is woken on the same session and told so (Task 15b).
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  expect(batches(h.driver.last)[0]).toEqual([
    notices.configChanged(changes),
    notices.restartCrons({ crons: [], ambient: true }),
  ]);
});

// Task 27 (spec §7.1a): a human's runtime change is a change to effective config like any other.
test("a runtime change (local → docker) waits for idle; the old process is cleaned up as local; the next start is Docker on the same session", async () => {
  let runtime: "local" | "docker" = "local";
  const host = createFakeRunner({ isolation: "host" });
  const docker = createFakeRunner({ isolation: "docker" });
  await h.makeRuntime({
    nextImage: "img:1", // what the Supervisor has checked for the Docker start
    runner: host,
    otherRunners: [docker],
    spec: (a) =>
      runtime === "docker"
        ? { ...dockerSpec(a, "img:1"), runner: docker }
        : {
            ...okSpec(a),
            runner: host,
            // As a real resolve: the doc carries the file's runner key.
            effective: {
              ...testEffective({ runner: "this-machine-host" }),
              doc: { yaml: { runner: "this-machine-host" }, settings: {}, mcp: { mcpServers: {} } },
            },
          },
  });
  h.rt.nextImageRunner = docker.name; // the Supervisor checked img:1 on the Docker runner
  await idle();
  expect(h.rt.started?.config.runner).toBe("this-machine-host");
  await h.send("work");
  h.driver.last.emit(ev.turn()); // the turn holds
  await h.rt.settled();

  // The human saves runner: this-machine-docker. The file now says docker; the process still runs as local.
  runtime = "docker";
  const toDocker: ConfigSnapshot = {
    doc: { yaml: { runner: "this-machine-docker" }, settings: {}, mcp: { mcpServers: {} } },
    library: { skills: {} },
    persona: null,
  };
  const started = h.rt.started;
  if (!started) throw new Error("not started");
  const changes = describeChanges(started, toDocker);
  expect(changes).toContain("runner: this-machine-host → this-machine-docker");
  await h.rt.recordConfigNotice(changes);
  await h.rt.requestRestart({ current: async () => toDocker });
  await h.rt.settled();
  expect(h.driver.last.stopped).toBe(false);
  expect(h.rt.live().restartPending).toBe(true);
  expect(docker.isolation.ensureCalls).toEqual([]);

  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect((await events()).at(-1)).toMatchObject({ type: "hibernated", reason: "apply_changes" });
  // The old process is cleaned up on the runner it started on, never on the file's new value.
  expect(docker.isolation.stopCalls).toEqual([]);

  await h.send("next");
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  expect(batches(h.driver.last)[0]).toEqual([notices.configChanged(changes), "next"]);
  expect(docker.isolation.ensureCalls).toHaveLength(1); // the new process is a Docker one
  expect(h.rt.started?.config.runner).toBe("this-machine-docker");
});

test("a forced restart mid-turn (a crash) recovers on the same session", async () => {
  await idle();
  await h.send("work");
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  await saveChange(); // a restart pending behind the turn doesn't change the recovery
  h.driver.last.exit(137);
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  const started = (await events()).filter((e) => e.type === "process_started");
  expect(started.at(-1)).toMatchObject({ reason: "crash_recovery", resumed: true });
});

// ---------- Task 15b: a cut-off turn is always resumed with a nudge ----------

const journal = async () => (await h.store.agentByIdSystem(h.agentId))?.runtimeJournal ?? null;
const restartNow = (changes: string[] = ["model"]) =>
  h.rt.restartNow({ by: "<@u1>", force: false, changes });
const allSent = (p: FakeProcess | undefined) => batches(p).flat();
const count = (xs: string[], x: string) => xs.filter((b) => b === x).length;

/** An open turn on sess-1. */
async function midTurn() {
  await idle();
  await h.send("work");
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
}

test("restart now mid-turn nudges: the same session resumes and its first input is turn_cut_off", async () => {
  await midTurn();
  expect(await restartNow()).toEqual({ status: "restarting" });
  // Recorded before the stop: the interrupt closes the turn row, so the journal is what says a turn was cut.
  expect(await journal()).toMatchObject({ turnWasOpen: true });
  expect(h.driver.starts[0]?.stopped).toBe(false);
  h.driver.last.emit(ev.usage(), ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  const first = batches(h.driver.last)[0] ?? [];
  expect(first[0]).toBe(TURN_CUT_OFF);
  expect(count(first, TURN_CUT_OFF)).toBe(1);
  // The restart notice keeps who and what, without a second "continue".
  expect(first).toContain("Restarted by <@u1> to apply: model.");
  expect((await journal())?.turnWasOpen).toBeUndefined();
});

test("idle-gated config restart doesn't nudge: only config_continue", async () => {
  await midTurn();
  const started = h.rt.started;
  if (!started) throw new Error("not started");
  await h.rt.requestRestart({ wake: true, current: async () => saved });
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(false); // waits for the turn's end
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect(h.driver.starts).toHaveLength(2);
  const sent = allSent(h.driver.last);
  expect(sent).not.toContain(TURN_CUT_OFF);
  expect(batches(h.driver.last)[0]).toEqual([notices.configContinue({ crons: [] })]);
});

test("crash mid-turn nudges once, with no duplicate crash wording; the exit cause still follows", async () => {
  await midTurn();
  h.driver.last.exit(137);
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(2);
  expect(h.driver.last.opts.resumeSessionId).toBe("sess-1");
  const first = batches(h.driver.last)[0] ?? [];
  expect(first).toEqual([
    TURN_CUT_OFF,
    "Your previous process stopped unexpectedly (exit code 137).",
  ]);
  expect(first.join("\n")).not.toMatch(/continue where you left off/i);
});

test("stop uses SIGTERM first: the fake process records SIGTERM before any SIGKILL", async () => {
  await midTurn();
  const p = h.driver.last;
  p.emitExitOnStop = false;
  p.stopResult = { code: null, signal: null, timedOut: true };
  await h.rt.stop();
  expect(p.signals).toEqual(["SIGTERM", "SIGKILL"]);
});

test("restart notice says the ambient tasks stopped: shutdown with a live ambient task", async () => {
  await idle();
  h.driver.last.emit(ev.background([{ taskId: "m1", ambient: true }]));
  await h.rt.settled();
  await h.rt.stop(); // Brownie shuts down
  const queued = h.rt.queueItems().map((i) => i.body);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toContain(TASKS_STOPPED);
});

test("a shutdown mid-turn with a live ambient task: one turn_cut_off carrying the tasks-stopped line, no server_restarted", async () => {
  await midTurn();
  h.driver.last.emit(ev.background([{ taskId: "m1", ambient: true }]));
  await h.rt.settled();
  await h.rt.stop();
  expect(h.rt.queueItems().map((i) => i.body)).toEqual([`${TURN_CUT_OFF} ${TASKS_STOPPED}`]);
});

test("a cut restart whose interrupt fails leaves no turnWasOpen: a later idle shutdown doesn't nudge", async () => {
  await midTurn();
  h.driver.last.failWrites = true; // the interrupt can't be written
  await expect(restartNow()).rejects.toMatchObject({ code: "stopping" });
  expect((await journal())?.turnWasOpen).toBeUndefined();
  h.driver.last.failWrites = false;
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  await h.rt.stop();
  expect(h.rt.queueItems().map((i) => i.body)).not.toContain(TURN_CUT_OFF);
});

test("a cut restart dropped at its stop (a provisional termination latch) clears turnWasOpen: no false nudge later", async () => {
  await midTurn();
  await restartNow();
  expect(await journal()).toMatchObject({ turnWasOpen: true });
  h.rt.markTerminated({ committed: false });
  h.driver.last.emit(ev.usage(), ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(false); // the restart was dropped
  expect((await journal())?.turnWasOpen).toBeUndefined();
  h.rt.unmarkTerminated(); // the termination failed
  await h.rt.stop();
  expect(h.rt.queueItems().map((i) => i.body)).not.toContain(TURN_CUT_OFF);
});

test("Restart of an errored agent that crashed mid-turn: turn_cut_off leads the first batch, once", async () => {
  await midTurn();
  h.driver.last.exit(137); // the automatic attempt starts
  await h.rt.settled();
  h.driver.last.emit(ev.session(), ev.turn());
  h.driver.last.exit(1); // and crashes mid-turn: errored
  await h.rt.settled();
  expect(h.rt.live().status).toBe("errored");
  await restartNow([]);
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(3);
  const first = batches(h.driver.last)[0] ?? [];
  expect(first[0]).toBe(TURN_CUT_OFF);
  expect(count(first, TURN_CUT_OFF)).toBe(1);
  expect(first).toContain("Restarted by <@u1> after an error.");
});

test("Restart of an errored agent with a process mid-turn: turn_cut_off leads the restart notice, once", async () => {
  await midTurn();
  // An errored agent whose process still runs a turn (no public path sets it without a stop; set directly).
  (h.rt as unknown as { errored: boolean }).errored = true;
  await restartNow([]);
  await h.rt.settled();
  expect(h.driver.starts[0]?.stopped).toBe(true);
  expect(h.driver.starts).toHaveLength(2);
  expect(batches(h.driver.last)[0]).toEqual([TURN_CUT_OFF, "Restarted by <@u1> after an error."]);
});
