import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync } from "./acl-sync.ts";
import type { AclEntry } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  agentFolder,
  claudeConfigFolder,
  codexHomeFolder,
  TEAM,
} from "./layout.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { subjectOf } from "./tokens.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

type Agent = { id: string; ref: string };

/** An agent row under `reportsTo` (the test's human when omitted); a unique handle, so tests never collide. */
async function agent(
  name: string,
  o: {
    reportsTo?: string;
    kind?: "persistent" | "ephemeral" | "session";
    terminated?: boolean;
    archived?: boolean;
  } = {},
): Promise<Agent> {
  const id = randomUUID();
  await insertAgent(t.sql, {
    id,
    handle: `${name}-${id.slice(0, 8)}`,
    ...(o.reportsTo ? { reportsTo: o.reportsTo } : {}),
    ...(o.kind ? { kind: o.kind } : {}),
    ...(o.terminated ? { terminatedAt: new Date() } : {}),
    ...(o.archived ? { archived: true } : {}),
  });
  return { id, ref: testRef(id) };
}

const rw = (a: Agent, generation = 0): AclEntry => ({
  principal: `user:${subjectOf(a.id, generation)}`,
  write: true,
});
const r = (a: Agent, generation = 0): AclEntry => ({
  principal: `user:${subjectOf(a.id, generation)}`,
  write: false,
});
const names = (entries: AclEntry[] | undefined, a: Agent) =>
  (entries ?? []).some((e) => e.principal.startsWith(`user:${a.id}.`));

function setup() {
  const drive = createFakeDrive();
  return { drive, acl: new AclSync({ db: t.db, drive }) };
}

test("an agent's folder is rw for itself and r for every manager up the chain", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const c = await agent("c", { reportsTo: b.id });

  await acl.syncAgent(c.id);

  expect(drive.acl(agentFolder(c.ref))).toEqual([rw(c), r(b), r(a)]);
});

test("re-parenting rewrites the moved subtree", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const c = await agent("c", { reportsTo: b.id });
  const x = await agent("x");
  await acl.syncAll();

  await t.sql`update agents set reports_to = ${x.id} where id = ${b.id}`;
  await acl.syncAgent(b.id);
  await acl.syncReportsOf(b.id);

  expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b), r(x)]);
  expect(drive.acl(agentFolder(c.ref))).toEqual([rw(c), r(b), r(x)]);
});

test("a terminated agent's folder keeps no entry for it", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const e = await agent("e", { reportsTo: a.id, kind: "ephemeral" });
  await acl.syncAll();
  expect(drive.acl(agentFolder(e.ref))).toEqual([rw(e), r(a)]);
  expect(names(drive.acl(TEAM), e)).toBe(true);

  await t.sql`update agents set terminated_at = now() where id = ${e.id}`;
  await acl.syncAgent(e.id);
  await acl.syncTeam();

  // Its manager still reads what it left.
  expect(drive.acl(agentFolder(e.ref))).toEqual([r(a)]);
  expect(names(drive.acl(TEAM), e)).toBe(false);
});

test("a generation bump replaces the subject everywhere it appears", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const c = await agent("c", { reportsTo: b.id });
  await acl.syncAll();

  await t.sql`update agents set drive_generation = 1 where id = ${b.id}`;
  await acl.syncAgent(b.id);
  await acl.syncReportsOf(b.id);
  await acl.syncTeam();

  expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b, 1), r(a)]);
  expect(drive.acl(agentFolder(c.ref))).toEqual([rw(c), r(b, 1), r(a)]);
  expect(drive.acl(TEAM)).toContainEqual(rw(b, 1));
  expect(drive.acl(TEAM)).not.toContainEqual(rw(b, 0));
});

test("/team lists every live agent's current subject with history on; config folders keep no history; the shared roots are admin only", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const session = await agent("s", { reportsTo: a.id, kind: "session" });
  const ended = await agent("t", { reportsTo: a.id, terminated: true });
  const archived = await agent("z", { archived: true });

  await acl.syncAll();

  const team = drive.acl(TEAM) ?? [];
  expect(team).toContainEqual(rw(a));
  for (const gone of [session, ended, archived]) expect(names(team, gone)).toBe(false);
  // Every entry names one subject: nothing tenant-wide that an old-generation token could still match.
  for (const e of team)
    expect(e).toEqual({ principal: expect.stringMatching(/^user:.+\.g\d+$/), write: true });
  expect(drive.anchor(TEAM)).toBe("on");
  for (const folder of [
    claudeConfigFolder(a.ref),
    codexHomeFolder(a.ref),
    claudeConfigFolder(a.ref, session.ref),
    codexHomeFolder(a.ref, session.ref),
  ])
    expect(drive.anchor(folder)).toBe("off");
  // A session works in its owner's folder: it has none of its own.
  expect(drive.acl(agentFolder(session.ref))).toBeUndefined();
  for (const root of ADMIN_ONLY_ROOTS) expect(drive.acl(root)).toEqual([]);
});

test("syncAll is idempotent", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const s = await agent("s", { reportsTo: b.id, kind: "session" });
  const paths = [
    agentFolder(a.ref),
    agentFolder(b.ref),
    claudeConfigFolder(b.ref),
    codexHomeFolder(b.ref),
    claudeConfigFolder(b.ref, s.ref),
    TEAM,
    ...ADMIN_ONLY_ROOTS,
  ];
  const snapshot = () => paths.map((p) => ({ p, acl: drive.acl(p), anchor: drive.anchor(p) }));

  await acl.syncAll();
  const first = snapshot();
  await acl.syncAll();

  expect(snapshot()).toEqual(first);
  expect(first.find((x) => x.p === agentFolder(b.ref))?.acl).toEqual([rw(b), r(a)]);
});
