import type { RunnerCheckDto } from "@brownie/shared";
import { expect, test } from "vitest";
import { RunnerRegistry } from "./registry.ts";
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
