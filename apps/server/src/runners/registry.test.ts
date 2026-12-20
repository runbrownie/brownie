import type { RunnerCheckDto } from "@brownie/shared";
import { expect, test } from "vitest";
import { RunnerRegistry, type RunnerRow } from "./registry.ts";
import { RunnerChecks } from "./runners-service.ts";
import { createFakeRunner } from "./testing/fake-runner.ts";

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
