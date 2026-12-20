import type { RunnerCheckDto } from "@brownie/shared";
import { afterEach, expect, test, vi } from "vitest";
import { RunnerChecks } from "./runners-service.ts";

afterEach(() => {
  vi.useRealTimers();
});

const rows = (status: RunnerCheckDto["status"]): RunnerCheckDto[] => [
  { id: "connection", name: "Connection", status, title: "Connection" },
];

/** A runner whose check ends when the test says so. */
function pendingRunner(name: string) {
  const { promise, resolve } = Promise.withResolvers<RunnerCheckDto[]>();
  const check = () => promise;
  return { runner: { name, isolation: { check } } as never, end: resolve };
}

test("a check that ends after its runner is forgotten writes nothing", async () => {
  const checks = new RunnerChecks();
  const { runner, end } = pendingRunner("gone-box");
  const run = checks.start(runner);
  checks.forget("gone-box");

  end(rows("warning"));
  await run;

  expect(checks.get("gone-box")).toEqual({ checks: [], lastCheckedAt: null, checking: false });
  expect(checks.counts("gone-box")).toEqual({ warnings: 0, failed: 0 });
});

test("a check that never ends is given up after the timeout and keeps the previous rows", async () => {
  vi.useFakeTimers();
  const onError = vi.fn();
  const at = new Date("2026-12-01T10:00:00Z");
  const checks = new RunnerChecks({ onError, now: () => at, timeoutMs: 60_000 });
  const first = pendingRunner("slow-box");
  const done = checks.start(first.runner);
  first.end(rows("ok"));
  await done;

  const hung = pendingRunner("slow-box");
  const run = checks.start(hung.runner);
  expect(checks.get("slow-box").checking).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  await run;

  expect(checks.get("slow-box")).toEqual({
    checks: rows("ok"),
    lastCheckedAt: at,
    checking: false,
  });
  expect(onError).toHaveBeenCalledOnce();
});
