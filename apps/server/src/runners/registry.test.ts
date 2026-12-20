import type { RunnerCheckDto } from "@brownie/shared";
import { expect, test } from "vitest";
import { RunnerRegistry, type RunnerRow } from "./registry.ts";
import { RunnerChecks } from "./runners-service.ts";
import { createFakeRunner, type FakeIsolation } from "./testing/fake-runner.ts";

const row = (id: string, status: RunnerCheckDto["status"], title = id): RunnerCheckDto => ({
  id,
  name: id,
  status,
  title,
});

test("a failed check makes the runner not Ready, with that row as the reason", async () => {
  const ssh = createFakeRunner({
    isolation: "docker",
    name: "gpu-box",
    connection: { kind: "ssh" },
  });
  const local = createFakeRunner({ isolation: "host", name: "this-machine-host" });
  const registry = RunnerRegistry.fixed([{ runner: ssh }, { runner: local }]);
  const checks = new RunnerChecks();
  registry.useChecks(checks);
  let changes = 0;
  registry.onChange(() => changes++);

  // Rows in the isolation's order; the first failed row in the spec's order is the reason.
  const failing = [
    row("sysbox", "warning"),
    row("server_address", "failed", "This runner can't reach Brownie."),
    row("fuse", "failed", "gpu-box has no /dev/fuse."),
  ];
  ssh.isolation.checks = failing;
  local.isolation.checks = [
    row("harness", "failed", "Neither harness is installed."),
    row("mindmount", "failed", "mindmount 0.0.1-rc.1 isn't installed."),
  ];
  await checks.start(ssh);
  await checks.start(local);

  expect(registry.status("gpu-box")).toEqual({
    state: "unreachable",
    reason: "gpu-box has no /dev/fuse.",
  });
  expect(registry.status("this-machine-host")).toEqual({
    state: "unavailable",
    reason: "mindmount 0.0.1-rc.1 isn't installed.",
  });
  expect(changes).toBe(2);

  // Warnings alone keep it Ready.
  ssh.isolation.checks = [row("sysbox", "warning"), row("lan", "warning")];
  await checks.start(ssh);
  expect(registry.status("gpu-box")).toEqual({ state: "ready" });

  // A dropped connection still says so, whatever the last check found.
  ssh.connection.setState({ state: "unreachable", reason: "Can't connect to gpu-box." });
  ssh.isolation.checks = failing;
  await checks.start(ssh);
  expect(registry.status("gpu-box")).toEqual({
    state: "unreachable",
    reason: "Can't connect to gpu-box.",
  });
});

test("a reload asked for while another reads builds from the newer rows, and leaves no other Connection open", async () => {
  // The row as the database holds it: a trust changes its pin between the two reloads.
  let current = { id: "r1", name: "gpu-box", sshHostKey: null } as RunnerRow;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let reads = 0;
  const built: { pin: string | null; connection: { close(): Promise<void> }; closed: boolean }[] =
    [];
  const registry = new RunnerRegistry({
    // The first read is slow: it answers with the rows as they were when it read them, after the second read.
    load: async () => {
      const rows = [current];
      if (++reads === 1) await gate;
      return rows;
    },
    build: (r) => {
      const runner = createFakeRunner({
        isolation: "docker",
        id: r.id,
        name: r.name,
        connection: { kind: "ssh" },
      });
      const b = { pin: r.sshHostKey, connection: runner.connection, closed: false };
      runner.connection.close = async () => {
        b.closed = true;
      };
      built.push(b);
      return { runner, stale: (next) => next.sshHostKey !== b.pin };
    },
  });

  const first = registry.reload();
  current = { ...current, sshHostKey: "ssh-ed25519 SHA256:new" };
  const second = registry.reload();
  release();
  await Promise.all([first, second]);

  const live = built.find((b) => b.connection === registry.get("gpu-box")?.connection);
  expect(live?.pin).toBe("ssh-ed25519 SHA256:new");
  expect(built.filter((b) => !b.closed)).toEqual([live]);
});

test("a runner dropped or rebuilt has its isolation disposed with its Connection, as has every runner at close", async () => {
  let rows = [
    { id: "r1", name: "gpu-box", sshHostKey: "a" },
    { id: "r2", name: "cpu-box", sshHostKey: "a" },
    { id: "r3", name: "old-box", sshHostKey: "a" },
  ] as RunnerRow[];
  const built: { id: string; pin: string | null; isolation: FakeIsolation; closed: boolean }[] = [];
  const registry = new RunnerRegistry({
    load: async () => rows,
    build: (r) => {
      const runner = createFakeRunner({
        isolation: "docker",
        id: r.id,
        name: r.name,
        connection: { kind: "ssh" },
      });
      const b = { id: r.id, pin: r.sshHostKey, isolation: runner.isolation, closed: false };
      runner.connection.close = async () => {
        b.closed = true;
      };
      built.push(b);
      return { runner, stale: (next) => next.sshHostKey !== b.pin };
    },
  });
  await registry.reload();

  // gpu-box's pin changes (rebuilt), old-box's row is gone (dropped), cpu-box is kept.
  rows = [
    { id: "r1", name: "gpu-box", sshHostKey: "b" },
    { id: "r2", name: "cpu-box", sshHostKey: "a" },
  ] as RunnerRow[];
  await registry.reload();

  const gone = built.filter((b) => b.closed);
  expect(gone.map((b) => [b.id, b.pin])).toEqual([
    ["r1", "a"],
    ["r3", "a"],
  ]);
  expect(gone.map((b) => b.isolation.disposed)).toEqual([1, 1]);
  expect(built.filter((b) => !b.closed).map((b) => b.isolation.disposed)).toEqual([0, 0]);

  await registry.close();
  expect(built.map((b) => b.isolation.disposed)).toEqual([1, 1, 1, 1]);
});

test("a dropped runner's isolation, and every one at close, is done disposing before its Connection closes", async () => {
  let rows = [
    { id: "r1", name: "gpu-box", sshHostKey: "a" },
    { id: "r2", name: "cpu-box", sshHostKey: "a" },
  ] as RunnerRow[];
  const events: string[] = [];
  const registry = new RunnerRegistry({
    load: async () => rows,
    build: (r) => {
      const runner = createFakeRunner({
        isolation: "host",
        id: r.id,
        name: r.name,
        connection: { kind: "ssh" },
      });
      // Its mounts take a moment to be told to stop.
      runner.isolation.dispose = async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`${r.name} disposed`);
      };
      runner.connection.close = async () => {
        events.push(`${r.name} closed`);
      };
      return { runner };
    },
  });
  await registry.reload();

  rows = [{ id: "r2", name: "cpu-box", sshHostKey: "a" }] as RunnerRow[];
  await registry.reload();
  expect(events).toEqual(["gpu-box disposed", "gpu-box closed"]);

  await registry.close();
  expect(events.slice(2)).toEqual(["cpu-box disposed", "cpu-box closed"]);
});
