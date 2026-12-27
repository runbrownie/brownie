import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { setAgentDocs, testConfigStore } from "../agents/testing/config-agents.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { testKitIndex } from "../kits/testing/fake-kits.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { createTestDb } from "../test/helpers.ts";
import { hostOnlyLibrary, writeHostSkill } from "../test/library.ts";
import { testRef } from "../test/principals.ts";
import { accountCarriers } from "./account-carriers.ts";
import { AclSync } from "./acl-sync.ts";
import type { AclEntry } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  accountFile,
  accountFolder,
  agentFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
} from "./layout.ts";
import { skillCarriers } from "./skill-carriers.ts";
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

test("re-parenting rewrites the generated files' lists in every config folder, read-only, and nothing else's", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const s = await agent("s", { reportsTo: b.id, kind: "session" });
  const x = await agent("x");
  const generated = [
    `${claudeConfigFolder(b.ref)}/CLAUDE.md`,
    `${claudeConfigFolder(b.ref, s.ref)}/settings.json`,
    `${codexHomeFolder(b.ref)}/config.toml`,
    `${codexHomeFolder(b.ref)}/rules/default.rules`,
  ];
  const own = [
    `${claudeConfigFolder(b.ref)}/projects/p/session.jsonl`,
    `${codexHomeFolder(b.ref)}/notes.md`,
  ];
  for (const f of [...generated, ...own]) await drive.write(f, Buffer.from("x"));
  await drive.write(accountFile("acct"), Buffer.from("{}"));
  await drive.link(`${codexHomeFolder(b.ref)}/auth.json`, accountFile("acct"));
  await acl.syncAll();
  for (const f of generated) expect(drive.acl(f), f).toEqual([r(b), r(a)]);

  await t.sql`update agents set reports_to = ${x.id} where id = ${b.id}`;
  await acl.syncAgent(b.id);

  for (const f of generated) expect(drive.acl(f), f).toEqual([r(b), r(x)]);
  for (const f of own) expect(drive.acl(f), f).toBeUndefined();
  expect(drive.acl(`${codexHomeFolder(b.ref)}/auth.json`)).toBeUndefined();
  expect((await drive.read(accountFile("acct")))?.body.toString()).toBe("{}");
});

test("a terminated agent's folder keeps no entry for it", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const e = await agent("e", { reportsTo: a.id, kind: "ephemeral" });
  await acl.syncAll();
  expect(drive.acl(agentFolder(e.ref))).toEqual([rw(e), r(a)]);
  expect(names(drive.acl(EVERYONE), e)).toBe(true);

  await t.sql`update agents set terminated_at = now() where id = ${e.id}`;
  await acl.syncAgent(e.id);
  await acl.attempt([{ kind: "shared" }]);

  // Its manager still reads what it left.
  expect(drive.acl(agentFolder(e.ref))).toEqual([r(a)]);
  expect(names(drive.acl(EVERYONE), e)).toBe(false);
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
  await acl.attempt([{ kind: "shared" }]);

  expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b, 1), r(a)]);
  expect(drive.acl(agentFolder(c.ref))).toEqual([rw(c), r(b, 1), r(a)]);
  expect(drive.acl(EVERYONE)).toContainEqual(rw(b, 1));
  expect(drive.acl(EVERYONE)).not.toContainEqual(rw(b, 0));
});

test("Everyone lists every live agent's current subject with history on; config folders keep no history; the shared roots are admin only", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const session = await agent("s", { reportsTo: a.id, kind: "session" });
  const ended = await agent("t", { reportsTo: a.id, terminated: true });
  const archived = await agent("z", { archived: true });

  // A start made the Claude folders (the owner's and the session's); no Codex folder exists.
  await drive.write(`${claudeConfigFolder(a.ref)}/settings.json`, Buffer.from("{}"));
  await drive.write(`${claudeConfigFolder(a.ref, session.ref)}/settings.json`, Buffer.from("{}"));
  await acl.syncAll();

  const team = drive.acl(EVERYONE) ?? [];
  expect(team).toContainEqual(rw(a));
  for (const gone of [session, ended, archived]) expect(names(team, gone)).toBe(false);
  // Every entry names one subject: nothing tenant-wide that an old-generation token could still match.
  for (const e of team)
    expect(e).toEqual({ principal: expect.stringMatching(/^user:.+\.g\d+$/), write: true });
  expect(drive.anchor(EVERYONE)).toBe("on");
  for (const folder of [claudeConfigFolder(a.ref), claudeConfigFolder(a.ref, session.ref)])
    expect(drive.anchor(folder)).toBe("off");
  // The other harness's folder is not made empty for an agent that never uses it.
  for (const folder of [codexHomeFolder(a.ref), codexHomeFolder(a.ref, session.ref)])
    expect(await drive.stat(folder)).toBeUndefined();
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
    EVERYONE,
    ...ADMIN_ONLY_ROOTS,
  ];
  const snapshot = () => paths.map((p) => ({ p, acl: drive.acl(p), anchor: drive.anchor(p) }));

  await acl.syncAll();
  const first = snapshot();
  await acl.syncAll();

  expect(snapshot()).toEqual(first);
  expect(first.find((x) => x.p === agentFolder(b.ref))?.acl).toEqual([rw(b), r(a)]);
});

test("a Library skill is readable only by the agents that have it", async () => {
  const drive = createFakeDrive();
  const home = mkdtempSync(path.join(tmpdir(), "acl-skills-"));
  const hostClaude = mkdtempSync(path.join(tmpdir(), "acl-host-"));
  writeHostSkill(hostClaude, "tdd");
  writeHostSkill(hostClaude, "release");
  const library = hostOnlyLibrary(hostClaude, [], drive);
  const configs = testConfigStore(t.db, home, undefined, drive);
  const kits = testKitIndex({ db: t.db, drive, library, configs });
  await kits.ensureDefault();
  const a = await agent("skilled");
  const b = await agent("plain");
  const ended = await agent("gone", { terminated: true, reportsTo: a.id });
  // `a` gets tdd through its kit; `b` has nothing; an ended agent that lists it is no reader.
  await writeKitFiles(t.db, home, "research", { "kit.yaml": "description: R.\nskills: [tdd]\n" });
  await setAgentDocs(t.db, a.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nkits: [research]\n",
  });
  await setAgentDocs(t.db, b.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
  });
  await setAgentDocs(t.db, ended.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nskills: [tdd]\n",
  });
  const tdd = await library.resolveSkill("tdd");
  const release = await library.resolveSkill("release");
  if (!tdd.ok || !release.ok) throw new Error("the host skills should resolve");

  const sync = new AclSync({
    db: t.db,
    drive,
    skillCarriers: skillCarriers({ configs, kits, library }),
  });
  await sync.syncSkills();
  expect(drive.acl(tdd.dir)).toEqual([r(a)]);
  expect(drive.acl(release.dir)).toEqual([]);

  // `b` adds the skill to its own list: the next sync names both, in a fixed order.
  await setAgentDocs(t.db, b.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nskills: [tdd]\n",
  });
  await sync.syncSkills();
  expect(
    drive
      .acl(tdd.dir)
      ?.map((e) => e.principal)
      .sort(),
  ).toEqual([r(a), r(b)].map((e) => e.principal).sort());

  // Dropping the kit takes `a` off the list again.
  await setAgentDocs(t.db, a.ref, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
  });
  await sync.syncSkills();
  expect(drive.acl(tdd.dir)).toEqual([r(b)]);
});

test("who has a skill or is on an account is read for live agents only", async () => {
  const drive = createFakeDrive();
  const configs = testConfigStore(
    t.db,
    mkdtempSync(path.join(tmpdir(), "acl-live-")),
    undefined,
    drive,
  );
  const live = await agent("live");
  const ended = [
    await agent("archived", { archived: true }),
    await agent("over", { terminated: true, reportsTo: live.id }),
  ];
  for (const a of [live, ...ended])
    await setAgentDocs(t.db, a.ref, {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    });
  const parse = vi.spyOn(configs, "parse");
  const list = vi.spyOn(drive, "list");

  await skillCarriers({
    configs,
    kits: { peekLayer: async () => ({ skills: [] }) as never },
    library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
  })();

  const listed = list.mock.calls.map(([at]) => at);
  expect(listed).toContain(`${agentFolder(live.ref)}/skills`);
  for (const a of ended) expect(listed).not.toContain(`${agentFolder(a.ref)}/skills`);
  const { length } = parse.mock.calls;
  expect(length).toBe(listed.length);

  parse.mockClear();
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: `live-only-${live.ref}`,
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: `live-only-${live.ref}`,
  });
  await accountCarriers({ db: t.db, readModel: new ConfigReadModel({ db: t.db, configs }) })();
  expect(parse).toHaveBeenCalledTimes(length);
});

test("the boot sync leaves an agent whose workspace is deleted out, so its folder isn't brought back", async () => {
  const { drive, acl } = setup();
  const kept = await agent("kept");
  const gone = await agent("deleted");
  await t.sql`update agents set workspace_deleted_at = now() where id = ${gone.id}`;
  await acl.syncAll();
  expect(drive.acl(agentFolder(kept.ref))).toBeDefined();
  expect(drive.acl(agentFolder(gone.ref))).toBeUndefined();
  expect(await drive.stat(agentFolder(gone.ref))).toBeUndefined();
  // A change to that agent doesn't write it either.
  await acl.syncAgent(gone.id);
  expect(await drive.stat(agentFolder(gone.ref))).toBeUndefined();
});

/** A ChatGPT credential on a fresh account, and an AclSync whose account carriers read the agents' agent.yaml. */
async function chatgptSetup() {
  const drive = createFakeDrive();
  const configs = testConfigStore(t.db, mkdtempSync(path.join(tmpdir(), "acl-accounts-")));
  const readModel = new ConfigReadModel({ db: t.db, configs });
  const suffix = randomUUID().slice(0, 8);
  const credential = async (name: string) => {
    const account = `acct-${name}-${suffix}`;
    await t.db.insert(schema.credentials).values({
      id: randomUUID(),
      name: `${name}-${suffix}`,
      harness: "codex",
      kind: "chatgpt",
      valueEnc: null,
      accountKey: account,
    });
    await drive.write(accountFile(account), Buffer.from("{}"));
    return { name: `${name}-${suffix}`, folder: accountFolder(account) };
  };
  const onCredential = (a: Agent, name: string) =>
    setAgentDocs(t.db, a.ref, {
      "agent.yaml": `harness: codex\nrunner: this-machine-docker\ncredential: ${name}\n`,
    });
  const acl = new AclSync({
    db: t.db,
    drive,
    accountCarriers: accountCarriers({ db: t.db, readModel }),
  });
  return { drive, acl, credential, onCredential };
}

test("only the agents on an account can read its file; managers can't", async () => {
  const { drive, acl, credential, onCredential } = await chatgptSetup();
  const work = await credential("work");
  const mgr = await agent("mgr");
  const a = await agent("on-acct", { reportsTo: mgr.id });
  const b = await agent("also-on", { reportsTo: mgr.id });
  const other = await agent("elsewhere");
  const archived = await agent("archived", { archived: true });
  for (const x of [a, b, archived]) await onCredential(x, work.name);
  await onCredential(other, "some-key");
  await onCredential(mgr, "some-key");

  await acl.syncAll();

  const list = drive.acl(work.folder) ?? [];
  expect(list.map((e) => e.principal).sort()).toEqual(
    [rw(a), rw(b)].map((e) => e.principal).sort(),
  );
  expect(list.every((e) => e.write)).toBe(true);
  for (const x of [mgr, other, archived]) expect(names(list, x), x.ref).toBe(false);
  expect(drive.acl("/accounts")).toEqual([]);
  expect(drive.anchor("/accounts")).toBe("off");
});

test("changing an agent's credential moves its account ACL", async () => {
  const { drive, acl, credential, onCredential } = await chatgptSetup();
  const one = await credential("one");
  const two = await credential("two");
  const a = await agent("mover");
  await onCredential(a, one.name);
  await acl.syncAccounts();
  expect(drive.acl(one.folder)).toEqual([rw(a)]);
  expect(drive.acl(two.folder)).toEqual([]);

  await onCredential(a, two.name);
  await acl.syncAccounts();
  expect(drive.acl(one.folder)).toEqual([]);
  expect(drive.acl(two.folder)).toEqual([rw(a)]);
});
