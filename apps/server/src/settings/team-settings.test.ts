import { schema } from "@brownie/db";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { createTestDb, makeTestApp, signUp } from "../test/helpers.ts";
import { testPng } from "../test/png.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { sid6, TeamSettings } from "./team-settings.ts";

/** S10 §8.1, §8.2: the single settings row, loaded at boot and swapped on update. */
let db: Awaited<ReturnType<typeof createTestDb>>;
let userId: string;
beforeEach(async () => {
  db = await createTestDb();
  userId = (await seedTestUser(db.db, "or")).id;
});
afterEach(() => db.close());

const BASE = {
  name: "",
  warmWindowMinutes: 70,
  loopGuardMessages: 10,
  loopGuardWindowMinutes: 10,
};

test("load reads the seeded row", async () => {
  const s = await TeamSettings.load(db.db);
  expect(s.get()).toEqual({ ...BASE, updatedAt: null, updatedBy: null, iconHash: null });
  expect(s.warmWindowMinutes()).toBe(70);
  expect(s.loopGuardMessages()).toBe(10);
  expect(s.loopGuardWindowMs()).toBe(600_000);
});

test("update persists, swaps the copy and tells the listeners", async () => {
  const s = await TeamSettings.load(db.db);
  const seen: unknown[] = [];
  s.onChange((prev, next) => seen.push({ prev, next }));
  await s.update({ warmWindowMinutes: 90 }, userId, A_HUMAN);
  expect(s.warmWindowMinutes()).toBe(90);
  expect(s.get()).toMatchObject({ updatedBy: userId });
  expect(s.get().updatedAt).toBeInstanceOf(Date);
  expect(seen).toEqual([{ prev: BASE, next: { ...BASE, warmWindowMinutes: 90 } }]);
  const reloaded = await TeamSettings.load(db.db);
  expect(reloaded.get()).toMatchObject({ warmWindowMinutes: 90, updatedBy: userId });
});

test("a listener that throws is logged; the update still completes and later listeners still run", async () => {
  const errors: unknown[] = [];
  const s = await TeamSettings.load(db.db, { error: (obj) => errors.push(obj) });
  const boom = new Error("boom");
  const seen: number[] = [];
  s.onChange(() => {
    throw boom;
  });
  s.onChange((_prev, next) => seen.push(next.warmWindowMinutes));
  await s.update({ warmWindowMinutes: 3 }, userId, A_HUMAN);
  expect(s.warmWindowMinutes()).toBe(3);
  expect(seen).toEqual([3]);
  expect(errors).toEqual([{ err: boom }]);
});

test("update returns the keys whose value changed, with the values before and after", async () => {
  const s = await TeamSettings.load(db.db);
  expect(await s.update({ warmWindowMinutes: 70, loopGuardMessages: 4 }, userId, A_HUMAN)).toEqual({
    changed: ["loopGuardMessages"],
    before: BASE,
    after: { ...BASE, loopGuardMessages: 4 },
  });
});

test("setIcon stores the bytes and the hash; the copy and every load carry only the hash", async () => {
  const s = await TeamSettings.load(db.db);
  const seen: unknown[] = [];
  s.onChange((prev, next) => seen.push({ prev, next }));
  const icon = testPng(256, 256);
  const maskable = testPng(512, 512);
  const hash = await s.setIcon(icon, maskable, userId, A_HUMAN);
  expect(hash).toMatch(/^[0-9a-f]{16}$/);
  expect(s.get()).toMatchObject({ iconHash: hash, updatedBy: userId });
  expect(s.get()).not.toHaveProperty("iconPng");
  expect(seen).toEqual([{ prev: BASE, next: BASE }]);
  const reloaded = await TeamSettings.load(db.db);
  expect(reloaded.get()).toEqual({
    ...BASE,
    iconHash: hash,
    updatedAt: expect.any(Date),
    updatedBy: userId,
  });
  const [row] = await db.db
    .select({ icon: schema.teamSettings.iconPng, maskable: schema.teamSettings.maskablePng })
    .from(schema.teamSettings);
  expect(row?.icon?.equals(icon)).toBe(true);
  expect(row?.maskable?.equals(maskable)).toBe(true);
  await s.clearIcon(userId, A_HUMAN);
  expect(s.get().iconHash).toBeNull();
  const [cleared] = await db.db
    .select({ icon: schema.teamSettings.iconPng, maskable: schema.teamSettings.maskablePng })
    .from(schema.teamSettings);
  expect(cleared).toEqual({ icon: null, maskable: null });
  expect((await TeamSettings.load(db.db)).get().iconHash).toBeNull();
});

test("the server id is stable across reads and a settings PATCH can't change it", async () => {
  const h = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  try {
    const or = await signUp(h.app, { handle: "or" });
    const a = await h.app.teamSettings.serverId();
    const b = await h.app.teamSettings.serverId();
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    const r = await h.app.inject({
      method: "PATCH",
      url: "/api/settings/team",
      headers: { cookie: or.cookie },
      payload: { serverId: "00000000-0000-4000-8000-000000000000" },
    });
    expect(r.statusCode).toBe(400);
    expect(await h.app.teamSettings.serverId()).toBe(a);
    expect(sid6(a)).toBe(a.replaceAll("-", "").slice(0, 6));
  } finally {
    await h.close();
  }
});
