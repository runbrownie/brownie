import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { docAt, seedConfigAgent, setAgentDoc } from "../agents/testing/config-agents.ts";
import { ApiError } from "../errors.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { seedTestUser } from "../test/principals.ts";
import { profileDoc } from "./testing/profile-files.ts";
import { human, makeProfileHarness, type ProfileHarness } from "./testing/profile-harness.ts";

let h: ProfileHarness;

beforeAll(async () => {
  h = await makeProfileHarness();
  await seedTestUser(h.db, "or");
});
afterAll(() => h.close());

const rowOf = async (name: string) =>
  (await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, name)))[0];

test("Review Focus 2: a profile named only in an archived agent's may_spawn can't be deleted", async () => {
  await h.write("designer");
  await h.idx.scan();
  const lead = await seedConfigAgent(h.db, h.home, {
    handle: "lead",
    yaml: "harness: claude\nrunner: this-machine-docker\nmay_spawn: [designer]\n",
    archived: true,
  });
  const err = await h.idx.remove("designer", human).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  const e = err as ApiError;
  expect(e.status).toBe(409);
  expect(e.code).toBe("profile_in_use");
  expect(e.message).toBe(
    `Can't delete designer: <@${lead.ref}|lead> may spawn it. Remove it from their Spawning first.`,
  );
  expect(e.extra).toEqual({ agents: [{ ref: lead.ref, handle: "lead", archived: true }] });
  expect(await profileDoc(h.db, "designer", "profile.yaml")).not.toBeNull();
  expect(await rowOf("designer")).toBeDefined();
});

test("every non-terminated spawner is listed, sorted by handle; a terminated one doesn't count", async () => {
  await h.write("writer");
  await h.idx.scan();
  const b = await seedConfigAgent(h.db, h.home, {
    handle: "bea",
    yaml: "harness: claude\nrunner: this-machine-docker\nmay_spawn: [writer, designer]\n",
  });
  const a = await seedConfigAgent(h.db, h.home, {
    handle: "abe",
    yaml: "harness: claude\nrunner: this-machine-docker\nmay_spawn: [writer]\n",
  });
  await seedConfigAgent(h.db, h.home, {
    handle: "gone",
    yaml: "harness: claude\nrunner: this-machine-docker\nmay_spawn: [writer]\n",
    terminated: true,
  });
  const e = (await h.idx.remove("writer", human).catch((x: unknown) => x)) as ApiError;
  expect(e.message).toBe(
    `Can't delete writer: <@${a.ref}|abe>, <@${b.ref}|bea> may spawn it. Remove it from their Spawning first.`,
  );
  expect((await h.idx.detail("writer", SYSTEM)).spawnableBy).toEqual([
    { ref: a.ref, handle: "abe", archived: false },
    { ref: b.ref, handle: "bea", archived: false },
  ]);
  const counts = await h.idx.spawnableByCounts(SYSTEM);
  expect(counts.get("writer")).toBe(2);
  expect(counts.get("designer")).toBe(2);
});

test("with no references, remove deletes the folder and the row", async () => {
  await h.write("lonely");
  await h.idx.scan();
  expect(await rowOf("lonely")).toBeDefined();
  await h.idx.remove("lonely", human);
  expect(await profileDoc(h.db, "lonely", "profile.yaml")).toBeNull();
  expect(await rowOf("lonely")).toBeUndefined();
  expect((await h.idx.spawnableByCounts(SYSTEM)).get("lonely")).toBeUndefined();
});

test("an agent whose settings.json is broken still blocks the delete through its agent.yaml's may_spawn", async () => {
  await h.write("broken-settings-target");
  await h.idx.scan();
  const a = await seedConfigAgent(h.db, h.home, {
    handle: "brokenset",
    yaml: "harness: claude\nrunner: this-machine-docker\nmay_spawn: [broken-settings-target]\n",
  });
  await setAgentDoc(docAt(h.db, a.ref, "settings.json"), "{ not json");
  const e = (await h.idx
    .remove("broken-settings-target", human)
    .catch((x: unknown) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  expect(e.status).toBe(409);
  expect(e.code).toBe("profile_in_use");
  expect(e.extra).toEqual({ agents: [{ ref: a.ref, handle: "brokenset", archived: false }] });
  expect(await profileDoc(h.db, "broken-settings-target", "profile.yaml")).not.toBeNull();
});

test("an agent.yaml with an invalid unrelated key still blocks the delete through its may_spawn", async () => {
  await h.write("badkey-target");
  await h.idx.scan();
  const a = await seedConfigAgent(h.db, h.home, {
    handle: "badkey",
    yaml: "harness: claude\nrunner: this-machine-docker\nbogus_key: 1\nmay_spawn: [badkey-target]\n",
  });
  const e = (await h.idx.remove("badkey-target", human).catch((x: unknown) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  expect(e.status).toBe(409);
  expect(e.code).toBe("profile_in_use");
  expect(e.extra).toEqual({ agents: [{ ref: a.ref, handle: "badkey", archived: false }] });
  expect(await profileDoc(h.db, "badkey-target", "profile.yaml")).not.toBeNull();
});

test("an agent.yaml that isn't YAML names no profile", async () => {
  await h.write("unparsed-target");
  await h.idx.scan();
  await seedConfigAgent(h.db, h.home, {
    handle: "unparsed",
    yaml: "may_spawn: [unparsed-target\n",
  });
  await h.idx.remove("unparsed-target", human);
  expect(await profileDoc(h.db, "unparsed-target", "profile.yaml")).toBeNull();
});
