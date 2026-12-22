// CI only: needs Postgres (createTestDb).

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { PolicyInputs } from "../agents/policy-inputs.ts";
import { seedConfigAgent, testConfigStore } from "../agents/testing/config-agents.ts";
import { loadConfig } from "../config.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { KitIndex } from "../kits/kit-index.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { ProfileIndex } from "../profiles/profile-index.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { LibraryIndex } from "./library-index.ts";

let tdb: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  tdb = await createTestDb();
  await seedTestUser(tdb.db, "or");
});
afterAll(async () => {
  await tdb.close();
});

test("the database store reads live sources, live agents and indexed profiles; bundled skills form profile groups", async () => {
  const { db } = tdb;
  const base = {
    kind: "github" as const,
    repo: "acme/x",
    subpath: "",
    branch: "main",
    commit: "a".repeat(40),
    state: "ready" as const,
    startedAt: new Date(),
    addedById: "u-or",
    addedAt: new Date(),
  };
  const [live] = await db
    .insert(schema.skillSources)
    .values([
      { ...base, skills: ["tdd"] },
      { ...base, skills: ["gone"], deletedAt: new Date() },
    ])
    .returning();
  const home = mkdtempSync(path.join(tmpdir(), "library-db-"));
  // The live source's fetched code, so tdd resolves and a profile listing it is valid.
  // The same drive the profile and kit trees are written to (the one of `home`).
  const drive = driveOfHome(home);
  await drive.write(
    `/library/${live?.id}/tdd/SKILL.md`,
    Buffer.from("---\nname: tdd\n---\n# tdd\n"),
  );
  await drive.write(
    `/library/${live?.id}/.brownie-install.json`,
    Buffer.from(JSON.stringify({ commit: base.commit, exec: {} })),
  );
  const agent = (handle: string, skills: string[], o: { archived?: boolean } = {}) =>
    seedConfigAgent(db, home, {
      handle,
      yaml: `harness: claude\nrunner: this-machine-host\nskills: [${skills.join(", ")}]\n`,
      ...o,
    });
  await agent("ann", ["tdd"]);
  await agent("bob", ["tdd"], { archived: true });
  await agent("cy", ["other", "tdd"]);
  // An invalid agent.yaml lists nothing.
  await seedConfigAgent(db, home, { handle: "dee", yaml: "skills: [tdd]\nbogus: 1\n" });

  // Two profiles, indexed by the real ProfileIndex: designer lists tdd and bundles x; ops lists other.
  const profile = (name: string, yaml: string, files: Record<string, string> = {}) =>
    writeProfileFiles(db, home, name, {
      "profile.yaml": yaml,
      "AGENTS.md": `# ${name}\n`,
      ...files,
    });
  await profile("designer", "harness: claude\ndescription: Designs.\nskills: [tdd]\n", {
    "skills/x/SKILL.md": "---\nname: x\ndescription: bundled one\n---\n# x\n",
  });
  // A profile whose listed skill resolves nowhere is invalid, but it still lists the name.
  await profile("ops", "harness: claude\ndescription: Operates.\nskills: [other]\n");
  const configs = testConfigStore(tdb.db, home, new KeyedMutex());
  const idx: LibraryIndex = new LibraryIndex({
    db,
    readModel: new ConfigReadModel({ db, configs }),
    hostClaudeDir: "/nonexistent",
    drive,
    profiles: () => profiles,
    kits: () => kits,
  });
  const runners = thisMachineTestRunners();
  const policy = new PolicyInputs({ runners });
  const kits = new KitIndex({
    db,
    drive,
    library: idx,
    readModel: new ConfigReadModel({ db, configs }),
    policy,
  });
  const profiles = new ProfileIndex({
    db,
    drive,
    config: loadConfig({
      DATABASE_URL: tdb.url,
      BROWNIE_SECRET_KEY: "k".repeat(40),
      BROWNIE_HOME: home,
    }),
    library: idx,
    policy,
    runners,
    configs,
    kits,
  });
  // Kit github lists tdd and bundles gh-helper; indexed by the real KitIndex.
  await writeKitFiles(db, home, "github", {
    "kit.yaml": "description: GitHub.\nskills: [tdd]\n",
    "skills/gh-helper/SKILL.md": "---\nname: gh-helper\ndescription: kit bundled\n---\n# gh\n",
  });
  expect((await kits.scan()).map((r) => [r.name, r.valid])).toEqual([
    ["default", true],
    ["github", true],
  ]);
  expect((await profiles.scan()).map((r) => [r.name, r.valid])).toEqual([
    ["designer", true],
    ["ops", false],
  ]);
  // Each live agent's skills are its agent.yaml's: archived bob and invalid dee count for nothing.
  expect(await idx.usedBy("tdd", SYSTEM)).toEqual({
    kits: ["github"],
    profiles: ["designer"],
    agents: ["ann", "cy"],
  });
  expect(await idx.usedBy("other", SYSTEM)).toEqual({
    kits: [],
    profiles: ["ops"],
    agents: ["cy"],
  });
  expect(await idx.usedByAny(["tdd", "other"], SYSTEM)).toEqual({
    kits: ["github"],
    profiles: ["designer", "ops"],
    agents: ["ann", "cy"],
  });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual([
    "host",
    expect.stringMatching(/^source:/),
    "profile:designer",
    "kit:github",
    "unknown",
  ]);
  expect(groups[1]?.skills.find((s) => s.name === "tdd")?.usedBy).toEqual({
    kits: 1,
    profiles: 1,
    agents: 2,
  });
  expect(groups[2]).toMatchObject({
    kind: "profile",
    profile: "designer",
    skills: [
      {
        name: "x",
        description: "bundled one",
        state: "ok",
        usedBy: { kits: 0, profiles: 0, agents: 0 },
      },
    ],
  });
  expect(groups[3]).toMatchObject({
    kind: "kit",
    kit: "github",
    skills: [
      {
        name: "gh-helper",
        description: "kit bundled",
        state: "ok",
        usedBy: { kits: 0, profiles: 0, agents: 0 },
      },
    ],
  });
  expect(groups[4]?.skills.map((s) => s.name)).toEqual(["other"]);
  expect((await idx.skillFiles("profile:designer", "x", SYSTEM)).walk.shown.has("SKILL.md")).toBe(
    true,
  );
  expect((await idx.skillFiles("kit:github", "gh-helper", SYSTEM)).walk.shown.has("SKILL.md")).toBe(
    true,
  );
  expect(await idx.detail("kit:github", "gh-helper", SYSTEM)).toMatchObject({
    group: "kit:github",
    users: { agents: [], profiles: [], kits: ["github"] },
  });
  // An archived agent listing the skill is no user of it.
  const users = (await idx.detail(`source:${live?.id}`, "tdd", SYSTEM)).users;
  expect(users.agents.map((a) => a.handle)).toEqual(["ann", "cy"]);
  expect(users.agents.every((a) => a.ref.length > 0)).toBe(true);
});
