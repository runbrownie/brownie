import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ConfigReadModel, usesCredential } from "./config-read-model.ts";
import { seedConfigAgent, testConfigStore } from "./testing/config-agents.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let model: ConfigReadModel;

beforeAll(async () => {
  t = await createTestDb();
  await seedTestUser(t.db, "or");
  home = mkdtempSync(path.join(tmpdir(), "read-model-"));
  model = new ConfigReadModel({
    db: t.db,
    configs: testConfigStore(t.db, home, new KeyedMutex()),
  });
});
afterAll(() => t.close());

test("agentsUsing: own key, archived marked, spawned children follow; terminated and invalid never count", async () => {
  const own = await seedConfigAgent(t.db, home, {
    handle: "own",
    yaml: "harness: claude\nrunner: this-machine-host\ncredential: team\n",
  });
  await seedConfigAgent(t.db, home, {
    handle: "heir",
    yaml: "harness: claude\nrunner: this-machine-host\ncredential: team\n",
    archived: true,
  });
  await seedConfigAgent(t.db, home, {
    handle: "other",
    yaml: "harness: claude\nrunner: this-machine-host\ncredential: else\n",
  });
  await seedConfigAgent(t.db, home, { handle: "broken", yaml: "runtime: [\n" });
  await seedConfigAgent(t.db, home, { handle: "missing", yaml: null });
  // A spawned agent's file holds no credential: it follows its spawner.
  const kid = await seedConfigAgent(t.db, home, { handle: "kid", reportsTo: own.id });
  await seedConfigAgent(t.db, home, { handle: "dead", reportsTo: own.id, terminated: true });

  expect(await model.agentsUsing(usesCredential("team"))).toEqual([
    { id: expect.any(String), handle: "heir", archived: true },
    { id: kid.id, handle: "kid", archived: false, spawnedBy: "own" },
    { id: own.id, handle: "own", archived: false },
  ]);
});

test("agentsListing reads each agent's own file, spawned ones included", async () => {
  const lead = await seedConfigAgent(t.db, home, {
    handle: "lead",
    yaml: "harness: claude\nrunner: this-machine-host\nsecrets: {GH_TOKEN: gh}\n",
  });
  await seedConfigAgent(t.db, home, {
    handle: "lead-kid",
    reportsTo: lead.id,
    yaml: "harness: claude\nrunner: this-machine-host\nsecrets: {GH_TOKEN: gh}\n",
  });
  await seedConfigAgent(t.db, home, { handle: "lead-kid2", reportsTo: lead.id });
  expect(
    (await model.agentsListing((y) => Object.values(y.secrets).includes("gh"))).map(
      (u) => u.handle,
    ),
  ).toEqual(["lead", "lead-kid"]);
});

test("a session has no config: it is no user, and no agent the read model lists", async () => {
  const parent = await seedConfigAgent(t.db, home, {
    handle: "bparent",
    yaml: "harness: claude\nrunner: this-machine-docker\ncredential: bteam\n",
  });
  const session = await seedConfigAgent(t.db, home, {
    handle: "bparent-x",
    kind: "session",
    reportsTo: parent.id,
    yaml: null,
  });
  expect((await model.agents(SYSTEM)).map((a) => a.id)).not.toContain(session.id);
  expect(await model.agentsUsing(usesCredential("bteam"))).toEqual([
    { id: parent.id, handle: "bparent", archived: false },
  ]);
});
