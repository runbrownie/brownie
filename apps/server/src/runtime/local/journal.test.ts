import { expect, test } from "vitest";
import { descendants, ProcessJournal, parsePs } from "./journal.ts";
import { psListing } from "./testing/ps.ts";

test("parsePs and descendants walk the tree including setsid children", () => {
  const rows = parsePs(
    " 10 1 S Wed Nov 19 10:00:00 2026\n 11 10 S Wed Nov 19 10:00:01 2026\n 12 11 S Wed Nov 19 10:00:02 2026\n 13 1 S Wed Nov 19 10:00:03 2026\n",
  );
  expect(descendants(rows, 10).map((r) => r.pid)).toEqual([11, 12]);
});

test("parsePs normalizes the padded day and skips junk lines", () => {
  expect(parsePs("  7   1 Ss Sun Nov  9 08:00:00 2026\n\nnot a row\n")).toEqual([
    { pid: 7, ppid: 1, state: "Ss", start: "Sun Nov 9 08:00:00 2026" },
  ]);
});

test("descendants survives a ppid cycle", () => {
  const rows = [
    { pid: 11, ppid: 12, state: "S", start: "S" },
    { pid: 12, ppid: 11, state: "S", start: "S" },
    { pid: 13, ppid: 10, state: "S", start: "S" },
  ];
  expect(descendants(rows, 10).map((r) => r.pid)).toEqual([13]);
});

test("the journal records and reaps the harness process under proc", async () => {
  const kills: [number, string][] = [];
  const gone = new Set<number>();
  const rows = [
    " 10 5 S Wed Nov 19 10:00:00 2026",
    " 11 10 S Wed Nov 19 10:00:01 2026",
    " 20 1 S X",
    " 30 1 S Y",
    " 31 30 S Z",
  ];
  const j = new ProcessJournal({
    parentPid: 5,
    kill: (p, sig) => {
      kills.push([p, sig]);
      gone.add(p);
    },
    sleep: async () => {},
    ps: async () => `${rows.filter((r) => !gone.has(Number.parseInt(r, 10))).join("\n")}\n`,
  });
  const snap = await j.snapshot(10);
  expect(snap).toEqual({
    proc: { pid: 10, start: "Wed Nov 19 10:00:00 2026" },
    descendants: [{ pid: 11, start: "Wed Nov 19 10:00:01 2026" }],
  });
  expect(await j.reap(snap)).toBe(2);
  expect(kills.map((k) => k[0])).toContain(10);
  await expect(j.snapshot(99)).rejects.toThrow("not running");
  // The harness's pid reused by a process that isn't the server's child: never journaled.
  await expect(j.snapshot(30)).rejects.toThrow("not the server's child");
});

test("reap never signals a pid whose start time changed", async () => {
  const kills: [number, string][] = [];
  const j = new ProcessJournal({
    ps: async () =>
      psListing(
        kills.length
          ? [[11, "OTHER"]]
          : [
              [10, "S"],
              [11, "OTHER"],
            ],
      ),
    kill: (p, s) => kills.push([p, s]),
    sleep: async () => {},
  });
  await j.reap({ proc: { pid: 10, start: "S" }, descendants: [{ pid: 11, start: "S" }] });
  expect(kills.map((k) => k[0])).not.toContain(11);
});

test("reap: SIGTERM, 3 s, then SIGKILL only the survivors that still match", async () => {
  const kills: [number, string][] = [];
  const sleeps: number[] = [];
  // 11 exits on SIGTERM; 12 survives it; 13 is gone after the wait and its pid reused
  const running = new Map([
    [11, "S"],
    [12, "S"],
    [13, "S"],
  ]);
  const j = new ProcessJournal({
    ps: async () => psListing(running),
    kill: (p, s) => {
      kills.push([p, s]);
      if (p === 11 || s === "SIGKILL") running.delete(p);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      running.set(13, "REUSED");
    },
  });
  const n = await j.reap({
    descendants: [
      { pid: 11, start: "S" },
      { pid: 12, start: "S" },
      { pid: 13, start: "S" },
    ],
  });
  expect(n).toBe(3);
  expect(sleeps).toEqual([3000]);
  expect(kills).toEqual([
    [11, "SIGTERM"],
    [12, "SIGTERM"],
    [13, "SIGTERM"],
    [12, "SIGKILL"],
  ]);
});

/** A reap of one journaled process (pid 10, started "S") over what each look lists, in order; the last one repeats. */
function reapOver(
  looks: (string | Error)[],
  o: { kill?: (sig: NodeJS.Signals) => void; remote?: boolean } = {},
) {
  const kills: NodeJS.Signals[] = [];
  let n = 0;
  const j = new ProcessJournal({
    ...(o.remote ? { remote: true } : {}),
    ps: async () => {
      const look = looks[Math.min(n++, looks.length - 1)] as string | Error;
      if (look instanceof Error) throw look;
      return look;
    },
    kill: (_p, sig) => {
      kills.push(sig);
      o.kill?.(sig);
    },
    sleep: async () => {},
  });
  const comm = o.remote ? { comm: "claude" } : {};
  return { kills, reap: j.reap({ proc: { pid: 10, start: "S", ...comm }, descendants: [] }) };
}
const RUNNING = psListing([[10, "S"]]);
const GONE = psListing([]);
const FAILED = new Error("ps timed out");

test.each([
  ["ps fails", FAILED],
  ["ps lists nothing", ""],
  ["ps prints something else", "usage: ps [options]\n"],
])(
  "a reap that can't tell whether a process runs throws and signals nothing (%s)",
  async (_, look) => {
    const r = reapOver([look]);

    await expect(r.reap).rejects.toThrow("couldn't check");
    expect(r.kills).toEqual([]);
  },
);

test("one failed listing is tried again before the reap gives up", async () => {
  const r = reapOver([FAILED, RUNNING, GONE]);

  await expect(r.reap).resolves.toBe(1);
  expect(r.kills).toEqual(["SIGTERM"]);
});

test("a process that can't be checked after SIGTERM isn't counted as stopped", async () => {
  const r = reapOver([RUNNING, FAILED]);

  await expect(r.reap).rejects.toThrow("couldn't check");
});

test("a process still running after SIGKILL fails the reap", async () => {
  const r = reapOver([RUNNING]);

  await expect(r.reap).rejects.toThrow("still running");
  expect(r.kills).toEqual(["SIGTERM", "SIGKILL"]);
});

test("a process that takes a moment to go after SIGKILL is waited for", async () => {
  const r = reapOver([RUNNING, RUNNING, RUNNING, RUNNING, GONE]);

  await expect(r.reap).resolves.toBe(1);
});

test("a zombie counts as gone", async () => {
  const zombie = psListing([[10, { start: "S", state: "Z" }]]);

  await expect(reapOver([zombie]).reap).resolves.toBe(0);
  const killed = reapOver([RUNNING, zombie]);
  await expect(killed.reap).resolves.toBe(1);
  expect(killed.kills).toEqual(["SIGTERM"]);
});

test("a process that changed its name is no longer ours: never signalled, and no failure", async () => {
  const r = reapOver([psListing([[10, { start: "S", comm: "sleep" }]])], { remote: true });

  await expect(r.reap).resolves.toBe(0);
  expect(r.kills).toEqual([]);
});

const refused = () => {
  throw new Error("kill failed");
};

test("a signal that fails for a process that is gone by then is not a failure", async () => {
  await expect(reapOver([RUNNING, GONE], { kill: refused }).reap).resolves.toBe(0);
});

test("a signal that fails for a process that keeps running fails the reap", async () => {
  await expect(reapOver([RUNNING], { kill: refused }).reap).rejects.toThrow("still running");
});

test("reap fails closed: no start time, an unknown pid, init or the server itself are never signalled", async () => {
  const kills: number[] = [];
  const sleeps: number[] = [];
  const j = new ProcessJournal({
    ps: async () => psListing([[60, "S"]]),
    kill: (p) => kills.push(p),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const n = await j.reap({
    proc: { pid: 50, start: "S" },
    descendants: [
      { pid: 1, start: "S" },
      { pid: 0, start: "S" },
      { pid: -10, start: "S" },
      { pid: process.pid, start: "S" },
      { pid: 60, start: "" },
    ],
  });
  expect(n).toBe(0);
  expect(kills).toEqual([]);
  expect(sleeps).toEqual([]); // nothing signalled: no wait
});

test("a remote reap never signals an entry without its name, however its start time matches", async () => {
  const kills: number[] = [];
  const j = new ProcessJournal({
    remote: true,
    ps: async () =>
      psListing([
        [5, { start: "S", comm: "x" }],
        [10, { start: "S", comm: "x" }],
        [11, { start: "S", comm: "x" }],
      ]),
    kill: (p) => kills.push(p),
    sleep: async () => {},
  });

  expect(
    await j.reap({ proc: { pid: 10, start: "S" }, descendants: [{ pid: 11, start: "S" }] }),
  ).toBe(0);
  expect(kills).toEqual([]);
});

test("a malformed entry is never signalled, and the reap doesn't throw", async () => {
  const kills: number[] = [];
  const j = new ProcessJournal({
    remote: true,
    ps: async () =>
      psListing([
        [5, { start: "S", comm: "x" }],
        [10, { start: "S", comm: "x" }],
        [11, { start: "S", comm: "x" }],
      ]),
    kill: (p) => kills.push(p),
    sleep: async () => {},
  });
  // A journal file as a cut-off write or a hand edit leaves it: parsed JSON of any shape.
  const malformed = [
    { pid: 5 },
    { pid: 6, start: 7, comm: "x" },
    { pid: "8", start: "S", comm: "x" },
    null,
  ];

  for (const proc of malformed)
    expect(await j.reap({ proc, descendants: [] } as unknown as Parameters<typeof j.reap>[0])).toBe(
      0,
    );
  expect(kills).toEqual([]);
});
