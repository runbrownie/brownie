import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vitest";
import { PolicyInputs } from "../agents/policy-inputs.ts";
import { testConfigStore } from "../agents/testing/config-agents.ts";
import { loadConfig } from "../config.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { testKitIndex } from "../kits/testing/fake-kits.ts";
import { kitDoc } from "../kits/testing/kit-files.ts";
import { LibraryIndex } from "../library/library-index.ts";
import { ProfileIndex } from "../profiles/profile-index.ts";
import { profileDoc } from "../profiles/testing/profile-files.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { writeHostSkill } from "../test/library.ts";

/**
 * A profile or kit save parses its documents (the Library, the trees) before its transaction: inside it, it holds a
 * pool connection and the owner's locks, so a parse that needed a second connection would wait on itself on a busy
 * pool. Here the pool has one connection and the Library reads Postgres, as the real one does.
 */

let t: Awaited<ReturnType<typeof createTestDb>>;
let one: ReturnType<typeof postgres>;
let profiles: ProfileIndex;
let kits: ReturnType<typeof testKitIndex>;
const human = { kind: "human", ref: "k7x2m9qd", handle: "or" } as const;

beforeAll(async () => {
  t = await createTestDb();
  one = postgres(t.url, { max: 1, onnotice: () => {} });
  const db = drizzle(one, { schema }) as unknown as Db;
  const home = mkdtempSync(path.join(tmpdir(), "one-conn-"));
  const hostClaude = mkdtempSync(path.join(tmpdir(), "one-conn-host-"));
  writeHostSkill(hostClaude, "tdd");
  const library = new LibraryIndex({
    db: undefined as never,
    readModel: undefined as never,
    store: {
      // The Library's sources are Postgres rows.
      sources: async () => {
        await db.execute(sql`select 1`);
        return [];
      },
      agents: async () => [],
    },
    hostClaudeDir: hostClaude,
    drive: createFakeDrive(),
    profiles: () => ({
      names: async () => [],
      bundledSkillsOf: async () => [],
      indexedConfigs: async () => new Map(),
    }),
  });
  const runners = thisMachineTestRunners();
  const policy = new PolicyInputs({ runners });
  const configs = testConfigStore(db, home);
  kits = testKitIndex({ db, drive: driveOfHome(home), library, configs, policy });
  const config = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: "k".repeat(40),
    BROWNIE_HOME: home,
    BROWNIE_HOST_CLAUDE_DIR: hostClaude,
  });
  profiles = new ProfileIndex({
    db,
    drive: driveOfHome(home),
    config,
    library,
    policy,
    runners,
    configs,
    kits,
  });
  await kits.ensureDefault();
});
afterAll(async () => {
  await one.end({ timeout: 1 });
  await t.close();
});

/** The save, or a failure once it has waited far longer than a save takes. */
const settled = <T>(p: Promise<T>) =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("the save waited on the pool")), 3000).unref(),
    ),
  ]);

test("a profile save that lists a Library skill completes on a one-connection pool", async () => {
  await settled(profiles.create({ name: "dev", description: "D.", harness: "claude" }, human));
  const yaml = "harness: claude\ndescription: D.\nskills: [tdd]\n";
  const base = (await profileDoc(t.db, "dev", "profile.yaml"))?.hash ?? null;
  const res = await settled(profiles.writeFile("dev", "profile.yaml", yaml, base, human));
  expect(res.issues).toEqual([]);
});

test("a kit save that lists a Library skill completes on a one-connection pool", async () => {
  await settled(kits.create({ name: "acme" }, human));
  const res = await settled(
    kits.writeFiles(
      "acme",
      {
        "kit.yaml": {
          content: "skills: [tdd]\n",
          baseHash: (await kitDoc(t.db, "acme", "kit.yaml"))?.hash ?? null,
        },
      },
      human,
    ),
  );
  expect(res.issues).toEqual([]);
});
