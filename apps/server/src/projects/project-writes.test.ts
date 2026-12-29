import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DriveError } from "../drive/client.ts";
import { ApiError } from "../errors.ts";
import { ProjectWrites } from "./project-writes.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Whether `quiet` has resolved, after what is due at once has run. */
function watch(writes: ProjectWrites, id: string, signal = new AbortController().signal) {
  const state = { quiet: false };
  void writes.quiet(id, signal).then(() => {
    state.quiet = true;
  });
  return async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    return state.quiet;
  };
}

/** A change that runs until it is ended. */
function change(writes: ProjectWrites, id: string) {
  let end = (_err?: unknown) => {};
  const done = writes.during(
    id,
    () =>
      new Promise<string>((resolve, reject) => {
        end = (err) => (err ? reject(err) : resolve("made"));
      }),
  );
  done.catch(() => {});
  return { done, end: (err?: unknown) => end(err) };
}

test("a project with no change is quiet at once", async () => {
  expect(await watch(new ProjectWrites({}), "a")()).toBe(true);
});

test("a project is quiet once every change of it has ended, whatever runs in another", async () => {
  const writes = new ProjectWrites({});
  const [one, two] = [change(writes, "a"), change(writes, "a")];
  change(writes, "b");
  const quiet = watch(writes, "a");
  one.end();
  expect(await quiet()).toBe(false);
  await expect(one.done).resolves.toBe("made");
  two.end();
  expect(await quiet()).toBe(true);
});

test("an id in capitals is the same project", async () => {
  const writes = new ProjectWrites({});
  change(writes, "0A0A");
  expect(await watch(writes, "0a0a")()).toBe(false);
});

const lost = new DriveError(502, "connection_lost", "lost");
const late = new DriveError(504, "timeout", "late");
const gateway = new DriveError(502, "drive_error", "The drive answered 502.");
/** An answer of the API that keeps what the drive said. */
const told = (cause: DriveError) =>
  Object.assign(new ApiError(502, "drive_error", "no"), { cause });

test.each<[string, Error]>([
  ["timed out", late],
  ["lost its connection", lost],
  ["is told as something else", told(late)],
  ["the drive answered with 500", new DriveError(500, "internal", "disk full")],
  ["the drive answered with 502", gateway],
  ["is told as something else after a 502", told(gateway)],
])("a change that %s may still land, so the project is quiet a minute later", async (_, err) => {
  const writes = new ProjectWrites({});
  const one = change(writes, "a");
  one.end(err);
  await expect(one.done).rejects.toBe(err);
  const quiet = watch(writes, "a");
  expect(await quiet(59_999)).toBe(false);
  expect(await quiet(1)).toBe(true);
});

const forbidden = new DriveError(403, "forbidden", "no");

test.each<[string, Error]>([
  ["the drive refused as too large", new DriveError(413, "too_large", "no")],
  ["the drive refused with 403", forbidden],
  ["the drive refused with 412", new DriveError(412, "stale", "no")],
  [
    "was refused outside the folder",
    new DriveError(403, "outside_folder", "no", { cause: forbidden }),
  ],
  ["the drive refused, told as something else", told(forbidden)],
  ["the server refused for an archived project", new ApiError(409, "project_archived", "no")],
  ["the server refused as a conflict", new ApiError(409, "changed_on_disk", "no")],
  ["failed without a call to the drive", new Error("no")],
])("a change that %s leaves nothing to wait for", async (_, err) => {
  const writes = new ProjectWrites({});
  const one = change(writes, "a");
  one.end(err);
  await expect(one.done).rejects.toBe(err);
  expect(await watch(writes, "a")()).toBe(true);
});

test("a change that starts while the last one may still land is waited for too", async () => {
  const writes = new ProjectWrites({ settleMs: 1000 });
  const one = change(writes, "a");
  one.end(late);
  await expect(one.done).rejects.toBe(late);
  const quiet = watch(writes, "a");
  const two = change(writes, "a");
  expect(await quiet(1000)).toBe(false);
  two.end();
  expect(await quiet()).toBe(true);
});

describe("an aborted signal", () => {
  const reason = new Error("stopped");

  test("rejects a wait with its reason at once, even for a quiet project", async () => {
    const stop = new AbortController();
    stop.abort(reason);
    await expect(new ProjectWrites({}).quiet("a", stop.signal)).rejects.toBe(reason);
  });

  test.each([
    ["a change runs", false],
    ["a change may still land", true],
  ])("ends a wait with its reason while %s", async (_, ended) => {
    const writes = new ProjectWrites({});
    const one = change(writes, "a");
    if (ended) {
      one.end(late);
      await expect(one.done).rejects.toBe(late);
    }
    const stop = new AbortController();
    const waited = expect(writes.quiet("a", stop.signal)).rejects.toBe(reason);
    stop.abort(reason);
    await waited;
  });
});
