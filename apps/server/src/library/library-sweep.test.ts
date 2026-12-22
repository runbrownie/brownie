import { existsSync, mkdirSync, mkdtempSync, realpathSync, utimesSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SkillSourceRow } from "@brownie/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { A_HUMAN } from "../test/principals.ts";
import { LibrarySweep } from "./library-sweep.ts";
import { SourcesService, type SourcesStore } from "./sources-service.ts";
import { memorySourcesStore } from "./testing/memory-sources-store.ts";

let tmp: string;
let fh: string;
let nowMs: number;
let store: SourcesStore;
let drive: ReturnType<typeof createFakeDrive>;
let sweep: LibrarySweep;
let logged: string[];
let svc: SourcesService;
const T0 = Date.UTC(2026, 0, 1, 12);

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-sweep-")));
  fh = path.join(tmp, "fh");
  mkdirSync(fh);
  nowMs = T0;
  logged = [];
  store = memorySourcesStore();
  drive = createFakeDrive();
  svc = new SourcesService({
    store,
    usedByAny: async () => ({ kits: [], profiles: [], agents: [] }),
    usersForRefusal: async () => ({ kits: [], profiles: [], agents: [], chiefsOfStaff: [] }),
    drive,
    tmpRoot: fh,
    hostClaudeDir: path.join(tmp, "claude"),
    forbidden: { home: tmp, brownieHome: fh, dockerSockets: [] },
    githubUrl: `file://${tmp}/gh`,
    now: () => new Date(nowMs),
    log: (m) => logged.push(m),
  });
  sweep = new LibrarySweep({
    sources: svc,
    store,
    drive,
    now: () => new Date(nowMs),
    log: (m) => logged.push(m),
  });
});
afterEach(async () => {
  await sweep.stop();
  await rm(tmp, { recursive: true, force: true });
  vi.useRealTimers();
});

const SHA = "a".repeat(40);
const _NEW = "b".repeat(40);
const row = (id: string, o: Partial<SkillSourceRow> = {}): SkillSourceRow => ({
  id,
  kind: "github",
  path: null,
  repo: "acme/x",
  subpath: "",
  branch: "main",
  commit: SHA,
  committedAt: null,
  subject: null,
  trees: null,
  updateCommit: null,
  updateAt: null,
  updateSubject: null,
  checkedAt: null,
  checkError: null,
  skills: ["tdd"],
  state: "ready",
  startedAt: new Date(T0),
  addedById: "u-or",
  addedAt: new Date(T0),
  deletedAt: null,
  ...o,
});
/** A source's skill on the drive, with its install record. */
const cache = async (id: string) => {
  await drive.write(`/library/${id}/tdd/SKILL.md`, Buffer.from("x"));
  await drive.write(
    `/library/${id}/.brownie-install.json`,
    Buffer.from(JSON.stringify({ commit: SHA, exec: {} })),
  );
  return `/library/${id}`;
};
const has = (folder: string) => [...drive.files().keys()].some((k) => k.startsWith(`${folder}/`));
const preview = (name: string, ageMs: number) => {
  const dir = path.join(fh, "preview", name);
  mkdirSync(dir, { recursive: true });
  const t = new Date(nowMs - ageMs);
  utimesSync(dir, t, t);
  return dir;
};
const ids = async () => (await store.all()).map((r) => r.id);

test("previews older than an hour are removed and newer ones kept", async () => {
  const old = preview("old", 61 * 60_000);
  const fresh = preview("fresh", 59 * 60_000);
  await sweep.purge();
  expect([existsSync(old), existsSync(fresh)]).toEqual([false, true]);
});

test("a source past its Undo window is purged with its drive folder, one inside it is kept", async () => {
  await store.insert(row("gone", { deletedAt: new Date(T0 - 31_000) }));
  await store.insert(row("undoable", { deletedAt: new Date(T0 - 29_000) }));
  const goneDir = await cache("gone");
  const undoDir = await cache("undoable");
  await sweep.purge();
  expect(await ids()).toEqual(["undoable"]);
  expect([has(goneDir), has(undoDir)]).toEqual([false, true]);
});

test("removing a Library source deletes its drive folder after the undo window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  await store.insert(row("src"));
  const folder = await cache("src");
  const timed = new SourcesService({
    store,
    usedByAny: async () => ({ kits: [], profiles: [], agents: [] }),
    usersForRefusal: async () => ({ kits: [], profiles: [], agents: [], chiefsOfStaff: [] }),
    drive,
    tmpRoot: fh,
    hostClaudeDir: path.join(tmp, "claude"),
    forbidden: { home: tmp, brownieHome: fh, dockerSockets: [] },
    githubUrl: `file://${tmp}/gh`,
    now: () => new Date(nowMs),
    purgeAfter: (ms) => sweep.purgeAfter(ms),
    log: (m) => logged.push(m),
  });
  await timed.remove("src", SYSTEM, A_HUMAN);
  // Inside the window the folder is still there, and Undo could bring it back.
  expect(has(folder)).toBe(true);
  nowMs += 31_000;
  await vi.advanceTimersByTimeAsync(30_250);
  await sweep.stop();
  expect(await ids()).toEqual([]);
  expect(has(folder)).toBe(false);
});

test("boot purge removes every soft-deleted row, whatever its window, and every preview", async () => {
  await store.insert(row("recent", { deletedAt: new Date(T0 - 1000) }));
  await store.insert(row("live"));
  const liveDir = await cache("live");
  const recentDir = await cache("recent");
  const p = preview("p", 1000);
  await sweep.bootPurge();
  expect(await ids()).toEqual(["live"]);
  expect([has(liveDir), has(recentDir), existsSync(p)]).toEqual([true, false, false]);
});

test("the drive folder of a vanished row is removed, a live one and the host mirror stay", async () => {
  await store.insert(row("a"));
  const live = await cache("a");
  const orphan = await cache("nobody");
  await drive.write("/library/host/x/SKILL.md", Buffer.from("h"));
  await sweep.purge();
  expect([has(live), has(orphan), has("/library/host")]).toEqual([true, false, true]);
});

test("the one-shot purge fires after the Undo window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  await store.insert(row("gone", { deletedAt: new Date(T0 - 31_000) }));
  sweep.purgeAfter(30_000);
  await vi.advanceTimersByTimeAsync(30_250);
  await sweep.stop();
  expect(await ids()).toEqual([]);
});

test("stop cancels timers that haven't fired", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  await store.insert(row("gone", { deletedAt: new Date(T0 - 31_000) }));
  sweep.start();
  sweep.purgeAfter(30_000);
  await sweep.stop();
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
  expect(await ids()).toEqual(["gone"]);
});

test("the hourly timer purges", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  await store.insert(row("gone", { deletedAt: new Date(T0 - 31_000) }));
  sweep.start();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  await sweep.stop();
  expect(await ids()).toEqual([]);
});

test("one source that can't be purged doesn't stop the others, and the rest are announced", async () => {
  const published: number[] = [];
  await store.insert(row("bad", { deletedAt: new Date(T0 - 60_000) }));
  await store.insert(row("good", { deletedAt: new Date(T0 - 60_000), addedAt: new Date(T0 + 1) }));
  const failing: SourcesStore = {
    ...store,
    delete: async (id) => {
      if (id === "bad") throw new Error("disk says no");
      await store.delete(id);
    },
  };
  const s = new LibrarySweep({
    sources: svc,
    store: failing,
    drive,
    now: () => new Date(nowMs),
    publish: () => published.push(1),
    log: (m) => logged.push(m),
  });
  await s.purge();
  expect(await ids()).toEqual(["bad"]);
  expect(logged).toEqual(["purging source bad failed"]);
  expect(published).toEqual([1]);
});

test("boot purge starts the repair of interrupted adds without waiting for it", async () => {
  await store.insert(row("stuck", { state: "adding" }));
  await sweep.bootPurge();
  await svc.idle();
  // Its repo can't be fetched, so the repair removed it.
  expect(await ids()).toEqual([]);
});
