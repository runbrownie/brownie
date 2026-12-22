import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import type { ConfigChanges } from "../../agents/config-changes.ts";
import { ConfigReadModel } from "../../agents/config-read-model.ts";
import { PolicyInputs } from "../../agents/policy-inputs.ts";
import { seedConfigAgent, testConfigStore } from "../../agents/testing/config-agents.ts";
import { loadConfig } from "../../config.ts";
import { kitFolder } from "../../drive/layout.ts";
import { driveOfHome } from "../../drive/testing/home-drive.ts";
import { ProfileIndex } from "../../profiles/profile-index.ts";
import { writeProfileFiles } from "../../profiles/testing/profile-files.ts";
import { thisMachineTestRunners } from "../../runners/testing/this-machine.ts";
import { createTestDb } from "../../test/helpers.ts";
import { hostOnlyLibrary, writeHostSkill } from "../../test/library.ts";
import { seedTestUser } from "../../test/principals.ts";
import { KeyedMutex } from "../../workspace/lock.ts";
import { KitIndex } from "../kit-index.ts";
import { kitDoc, writeKitFiles } from "./kit-files.ts";

export const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
/** A regular agent: the index judges an actor by its kind alone, so no agent row is needed. */
export const agent: Actor = { kind: "agent", id: "id-hr", ref: "h4r7b0tq", handle: "hr-bot" };

/**
 * A `KitIndex` over a fresh test database and a tmp `BROWNIE_HOME`, with host skills `tdd` and `gh`, a `ProfileIndex`
 * (profile carriers) and helpers to seed agents, secrets and projects. `default` is ensured, as at boot. Given
 * `changes`, kit writes go through its `kitSaved`, as in the app.
 */
export async function makeKitHarness(o: { changes?: () => Pick<ConfigChanges, "kitSaved"> } = {}) {
  const t = await createTestDb();
  await seedTestUser(t.db, "or");
  const home = mkdtempSync(path.join(tmpdir(), "kits-"));
  const hostClaude = mkdtempSync(path.join(tmpdir(), "kits-host-"));
  for (const n of ["tdd", "gh"]) writeHostSkill(hostClaude, n);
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
  const readModel = new ConfigReadModel({ db: t.db, configs });
  const drive = driveOfHome(home);
  const idx = new KitIndex({
    db: t.db,
    drive,
    library,
    readModel,
    policy,
    ...(o.changes ? { changes: o.changes } : {}),
  });
  const profiles = new ProfileIndex({
    db: t.db,
    drive,
    config,
    library,
    policy,
    runners,
    configs,
    kits: idx,
  });
  await idx.ensureDefault();
  const dirOf = (n: string) => kitFolder(n);
  return {
    t,
    db: t.db,
    home,
    drive,
    idx,
    configs,
    library,
    profiles,
    /** The kit's folder of trees (`skills/`). */
    dirOf,
    /** A document's stored text; absent throws. */
    async read(n: string, f: string) {
      const d = await kitDoc(t.db, n, f);
      if (!d) throw new Error(`no ${f} for kit ${n}`);
      return d.content;
    },
    hashOf: async (n: string, f: string) => (await kitDoc(t.db, n, f))?.hash ?? null,
    /**
     * A kit with the given files (`writeKitFiles`: documents, and tree paths on disk); kit.yaml defaults to a one-line
     * description. Returns its folder of trees.
     */
    async write(name: string, files: Record<string, string | null> = {}) {
      await writeKitFiles(t.db, home, name, {
        "kit.yaml": `description: The ${name} kit.\n`,
        ...files,
      });
      return dirOf(name);
    },
    /** A bundled skill `/kits/<kit>/skills/<skill>/SKILL.md` on the drive. */
    async bundle(kit: string, skill: string) {
      const d = `${dirOf(kit)}/skills/${skill}`;
      await drive.write(`${d}/SKILL.md`, Buffer.from(`---\nname: ${skill}\ndescription: x\n---\n`));
      return d;
    },
    /** A profile (indexed), e.g. one that carries a kit. */
    async profile(name: string, yaml: string) {
      await writeProfileFiles(t.db, home, name, {
        "profile.yaml": yaml,
        "AGENTS.md": `# ${name}\n`,
      });
      await profiles.scanOne(name);
    },
    agentWith: (a: Parameters<typeof seedConfigAgent>[2]) => seedConfigAgent(t.db, home, a),
    async secret(key: string) {
      await t.db
        .insert(schema.secrets)
        .values({ id: randomUUID(), key, displayName: key, valueEnc: Buffer.from("x") });
    },
    async project(name: string) {
      const dir = mkdtempSync(path.join(tmpdir(), `kits-proj-${name}-`));
      await t.db.insert(schema.projects).values({ id: randomUUID(), name, hostPath: dir });
    },
    close: () => t.close(),
  };
}
export type KitHarness = Awaited<ReturnType<typeof makeKitHarness>>;
