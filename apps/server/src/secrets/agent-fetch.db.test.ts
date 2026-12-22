import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { ConfigResolver } from "../agents/config-resolver.ts";
import type { AgentConfigStore } from "../agents/config-store.ts";
import { secretStartError } from "../agents/errors.ts";
import { PolicyInputs } from "../agents/policy-inputs.ts";
import { testConfigStore } from "../agents/testing/config-agents.ts";
import { Vault } from "../crypto/vault.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { KitIndex } from "../kits/kit-index.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { hostOnlyLibrary } from "../test/library.ts";
import { seedTestPrincipal, testManagerUserId, testRef } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { createSecretsFetch, SECRETS_UNAUTHORIZED } from "./agent-fetch.ts";

const vault = new Vault("f".repeat(40));
const GH = "synthetic-gh-0123456789";
const NPM = "synthetic-npm-0123456789";
const FIGMA = "synthetic-figma-0123456789";

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let lock: KeyedMutex;
let configs: AgentConfigStore;
let kits: KitIndex;
let fetchSecrets: ReturnType<typeof createSecretsFetch>;
let logged: { obj: unknown; msg: unknown }[];
let seq = 0;

const capture = {
  level: "info",
  info: (obj: unknown, msg: unknown) => logged.push({ obj, msg }),
  warn() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  silent() {},
  child() {
    return capture;
  },
} as never;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

beforeEach(async () => {
  await t.sql`delete from agents`;
  await t.sql`delete from secrets`;
  await t.sql`delete from kits`;
  logged = [];
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-fetch-")));
  const hs = mkdtempSync(path.join(tmpdir(), "hs-"));
  await t.db.insert(schema.secrets).values([
    { id: "s1", key: "gh", displayName: "gh", valueEnc: vault.seal(GH, "secrets:s1") },
    { id: "s2", key: "npm", displayName: "npm", valueEnc: vault.seal(NPM, "secrets:s2") },
    { id: "s3", key: "figma", displayName: "figma", valueEnc: vault.seal(FIGMA, "secrets:s3") },
  ]);
  lock = new KeyedMutex();
  const library = hostOnlyLibrary(hs);
  configs = testConfigStore(t.db, home, lock);
  kits = new KitIndex({
    db: t.db,
    drive: driveOfHome(home),
    library,
    readModel: new ConfigReadModel({ db: t.db, configs }),
    policy: new PolicyInputs({ runners: thisMachineTestRunners() }),
  });
  await kits.ensureDefault();
  const resolver = new ConfigResolver({
    configs,
    library,
    kits,
    serverImage: "img:default",
    warmWindowMinutes: () => 70,
  });
  fetchSecrets = createSecretsFetch({ db: t.db, vault, resolver, log: capture });
});

async function writeKit(name: string, yaml: string) {
  await writeKitFiles(t.db, home, name, { "kit.yaml": yaml });
  await kits.scanOne(name);
}

async function seedAgent(o: {
  yaml: string;
  kind?: "persistent" | "ephemeral";
  reportsTo?: string;
}): Promise<{ id: string; ref: string }> {
  seq += 1;
  const id = `f-${seq}`;
  await seedTestPrincipal(t.db, "agent", `fetch-${seq}`, id);
  await t.db.insert(schema.agents).values({
    id,
    displayName: "Agent",
    kind: o.kind ?? "persistent",
    reportsTo: o.reportsTo ?? (await testManagerUserId(t.db)),
  });
  const ref = testRef(id);
  const yaml = o.kind === "ephemeral" ? o.yaml : `credential: work\n${o.yaml}`;
  await configs.create({ id, ref }, { "agent.yaml": yaml, "persona.md": "# Persona\n" });
  return { id, ref };
}

describe("createSecretsFetch", () => {
  test("returns the agent's own and its kits' granted secrets", async () => {
    await writeKit("one", "secrets:\n  NPM_TOKEN: npm\n");
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nkits: [one]\nsecrets:\n  GH_TOKEN: gh\n",
    });
    const got = await fetchSecrets(a.id);
    expect(got.ok).toBe(true);
    expect(got.ok && [...got.secrets].sort((x, y) => x.env.localeCompare(y.env))).toEqual([
      { env: "GH_TOKEN", value: GH },
      { env: "NPM_TOKEN", value: NPM },
    ]);
  });

  test("a spawned agent gets its own kits' and copied profile's secrets, never its spawner's", async () => {
    await writeKit("design", "secrets:\n  FIGMA_TOKEN: figma\n");
    const lead = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n",
    });
    const child = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nkits: [design]\nsecrets:\n  NPM_TOKEN: npm\n",
      kind: "ephemeral",
      reportsTo: lead.id,
    });
    const got = await fetchSecrets(child.id);
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.secrets.map((s) => s.env).sort()).toEqual(["FIGMA_TOKEN", "NPM_TOKEN"]);
    expect(JSON.stringify(got)).not.toContain(GH);
  });

  test("a grant removed from agent.yaml after start is not returned", async () => {
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n  NPM_TOKEN: npm\n",
    });
    const before = await fetchSecrets(a.id);
    expect(before.ok && before.secrets.map((s) => s.env)).toEqual(["GH_TOKEN", "NPM_TOKEN"]);
    await lock.run(a.ref, async () => {
      const current = await configs.read(a.ref);
      await configs.write(a.ref, {
        "agent.yaml": {
          content:
            "credential: work\nharness: claude\nrunner: this-machine-host\nsecrets:\n  NPM_TOKEN: npm\n",
          baseHash: current["agent.yaml"].hash,
        },
      });
    });
    const after = await fetchSecrets(a.id);
    expect(after).toEqual({ ok: true, secrets: [{ env: "NPM_TOKEN", value: NPM }] });
  });

  test("an archived, terminated or missing agent is refused", async () => {
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n",
    });
    await t.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, a.id));
    expect(await fetchSecrets(a.id)).toEqual({ ok: false, message: SECRETS_UNAUTHORIZED });
    const lead = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\n" });
    const child = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n",
      kind: "ephemeral",
      reportsTo: lead.id,
    });
    await t.db
      .update(schema.agents)
      .set({ terminatedAt: new Date() })
      .where(eq(schema.agents.id, child.id));
    expect(await fetchSecrets(child.id)).toEqual({ ok: false, message: SECRETS_UNAUTHORIZED });
    expect(await fetchSecrets("no-such-agent")).toEqual({
      ok: false,
      message: SECRETS_UNAUTHORIZED,
    });
    expect(JSON.stringify(logged)).not.toContain("synthetic-");
  });

  test("a spawned agent whose spawner is no longer active is refused, with no value", async () => {
    const lead = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\n" });
    const child = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n",
      kind: "ephemeral",
      reportsTo: lead.id,
    });
    await t.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, lead.id));
    const got = await fetchSecrets(child.id);
    expect(got.ok).toBe(false);
    expect(JSON.stringify(got)).not.toContain("synthetic-");
  });

  test("a missing secret is refused with the start sentence, and nothing is returned partially", async () => {
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  NPM_TOKEN: npm\n  GH_TOKEN: nope\n",
    });
    const got = await fetchSecrets(a.id);
    expect(got).toEqual({ ok: false, message: secretStartError("missing", "GH_TOKEN").message });
    expect(logged).toEqual([
      {
        obj: { agent: a.ref, names: ["GH_TOKEN", "NPM_TOKEN"], outcome: "refused" },
        msg: "secrets fetched",
      },
    ]);
  });

  test('logs one "secrets fetched" line with agent ref and env names, never a value', async () => {
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh\n",
    });
    const got = await fetchSecrets(a.id);
    expect(got).toEqual({ ok: true, secrets: [{ env: "GH_TOKEN", value: GH }] });
    expect(logged).toEqual([
      { obj: { agent: a.ref, names: ["GH_TOKEN"], outcome: "ok" }, msg: "secrets fetched" },
    ]);
    expect(JSON.stringify(logged)).not.toContain("synthetic-");
  });
});
