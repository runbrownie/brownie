import { expect, test } from "vitest";
import { WorkspaceHosts } from "./workspace-host.ts";

test("acquire and release are idempotent per process; live lists the workspace's processes", () => {
  const h = new WorkspaceHosts();
  expect(h.live("o")).toEqual(new Set());
  h.acquire("o", "o");
  h.acquire("o", "o");
  h.acquire("o", "b");
  expect(h.live("o")).toEqual(new Set(["o", "b"]));
  expect(h.live("other")).toEqual(new Set());
  expect(h.othersLive("o", "o")).toBe(true);
  expect(h.othersLive("other", "x")).toBe(false);
  expect(h.release("o", "b")).toBe(1);
  expect(h.release("o", "b")).toBe(1);
  expect(h.othersLive("o", "o")).toBe(false);
  expect(h.release("o", "o")).toBe(0);
  expect(h.release("o", "o")).toBe(0);
  expect(h.release("never", "x")).toBe(0);
});

test("joined: only a process that acquired while another was live", () => {
  const h = new WorkspaceHosts();
  expect(h.joined("o", "o")).toBe(false); // never acquired: not joined, so the scrub runs
  h.acquire("o", "o");
  h.acquire("o", "b");
  expect(h.joined("o", "o")).toBe(false);
  expect(h.joined("o", "b")).toBe(true);
  h.release("o", "o");
  expect(h.joined("o", "b")).toBe(true); // what counts is the moment it acquired
  h.release("o", "b");
  expect(h.joined("o", "b")).toBe(false);
  h.acquire("o", "b");
  expect(h.joined("o", "b")).toBe(false);
});

test("container operations of one owner run one at a time, in order; other owners don't wait", async () => {
  const hosts = new WorkspaceHosts();
  const order: string[] = [];
  let openFirst!: () => void;
  const first = hosts.containerOp("o", async () => {
    await new Promise<void>((r) => {
      openFirst = r;
    });
    order.push("first");
    throw new Error("the first op failed");
  });
  const second = hosts.containerOp("o", async () => {
    order.push("second");
    return 2;
  });
  expect(await hosts.containerOp("other", async () => "other")).toBe("other");
  expect(order).toEqual([]);
  openFirst();
  await expect(first).rejects.toThrow("the first op failed");
  expect(await second).toBe(2); // a failed op doesn't break the chain
  expect(order).toEqual(["first", "second"]);
});

test("containerStop skips when a process other than the caller is live when it runs", async () => {
  const hosts = new WorkspaceHosts();
  hosts.acquire("o", "a");
  expect(await hosts.containerStop("o", "a", async () => "stopped")).toBe("stopped");
  hosts.acquire("o", "b");
  expect(await hosts.containerStop("o", "a", async () => "stopped")).toBeUndefined();
});
