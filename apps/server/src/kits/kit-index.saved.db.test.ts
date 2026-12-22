import { schema } from "@brownie/db";
import type { AnyEvent, ConfigSnapshot } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConfigChanges, dbConfigChangeAgents } from "../agents/config-changes.ts";
import { ConfigResolver } from "../agents/config-resolver.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { human, type KitHarness, makeKitHarness } from "./testing/kit-harness.ts";

/**
 * Plan Task 6 through the real pieces: a `KitIndex` whose writes go through `ConfigChanges.kitSaved`, a real
 * `ConfigResolver` over the same index and the SQL reads; only the runtimes, event store and bus are fakes. A running
 * agent's restart check re-reads its config through the locked `layerOf`, so a deadlock fails these by timeout.
 */

let h: KitHarness;
let w: ReturnType<typeof wire>;

function wire(h: KitHarness) {
  const resolver = new ConfigResolver({
    configs: h.configs,
    library: h.library,
    kits: h.idx,
    serverImage: "img:1",
    warmWindowMinutes: () => 70,
  });
  const running = new Set<string>();
  const restarts: { id: string; current: ConfigSnapshot | undefined }[] = [];
  const notices: { id: string; lines: string[] }[] = [];
  const events: { id: string; event: AnyEvent }[] = [];
  const pending: Promise<unknown>[] = [];
  const changes = new ConfigChanges({
    agents: dbConfigChangeAgents(h.db, resolver, h.configs),
    store: {
      append: async (id: string, _turn: string | null, event: AnyEvent) => {
        events.push({ id, event });
        return {} as never;
      },
      refOfAgent: async (id: string) => id,
    },
    runtimes: {
      browserChanged: async () => {},
      get: async (id: string) =>
        ({
          hasProcess: () => running.has(id),
          appendConfigChanged: async (by: string, c: string[]) =>
            void events.push({ id, event: { type: "config_changed", by, changes: c } }),
        }) as never,
      recordConfigNotice: async (id: string, lines: string[]) => void notices.push({ id, lines }),
      recordReportNotice: async () => {},
      requestRestart: (
        id: string,
        opts?: { current?: () => Promise<ConfigSnapshot | undefined> },
      ) => {
        const p = (async () => restarts.push({ id, current: await opts?.current?.() }))();
        pending.push(p);
        return p.then(() => {});
      },
      setNextImage: () => {},
      imageRef: () => undefined,
      startedOf: () => undefined,
    },
    bus: { publishAll: () => {}, publishToUser: () => {} },
    log: {
      error: (o: unknown) => {
        throw new Error(`logged an error: ${String((o as { err?: unknown }).err)}`);
      },
    },
    resolver,
    kits: h.idx,
    profiles: { scan: async () => {} },
  });
  const settled = async () => {
    await new Promise((r) => setImmediate(r));
    await Promise.all(pending);
  };
  return { changes, resolver, running, restarts, notices, events, settled };
}

beforeEach(async () => {
  h = await makeKitHarness({ changes: () => w.changes });
  w = wire(h);
  await h.db.insert(schema.credentials).values({
    id: "c-work",
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: Buffer.from("x"),
  });
  await h.secret("gh");
  await h.secret("vault-key-zq");
  await h.write("github", { "kit.yaml": "secrets:\n  GH_TOKEN: gh\n" });
});
afterEach(() => h.close());

const carries = (kits: string[]) =>
  `harness: claude\nrunner: this-machine-docker\ncredential: work\nkits: [${kits.join(", ")}]\n`;
const edit = async (kit: string, content: string) =>
  h.idx.writeFile(kit, "kit.yaml", content, await h.hashOf(kit, "kit.yaml"), human);

test("adding secrets NEW to kit github: each live carrier (a spawned one too) gets one restart check and a notice naming NEW; an archived carrier and a non-carrier get none", async () => {
  const lead = await h.agentWith({ handle: "lead", yaml: carries(["github"]) });
  const idle = await h.agentWith({ handle: "idle", yaml: carries(["github"]) });
  const kid = await h.agentWith({ handle: "kid", yaml: carries(["github"]), reportsTo: lead.id });
  const other = await h.agentWith({ handle: "other", yaml: carries([]) });
  const archived = await h.agentWith({
    handle: "old",
    yaml: carries(["github"]),
    archived: true,
  });
  for (const a of [lead, kid, other, archived]) w.running.add(a.id);

  await edit("github", "secrets:\n  GH_TOKEN: gh\n  NEW: vault-key-zq\n");
  await w.settled();

  expect(w.restarts.map((r) => r.id).sort()).toEqual([lead.id, kid.id].sort());
  // The restart check re-read each config through the locked index, after the write.
  for (const r of w.restarts)
    expect(r.current?.capabilities?.env.map((e) => e.key)).toEqual(["GH_TOKEN", "NEW"]);
  expect(w.notices.map((n) => n.id).sort()).toEqual([lead.id, idle.id, kid.id].sort());
  for (const n of w.notices) expect(n.lines).toEqual(["added secret NEW"]);
  expect(w.events.map((e) => e.id).sort()).toEqual([lead.id, idle.id, kid.id].sort());
  for (const e of w.events)
    expect(e.event).toEqual({
      type: "config_changed",
      by: "<@k7x2m9qd>",
      changes: ["added secret NEW"],
    });
  expect(JSON.stringify([w.notices, w.events])).not.toContain("vault-key-zq");
  // The index still serves locked reads afterwards (nothing left holding the lock).
  expect((await h.idx.layerOf("github")).secrets).toEqual({ GH_TOKEN: "gh", NEW: "vault-key-zq" });
});

test("editing default reaches every live agent; a display_name edit restarts nobody and writes no event", async () => {
  const a = await h.agentWith({ handle: "plain", yaml: carries([]) });
  const b = await h.agentWith({ handle: "gh-dev", yaml: carries(["github"]) });
  for (const x of [a, b]) w.running.add(x.id);

  await edit("default", "description: Every agent.\nenv:\n  LANG: C\n");
  await w.settled();
  expect(w.restarts.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  expect(w.notices.map((n) => n.lines)).toEqual([["env LANG added"], ["env LANG added"]]);

  w.restarts.length = 0;
  w.notices.length = 0;
  w.events.length = 0;
  await edit("github", "display_name: GitHub\nsecrets:\n  GH_TOKEN: gh\n");
  await w.settled();
  expect([w.restarts, w.notices, w.events]).toEqual([[], [], []]);
});

test("a refused write (stale hash) restarts nobody; concurrent saves of two kits both land without a deadlock", async () => {
  const a = await h.agentWith({ handle: "both", yaml: carries(["github", "acme"]) });
  w.running.add(a.id);
  await h.write("acme", { "kit.yaml": "env:\n  ACME: one\n" });
  const [row] = await agentRecords(h.db, SYSTEM, eq(schema.agents.id, a.id));
  if (!row) throw new Error("no agent row");

  await expect(
    h.idx.writeFile("github", "kit.yaml", "env:\n  X: y\n", "stale", human),
  ).rejects.toMatchObject({ status: 409, code: "changed_on_disk" });
  await w.settled();
  expect(w.restarts).toEqual([]);

  await Promise.all([
    edit("github", "secrets:\n  GH_TOKEN: gh\n  NEW: vault-key-zq\n"),
    edit("acme", "env:\n  ACME: two\n"),
    h.idx.layerOf("github"),
    w.resolver.effective(row),
  ]);
  await w.settled();
  expect(w.restarts.length).toBeGreaterThanOrEqual(1);
  expect(new Set(w.notices.flatMap((n) => n.lines))).toEqual(
    new Set(["added secret NEW", "env ACME changed"]),
  );
});
