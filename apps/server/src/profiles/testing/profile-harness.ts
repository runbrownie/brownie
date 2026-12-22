import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { PolicyInputs } from "../../agents/policy-inputs.ts";
import { seedConfigAgent, testConfigStore } from "../../agents/testing/config-agents.ts";
import { loadConfig } from "../../config.ts";
import { profileFolder } from "../../drive/layout.ts";
import { driveOfHome } from "../../drive/testing/home-drive.ts";
import { testKitIndex } from "../../kits/testing/fake-kits.ts";
import { agentActor } from "../../principals/agent-actor.ts";
import { thisMachineTestRunners } from "../../runners/testing/this-machine.ts";
import { createTestDb } from "../../test/helpers.ts";
import { hostOnlyLibrary, writeHostSkill } from "../../test/library.ts";
import { seedTestUser } from "../../test/principals.ts";
import { KeyedMutex } from "../../workspace/lock.ts";
import { ProfileIndex } from "../profile-index.ts";
import { profileDoc, writeProfileFiles } from "./profile-files.ts";

export const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
/** A regular agent: the index judges an actor by its kind alone, so no agent row is needed. */
export const agent: Actor = { kind: "agent", id: "id-hr", ref: "h4r7b0tq", handle: "hr-bot" };

/**
 * The three agent actors a human-only rule tells apart, read as the server reads them (`agentActor`): a regular agent,
 * a Chief of Staff of an enabled owner (acts as its human), and one whose owner is disabled (a plain agent again).
 */
export async function seedAgentActors(db: Db, home: string) {
  const owner = await seedTestUser(db, "or");
  const gone = await seedTestUser(db, "gone");
  await db.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, gone.id));
  const make = async (handle: string, cos: boolean, reportsTo: string) => {
    const a = await seedConfigAgent(db, home, { handle, kind: "persistent", reportsTo });
    if (cos)
      await db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, a.id));
    return agentActor(db, a.id);
  };
  return {
    regular: await make("actor-regular", false, owner.id),
    cos: await make("actor-cos", true, owner.id),
    cosOfDisabledOwner: await make("actor-cos-gone", true, gone.id),
  };
}

/**
 * A `ProfileIndex` over a fresh test database and a tmp `BROWNIE_HOME`, with host skills `tdd` and `release`.
 */
export async function makeProfileHarness() {
  const t = await createTestDb();
  const home = mkdtempSync(path.join(tmpdir(), "profiles-"));
  const hostClaude = mkdtempSync(path.join(tmpdir(), "profiles-host-"));
  for (const n of ["tdd", "release"]) writeHostSkill(hostClaude, n);
  const config = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: "k".repeat(40),
    BROWNIE_HOME: home,
    BROWNIE_HOST_CLAUDE_DIR: hostClaude,
  });
  const runners = thisMachineTestRunners();
  const policy = new PolicyInputs({ runners });
  const configs = testConfigStore(t.db, home, new KeyedMutex());
  const library = hostOnlyLibrary(hostClaude);
  const kits = testKitIndex({ db: t.db, drive: driveOfHome(home), library, configs, policy });
  /** The vault's secret values by key, as the proxy password's value check reads them (browser spec §8.7). */
  const secretValues = new Map<string, string>();
  const drive = driveOfHome(home);
  const idx = new ProfileIndex({
    db: t.db,
    drive,
    config,
    library,
    policy,
    runners,
    configs,
    kits,
    secretValue: async (key) => secretValues.get(key),
  });
  const dirOf = (n: string) => profileFolder(n);
  return {
    t,
    db: t.db,
    home,
    drive,
    idx,
    kits,
    configs,
    secretValues,
    /** The profile's folder of trees (`skills/`, `files/`, `avatar.svg`). */
    dirOf,
    /** A document's stored text; absent throws. */
    async read(n: string, f: string) {
      const d = await profileDoc(t.db, n, f);
      if (!d) throw new Error(`no ${f} for profile ${n}`);
      return d.content;
    },
    hashOf: async (n: string, f: string) => (await profileDoc(t.db, n, f))?.hash ?? null,
    /**
     * A profile with the given files (`writeProfileFiles`: documents, and tree paths on disk); profile.yaml and
     * AGENTS.md default to a valid minimal pair. Returns its folder of trees.
     */
    async write(name: string, files: Record<string, string | null> = {}) {
      await writeProfileFiles(t.db, home, name, {
        "profile.yaml": `harness: claude\ndescription: The ${name} profile.\n`,
        "AGENTS.md": `# ${name}\n`,
        ...files,
      });
      return dirOf(name);
    },
    close: () => t.close(),
  };
}
export type ProfileHarness = Awaited<ReturnType<typeof makeProfileHarness>>;
