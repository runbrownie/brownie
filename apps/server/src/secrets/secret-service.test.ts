import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { seedConfigAgent } from "../agents/testing/config-agents.ts";
import { Vault } from "../crypto/vault.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { makeProfileHarness } from "../profiles/testing/profile-harness.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { SecretService, secretValue } from "./secret-service.ts";

let h: Awaited<ReturnType<typeof makeProfileHarness>>;
let t: { db: typeof h.db };
let home: string;
let readModel: ConfigReadModel;
let svc: SecretService;
let profiles: typeof h.idx;
let kits: typeof h.kits;
const vault = new Vault("t".repeat(40));
const restarts: string[] = [];
const VALUE = "ghp_SUPER-SECRET-VALUE-123";

beforeAll(async () => {
  h = await makeProfileHarness();
  t = h;
  profiles = h.idx;
  await seedTestUser(t.db, "or");
  home = h.home;
  readModel = new ConfigReadModel({ db: t.db, configs: h.configs });
  const runtimes = { requestRestart: async (id: string) => void restarts.push(id) };
  kits = h.kits;
  svc = new SecretService({
    db: t.db,
    vault,
    readModel,
    profiles,
    kits,
    runtimes: runtimes as never,
  });
});
afterAll(() => h.close());
afterEach(async () => {
  await t.db.delete(schema.secrets);
  await t.db.delete(schema.kits);
});

const agent = (
  handle: string,
  o: {
    secrets?: Record<string, string>;
    kits?: string[];
    archived?: boolean;
    reportsTo?: string;
  } = {},
) =>
  seedConfigAgent(t.db, home, {
    handle,
    yaml: `harness: claude\nrunner: this-machine-host\nsecrets: {${Object.entries(o.secrets ?? {})
      .map(([e, k]) => `${e}: ${k}`)
      .join(", ")}}\nkits: [${(o.kits ?? []).join(", ")}]\n`,
    ...(o.archived ? { archived: true } : {}),
    ...(o.reportsTo ? { reportsTo: o.reportsTo } : {}),
  });

const profile = (
  name: string,
  secrets: Record<string, string>,
  valid = true,
  kitNames: string[] = [],
) =>
  t.db.insert(schema.profiles).values({
    name,
    config: { secrets, kits: kitNames, bundledSkills: [] } as never,
    valid,
    updatedAt: new Date(),
  });

/** An indexed kit row (the table is what the used-by read sees), valid unless said. */
const kit = (name: string, secrets: Record<string, string>, valid = true) =>
  t.db.insert(schema.kits).values({
    name,
    config: { secrets } as never,
    valid,
    updatedAt: new Date(),
  });

async function rowOf(key: string) {
  const [row] = await t.db.select().from(schema.secrets).where(eq(schema.secrets.key, key));
  if (!row) throw new Error(`no secret ${key}`);
  return row;
}

test("create seals the value, lists by display name then key; a taken key is a field error", async () => {
  const s = await svc.create({ key: "gh", displayName: "GitHub", value: VALUE }, SYSTEM);
  expect(s).toMatchObject({
    key: "gh",
    displayName: "GitHub",
    usedBy: { kits: [], profiles: [], agents: [] },
  });
  const r = await rowOf("gh");
  expect(r.valueEnc.includes(Buffer.from(VALUE))).toBe(false);
  expect(vault.open(r.valueEnc, `secrets:${r.id}`)).toBe(VALUE);
  await svc.create({ key: "aa", displayName: "GitHub", value: "x" }, SYSTEM);
  await svc.create({ key: "zz", displayName: "Aardvark", value: "x" }, SYSTEM);
  expect((await svc.list(SYSTEM)).map((x) => x.key)).toEqual(["zz", "aa", "gh"]);
  expect(JSON.stringify(await svc.list(SYSTEM))).not.toContain(VALUE);
  await expect(
    svc.create({ key: "gh", displayName: "Again", value: "y" }, SYSTEM),
  ).rejects.toMatchObject({
    status: 400,
    message: "Key already in use.",
    extra: { fields: { key: "Key already in use." } },
  });
  expect(vault.open((await rowOf("gh")).valueEnc, `secrets:${r.id}`)).toBe(VALUE);
});

test("Chief of Staff spec §9.8: a secret a form provided lists who provided it and when; others list no provider", async () => {
  await svc.create({ key: "plain", displayName: "Plain", value: "x" }, SYSTEM);
  await t.db.transaction((tx) =>
    svc.createProvided(tx, { key: "gh", displayName: "GitHub", value: VALUE, providedBy: "u-or" }),
  );
  const listed = await svc.list(SYSTEM);
  const gh = listed.find((s) => s.key === "gh");
  expect(gh?.provided).toEqual({ by: "Or", at: (await rowOf("gh")).providedAt?.toISOString() });
  expect(listed.find((s) => s.key === "plain")).not.toHaveProperty("provided");
  // The rename's response carries it too.
  expect((await svc.setDisplayName("gh", "GH", SYSTEM, A_HUMAN)).provided?.by).toBe("Or");
  expect(JSON.stringify(listed)).not.toContain(VALUE);
});

test("replacing a form-provided secret's value by hand clears who provided it", async () => {
  await t.db.transaction((tx) =>
    svc.createProvided(tx, { key: "gh", displayName: "GitHub", value: VALUE, providedBy: "u-or" }),
  );
  const replaced = await svc.replaceValue("gh", "new-value", SYSTEM);
  expect(replaced).not.toHaveProperty("provided");
  expect((await svc.list(SYSTEM)).find((s) => s.key === "gh")).not.toHaveProperty("provided");
  const r = await rowOf("gh");
  expect({ by: r.providedBy, at: r.providedAt }).toEqual({ by: null, at: null });
});

test("concurrent creates of one key: one wins, the other gets the field error", async () => {
  const res = await Promise.allSettled([
    svc.create({ key: "race", displayName: "A", value: "1" }, SYSTEM),
    svc.create({ key: "race", displayName: "B", value: "2" }, SYSTEM),
  ]);
  expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const bad = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(bad.reason).toMatchObject({ message: "Key already in use." });
});

test("Review Focus 3: remove restarts only live users; usedBy shows the archived agent and the profile first", async () => {
  await svc.create({ key: "kk", displayName: "K", value: "v" }, SYSTEM);
  const a = await agent("alpha", { secrets: { TOKEN: "kk" } });
  await agent("old", { secrets: { TOKEN: "kk" }, archived: true });
  await agent("none", { secrets: { TOKEN: "other" } });
  await profile("designer", { GH: "kk" });
  await profile("broken", { GH: "kk" }, false);
  await profile("elsewhere", { GH: "other" });
  expect((await svc.list(SYSTEM)).find((s) => s.key === "kk")?.usedBy).toEqual({
    kits: [],
    profiles: ["broken", "designer"],
    agents: [
      { handle: "alpha", archived: false },
      { handle: "old", archived: true },
    ],
  });
  restarts.length = 0;
  await svc.remove("kk", A_HUMAN);
  expect(restarts).toEqual([a.id]);
});

test("Review Focus 4: creating a key an agent's yaml already references restarts it", async () => {
  const a = await agent("waiting", { secrets: { TOKEN: "late" } });
  restarts.length = 0;
  const s = await svc.create({ key: "late", displayName: "Late", value: "v" }, SYSTEM);
  expect(restarts).toEqual([a.id]);
  expect(s.usedBy.agents).toEqual([{ handle: "waiting", archived: false }]);
});

test("Review Focus 5: two env names on one key list the agent once", async () => {
  await svc.create({ key: "two", displayName: "Two", value: "v" }, SYSTEM);
  const a = await agent("twice", { secrets: { A_TOKEN: "two", B_TOKEN: "two" } });
  const s = (await svc.list(SYSTEM)).find((x) => x.key === "two");
  expect(s?.usedBy.agents).toEqual([{ handle: "twice", archived: false }]);
  restarts.length = 0;
  await svc.replaceValue("two", "v2", SYSTEM);
  expect(restarts).toEqual([a.id]);
  const r = await rowOf("two");
  expect(vault.open(r.valueEnc, `secrets:${r.id}`)).toBe("v2");
});

test("setDisplayName restarts nobody and leaves updatedAt alone", async () => {
  await svc.create({ key: "dn", displayName: "Old", value: "v" }, SYSTEM);
  await agent("dn-user", { secrets: { T: "dn" } });
  const before = await rowOf("dn");
  await new Promise((r) => setTimeout(r, 15));
  restarts.length = 0;
  const out = await svc.setDisplayName("dn", "New", SYSTEM, A_HUMAN);
  expect(out.displayName).toBe("New");
  expect(restarts).toEqual([]);
  const after = await rowOf("dn");
  expect(after.displayName).toBe("New");
  expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  expect(out.updatedAt).toBe(before.updatedAt.toISOString());
  await expect(svc.setDisplayName("nope", "X", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    code: "secret_not_found",
  });
});

test("replaceValue bumps updatedAt; a missing key is a 404 for replace and remove, with a constant message", async () => {
  await svc.create({ key: "rv", displayName: "R", value: "v" }, SYSTEM);
  const before = await rowOf("rv");
  await new Promise((r) => setTimeout(r, 15));
  const out = await svc.replaceValue("rv", "v2", SYSTEM);
  expect(out.updatedAt).not.toBe(before.updatedAt.toISOString());
  for (const run of [
    () => svc.remove("NOPE", A_HUMAN),
    () => svc.replaceValue("NOPE", "x", SYSTEM),
  ])
    await expect(run()).rejects.toMatchObject({
      status: 404,
      code: "secret_not_found",
      message: "No such secret.",
    });
});

test("a spawned agent is a user by its own agent.yaml; a terminated one never is", async () => {
  await svc.create({ key: "kid", displayName: "Kid", value: "v" }, SYSTEM);
  const lead = await agent("sp-lead", { secrets: { T: "kid" } });
  const kid = await agent("sp-kid", { secrets: { T: "kid" }, reportsTo: lead.id });
  const dead = await seedConfigAgent(t.db, home, {
    handle: "sp-dead",
    reportsTo: lead.id,
    terminated: true,
    yaml: "harness: claude\nrunner: this-machine-host\nsecrets: {T: kid}\n",
  });
  restarts.length = 0;
  const out = await svc.replaceValue("kid", VALUE, SYSTEM);
  expect(out.usedBy.agents.map((a) => a.handle)).toEqual(["sp-kid", "sp-lead"]);
  expect(restarts.sort()).toEqual([kid.id, lead.id].sort());
  expect(restarts).not.toContain(dead.id);
});

test("one failed restart does not abort the others or the write, and is logged by handle only", async () => {
  await svc.create({ key: "fails", displayName: "F", value: "v" }, SYSTEM);
  const a = await agent("sec-fail-a", { secrets: { T: "fails" } });
  const b = await agent("sec-fail-b", { secrets: { T: "fails" } });
  const seen: string[] = [];
  const warns: { obj: object; msg: string }[] = [];
  const failing = new SecretService({
    db: t.db,
    vault,
    readModel,
    profiles,
    kits,
    log: { warn: (obj, msg) => void warns.push({ obj, msg }) },
    runtimes: {
      requestRestart: async (id: string) => {
        seen.push(id);
        if (id === a.id) throw new Error("boom");
      },
    } as never,
  });
  await failing.replaceValue("fails", VALUE, SYSTEM);
  expect(seen.sort()).toEqual([a.id, b.id].sort());
  const row = await rowOf("fails");
  expect(vault.open(row.valueEnc, `secrets:${row.id}`)).toBe(VALUE);
  expect(warns).toHaveLength(1);
  expect(warns[0]?.obj).toEqual({ handle: "sec-fail-a" });
  expect(JSON.stringify(warns)).not.toContain("boom");
  expect(JSON.stringify(warns)).not.toContain("fails");
});

test("a key mapped only in kit github: the kit, its carriers (once) and carrying profiles use it; remove restarts live carriers only", async () => {
  await svc.create({ key: "ghk", displayName: "GH", value: VALUE }, SYSTEM);
  await kit("github", { GH_TOKEN: "ghk" });
  await kit("unrelated", { X: "nope" });
  // dev reaches the key twice (its own map and the kit): listed and restarted once.
  const dev = await agent("kdev", { kits: ["github"], secrets: { T: "ghk" } });
  await agent("kold", { kits: ["github"], archived: true });
  const kid = await agent("kkid", { kits: ["github"], reportsTo: dev.id });
  await agent("knone", { kits: ["unrelated"] });
  await profile("kreviewer", {}, true, ["github"]);
  await profile("kplain", {}, true, ["unrelated"]);
  const want = {
    kits: ["github"],
    profiles: ["kreviewer"],
    agents: [
      { handle: "kdev", archived: false },
      { handle: "kkid", archived: false },
      { handle: "kold", archived: true },
    ],
  };
  expect(await svc.usedBy("ghk", SYSTEM)).toEqual(want);
  expect((await svc.list(SYSTEM)).find((s) => s.key === "ghk")?.usedBy).toEqual(want);
  restarts.length = 0;
  await svc.replaceValue("ghk", "ghp_REPLACED-VALUE-456", SYSTEM);
  expect(restarts.sort()).toEqual([dev.id, kid.id].sort());
  // What the used-by reads return never carries a value, the first or the replaced one.
  const shown = JSON.stringify([await svc.usedBy("ghk", SYSTEM), await svc.list(SYSTEM)]);
  expect(shown).toContain("ghk");
  expect(shown).not.toContain(VALUE);
  expect(shown).not.toContain("ghp_REPLACED-VALUE-456");
  restarts.length = 0;
  await svc.remove("ghk", A_HUMAN);
  expect(restarts.sort()).toEqual([dev.id, kid.id].sort());
});

test("a key the default kit maps is used by every agent and profile; an invalid-but-parsed kit still counts", async () => {
  await svc.create({ key: "dk", displayName: "D", value: "v" }, SYSTEM);
  await kit("default", { T: "dk" }, false);
  const a = await agent("dflt-a");
  await profile("dflt-p", {});
  const u = await svc.usedBy("dk", SYSTEM);
  expect(u.kits).toEqual(["default"]);
  expect(u.profiles).toContain("dflt-p");
  expect(u.agents).toContainEqual({ handle: "dflt-a", archived: false });
  restarts.length = 0;
  await svc.replaceValue("dk", "v2", SYSTEM);
  expect(restarts).toContain(a.id);
  await t.db.delete(schema.profiles);
});

test("usedBy and profiles.usingSecret list an agent and a profile whose browser.proxy.password names the secret; deleting it warns as for other uses (proxy review B4)", async () => {
  await svc.create({ key: "proxy-pw", displayName: "Proxy", value: "pw" }, SYSTEM);
  const a = await seedConfigAgent(t.db, home, {
    handle: "surfer",
    yaml: "harness: claude\nrunner: this-machine-host\nbrowser:\n  enabled: true\n  proxy:\n    server: socks5://p.example.com:1080\n    username: u\n    password: proxy-pw\n",
  });
  await seedConfigAgent(t.db, home, {
    handle: "other-proxy",
    yaml: "harness: claude\nrunner: this-machine-host\nbrowser:\n  proxy:\n    server: socks5://p.example.com:1080\n    password: elsewhere\n",
  });
  await t.db.insert(schema.profiles).values({
    name: "browsing",
    config: {
      secrets: {},
      kits: [],
      bundledSkills: [],
      browser: {
        enabled: true,
        proxy: { scheme: "socks5", host: "p.example.com", port: 1080, password: "proxy-pw" },
      },
    } as never,
    valid: true,
    updatedAt: new Date(),
  });
  const want = {
    kits: [],
    profiles: ["browsing"],
    agents: [{ handle: "surfer", archived: false }],
  };
  expect(await profiles.usingSecret("proxy-pw")).toEqual(["browsing"]);
  expect(await svc.usedBy("proxy-pw", SYSTEM)).toEqual(want);
  expect((await svc.list(SYSTEM)).find((s) => s.key === "proxy-pw")?.usedBy).toEqual(want);
  restarts.length = 0;
  await svc.remove("proxy-pw", A_HUMAN);
  expect(restarts).toEqual([a.id]);
});

test("secretValue opens a secret by key for the browser's proxy; a missing key is undefined", async () => {
  await svc.create({ key: "pv", displayName: "P", value: VALUE }, SYSTEM);
  expect(await secretValue(t.db, vault, "pv")).toBe(VALUE);
  expect(await secretValue(t.db, vault, "nope")).toBeUndefined();
});

describe("vis rows 17 and 25: a Chief of Staff in a secret's used-by", () => {
  // Last in the file: its agents stay, and the default-kit test above lists every agent.
  let chief: { id: string };
  let plain: { id: string };
  const viewers = [
    ["owner", { kind: "human", userId: "u-or" }, true],
    ["other human", { kind: "human", userId: "u-bea" }, false],
  ] as const;
  beforeAll(async () => {
    await seedTestUser(t.db, "bea");
    chief = await agent("or-chief-of-staff", { secrets: { TOKEN: "cos-key" }, reportsTo: "u-or" });
    await t.db
      .update(schema.agents)
      .set({ kind: "persistent", chiefOfStaff: true })
      .where(eq(schema.agents.id, chief.id));
    plain = await agent("plain-user", { secrets: { TOKEN: "cos-key" } });
  });

  test.each(viewers)(
    "%s: the used-by lists the Chief of Staff: %s; a new value restarts it either way",
    async (_who, viewer, sees) => {
      const created = await svc.create({ key: "cos-key", displayName: "C", value: "v" }, viewer);
      const handles = sees ? ["or-chief-of-staff", "plain-user"] : ["plain-user"];
      expect(created.usedBy.agents.map((a) => a.handle)).toEqual(handles);
      expect((await svc.usedBy("cos-key", viewer)).agents.map((a) => a.handle)).toEqual(handles);
      const listed = (await svc.list(viewer)).find((s) => s.key === "cos-key");
      expect(listed?.usedBy.agents.map((a) => a.handle)).toEqual(handles);
      // The restart reads every agent: hiding C from the display never leaves it on the old value.
      restarts.length = 0;
      await svc.replaceValue("cos-key", "v2", viewer);
      expect(restarts.sort()).toEqual([chief.id, plain.id].sort());
    },
  );

  test("creating and removing a key the hidden Chief of Staff uses restarts it, whoever acts", async () => {
    const other = viewers[1][1];
    restarts.length = 0;
    await svc.create({ key: "cos-key", displayName: "C", value: "v" }, other);
    expect(restarts.sort()).toEqual([chief.id, plain.id].sort());
    restarts.length = 0;
    await svc.remove("cos-key", A_HUMAN);
    expect(restarts.sort()).toEqual([chief.id, plain.id].sort());
  });

  test("the other human's used-by count is one less than the owner's", async () => {
    await svc.create({ key: "cos-key", displayName: "C", value: "v" }, SYSTEM);
    const count = async (v: (typeof viewers)[number][1]) =>
      (await svc.usedBy("cos-key", v)).agents.length;
    expect(await count(viewers[1][1])).toBe((await count(viewers[0][1])) - 1);
  });
});
