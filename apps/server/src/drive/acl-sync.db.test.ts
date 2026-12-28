import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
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
import { type AclEntry, DriveError } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  accountFile,
  accountFolder,
  agentFolder,
  agyAccountFolder,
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
  const warnings: object[] = [];
  // Everyone's folder is new on each test's drive, which has a warning of its own.
  const log = { warn: (o: object) => void ("agent" in o && warnings.push(o)), error() {} };
  return { drive, warnings, acl: new AclSync({ db: t.db, drive, log }) };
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
  return { drive, acl, credential, onCredential, configs };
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

/** Google credentials, and an AclSync whose carriers of both kinds read the agents' agent.yaml. */
async function googleSetup() {
  const chatgpt = await chatgptSetup();
  const { configs } = chatgpt;
  const readModel = new ConfigReadModel({ db: t.db, configs });
  const suffix = randomUUID().slice(0, 8);
  const google = async (name: string) => {
    const account = randomUUID().replaceAll("-", "").slice(0, 16);
    await t.db.insert(schema.credentials).values({
      id: randomUUID(),
      name: `${name}-${suffix}`,
      harness: "antigravity",
      kind: "google",
      valueEnc: null,
      accountKey: account,
    });
    return { name: `${name}-${suffix}`, folder: agyAccountFolder(account) };
  };
  const onGoogle = (a: Agent, name: string) =>
    setAgentDocs(t.db, a.ref, {
      "agent.yaml": `harness: antigravity\nrunner: this-machine-host\ncredential: ${name}\n`,
    });
  const carriers = {
    accountCarriers: accountCarriers({ db: t.db, readModel }),
    googleCarriers: accountCarriers({ db: t.db, readModel, kind: "google" }),
  };
  return { ...chatgpt, google, onGoogle, carriers };
}

test("the agents on a Google account can read its folder and not write it; managers, others and archived agents get nothing", async () => {
  const { drive, google, onGoogle, carriers } = await googleSetup();
  const acl = new AclSync({ db: t.db, drive, ...carriers });
  const [work, unused] = [await google("work"), await google("unused")];
  const mgr = await agent("mgr");
  const a = await agent("on-acct", { reportsTo: mgr.id });
  const b = await agent("also-on", { reportsTo: mgr.id });
  const archived = await agent("archived", { archived: true });
  for (const x of [a, b, archived]) await onGoogle(x, work.name);
  // A folder left behind, which no credential names.
  const left = "/accounts/antigravity/0123456789abcdef";
  await drive.setAcl(left, [{ principal: `user:${subjectOf(a.id, 0)}`, write: false }]);

  await acl.syncAll();

  const sorted = (list: AclEntry[] | undefined) =>
    [...(list ?? [])].sort((x, y) => x.principal.localeCompare(y.principal));
  expect(sorted(drive.acl(work.folder))).toEqual(sorted([r(a), r(b)]));
  expect(drive.acl(unused.folder)).toEqual([]);
  expect(drive.acl(left)).toEqual([]);

  // Taken off: moved to another credential.
  await onGoogle(b, unused.name);
  await acl.syncAccounts();
  expect(drive.acl(work.folder)).toEqual([r(a)]);
  expect(drive.acl(unused.folder)).toEqual([r(b)]);
});

test("while the Google carriers aren't known no Google list is written, and ChatGPT's still are", async () => {
  const { drive, google, onGoogle, credential, onCredential, carriers } = await googleSetup();
  const acl = new AclSync({ db: t.db, drive, ...carriers, googleCarriers: async () => null });
  const [g, c] = [await google("g"), await credential("c")];
  const [a, b] = [await agent("a"), await agent("b")];
  await onGoogle(a, g.name);
  await onCredential(b, c.name);
  const left = "/accounts/antigravity/fedcba9876543210";
  await drive.setAcl(left, [{ principal: "user:kept", write: false }]);

  await acl.syncAccounts();

  expect(drive.acl(g.folder)).toBeUndefined();
  expect(drive.acl(left)).toEqual([{ principal: "user:kept", write: false }]);
  expect(drive.acl(c.folder)).toEqual([rw(b)]);
});

const refusal = (a: Agent, path: string) => ({
  agent: a.id,
  path,
  code: "outside_folder",
  err: expect.objectContaining({ code: "outside_folder", folders: [agentFolder(a.ref)] }),
});

test("everything set in an agent's folder uses a token for that folder", async () => {
  const { drive, acl } = setup();
  const a = await agent("a");
  const config = claudeConfigFolder(a.ref);
  await drive.write(`${config}/CLAUDE.md`, Buffer.from("x"));
  const within = vi.spyOn(drive, "within");

  await acl.syncAgent(a.id);

  expect(within.mock.calls).toEqual([[[agentFolder(a.ref)]]]);
  expect(drive.acl(agentFolder(a.ref))).toEqual([rw(a)]);
  expect(drive.acl(`${config}/CLAUDE.md`)).toEqual([r(a)]);
  expect(drive.anchor(config)).toBe("off");
});

test("a config folder that is a plain file is skipped", async () => {
  const { drive, warnings, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  await drive.write(claudeConfigFolder(a.ref), Buffer.from("x"));

  await acl.syncAll();

  expect(drive.anchor(claudeConfigFolder(a.ref))).toBeUndefined();
  expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b), r(a)]);
  expect(warnings).toEqual([]);
});

/** Makes `folder` a link to `target`, which holds a generated file. */
async function linkConfig(
  drive: ReturnType<typeof createFakeDrive>,
  folder: string,
  target: string,
) {
  await drive.write(`${target}/CLAUDE.md`, Buffer.from("x"));
  await drive.link(folder, target);
}

test("a config folder that is a link inside the agent's folder gets the new lists after a change of manager", async () => {
  const { drive, warnings, acl } = setup();
  const [one, two] = [await agent("one"), await agent("two")];
  const a = await agent("a", { reportsTo: one.id });
  const target = `${agentFolder(a.ref)}/mine`;
  await linkConfig(drive, claudeConfigFolder(a.ref), target);
  await acl.syncAgent(a.id);
  expect(drive.acl(`${target}/CLAUDE.md`)).toEqual([r(a), r(one)]);

  await t.sql`update agents set reports_to = ${two.id} where id = ${a.id}`;
  await acl.syncAgent(a.id);

  expect(drive.acl(`${target}/CLAUDE.md`)).toEqual([r(a), r(two)]);
  expect(drive.anchor(target)).toBe("off");
  expect(warnings).toEqual([]);
});

test("a config folder that is a link out of the agent's folder is logged and skipped, and the boot sync goes on", async () => {
  const { drive, warnings, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const config = claudeConfigFolder(a.ref);
  await linkConfig(drive, config, "/elsewhere");

  await acl.syncAll();

  expect(drive.anchor("/elsewhere")).toBeUndefined();
  expect(drive.acl("/elsewhere/CLAUDE.md")).toBeUndefined();
  expect(warnings).toEqual([refusal(a, config)]);
  expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b), r(a)]);
});

test("a config folder that is a link without a known target is skipped", async () => {
  const { drive, warnings, acl } = setup();
  const a = await agent("a");
  const config = claudeConfigFolder(a.ref);
  const target = `${agentFolder(a.ref)}/mine`;
  await linkConfig(drive, config, target);
  const codex = `${codexHomeFolder(a.ref)}/config.toml`;
  await drive.write(codex, Buffer.from("x"));
  const { stat } = drive;
  drive.stat = async (p) => {
    const found = await stat(p);
    return found?.kind === "link" ? { ...found, linkTarget: null } : found;
  };

  await acl.syncAgent(a.id);

  expect(drive.anchor(target)).toBeUndefined();
  expect(drive.acl(`${target}/CLAUDE.md`)).toBeUndefined();
  // The agent's other config folder has its lists.
  expect(drive.acl(codex)).toEqual([r(a)]);
  expect(warnings).toEqual([]);
});

test.each(["stat", "list"] as const)(
  "a refused config folder is logged and skipped, and the boot sync goes on (%s)",
  async (look) => {
    const { drive, warnings, acl } = setup();
    const a = await agent("a");
    const b = await agent("b", { reportsTo: a.id });
    const [config, codex] = [claudeConfigFolder(a.ref), codexHomeFolder(a.ref)];
    for (const file of [`${config}/CLAUDE.md`, `${codex}/config.toml`, "/elsewhere/CLAUDE.md"])
      await drive.write(file, Buffer.from("x"));
    const arrange = async (p: string) => {
      if (p !== config || (await stat(p))?.kind !== "dir") return;
      await drive.removeFolder(config);
      await drive.link(config, "/elsewhere");
    };
    const { stat, list } = drive;
    if (look === "stat")
      drive.stat = async (p) => {
        const found = await stat(p);
        await arrange(p);
        return found;
      };
    else
      drive.list = async (p) => {
        const found = await list(p);
        await arrange(p);
        return found;
      };

    await acl.syncAll();

    if (look === "stat") expect(drive.anchor("/elsewhere")).toBeUndefined();
    expect(drive.acl("/elsewhere/CLAUDE.md")).toBeUndefined();
    // Refused at the folder itself (`stat`), or at its file (`list`).
    expect(warnings).toEqual([refusal(a, look === "stat" ? config : `${config}/CLAUDE.md`)]);
    // The agent's other config folder and the next agent have theirs.
    expect(drive.acl(`${codex}/config.toml`)).toEqual([r(a)]);
    expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b), r(a)]);
  },
);

test("an agent's folder that is refused is logged, and the other agents have their lists", async () => {
  const { drive, warnings, acl } = setup();
  const a = await agent("a");
  const b = await agent("b", { reportsTo: a.id });
  const c = await agent("c", { reportsTo: b.id });
  await drive.write("/elsewhere/.claude-config/CLAUDE.md", Buffer.from("x"));
  await drive.link(agentFolder(b.ref), "/elsewhere");

  const refused = refusal(b, agentFolder(b.ref));
  for (const sync of [() => acl.syncAll(), () => acl.syncReportsOf(a.id)]) {
    await sync();
    expect(warnings.splice(0)).toEqual([refused]);
    expect(drive.acl(agentFolder(c.ref))).toEqual([rw(c), r(b), r(a)]);
    await drive.removeFolder(agentFolder(c.ref));
  }
  await acl.syncAgent(b.id);
  expect(warnings).toEqual([refused]);
  expect(drive.acl(agentFolder(b.ref))).toBeUndefined();
});

test("another failure to write a list still fails the sync", async () => {
  const { drive, warnings, acl } = setup();
  const a = await agent("a");
  drive.setAcl = async () => {
    throw new DriveError(502, "drive_error", "The drive is down.");
  };
  await expect(acl.syncAgent(a.id)).rejects.toThrow("The drive is down.");
  expect(warnings).toEqual([]);
});

describe("an answer of the drive on a config folder", () => {
  const CALLS = ["stat", "setAnchor", "list", "setAcl"] as const;
  /** `a`'s config folder or one file in it answers with `error`; `b` is the next agent. */
  const failing = async (call: (typeof CALLS)[number], error: Error) => {
    const { drive, warnings, acl } = setup();
    const a = await agent("a");
    const b = await agent("b", { reportsTo: a.id });
    const [config, codex] = [claudeConfigFolder(a.ref), codexHomeFolder(a.ref)];
    const [doc, settings] = [`${config}/CLAUDE.md`, `${config}/settings.json`];
    for (const file of [doc, settings, `${codex}/config.toml`])
      await drive.write(file, Buffer.from("x"));
    const at = call === "setAcl" ? doc : config;
    const own = drive[call] as (...args: unknown[]) => Promise<unknown>;
    (drive as unknown as Record<string, unknown>)[call] = async (p: string, ...rest: unknown[]) => {
      if (p === at) throw error;
      return own(p, ...rest);
    };
    return { drive, warnings, acl, a, b, at, doc, settings, codex };
  };

  const answers = [
    [400, "invalid_request"],
    [404, "not_found"],
    [409, "not_a_directory"],
  ] as const;
  test.each(CALLS.flatMap((call) => answers.map(([status, code]) => ({ call, status, code }))))(
    "$status at $call is logged and skipped, and the boot sync goes on",
    async ({ call, status, code }) => {
      const err = new DriveError(status, code, "no");
      const { drive, warnings, acl, a, b, at, doc, settings, codex } = await failing(call, err);

      await acl.syncAll();

      expect(warnings).toEqual([{ err, agent: a.id, path: at, code }]);
      expect(drive.acl(doc)).toBeUndefined();
      // One file's answer leaves the folder's other files their lists.
      if (call === "setAcl") expect(drive.acl(settings)).toEqual([r(a)]);
      expect(drive.acl(`${codex}/config.toml`)).toEqual([r(a)]);
      expect(drive.acl(agentFolder(b.ref))).toEqual([rw(b), r(a)]);
    },
  );

  test.each(CALLS)(
    "a drive that is down or can't be reached still fails the sync (%s)",
    async (call) => {
      for (const error of [
        new DriveError(502, "drive_error", "The drive is down."),
        new TypeError("fetch failed"),
      ]) {
        const { warnings, acl, a } = await failing(call, error);
        await expect(acl.syncAgent(a.id)).rejects.toBe(error);
        expect(warnings).toEqual([]);
      }
    },
  );
});

test.each([400, 404, 409])(
  "a %i for the agent's own folder still fails the sync",
  async (status) => {
    const { drive, warnings, acl } = setup();
    const a = await agent("a");
    const error = new DriveError(status, "drive_error", "no");
    drive.setAcl = async () => {
      throw error;
    };
    await expect(acl.syncAgent(a.id)).rejects.toBe(error);
    expect(warnings).toEqual([]);
  },
);
