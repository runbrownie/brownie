import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { WorkspaceError } from "../workspace/errors.ts";
import { AclSync } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, DriveError, httpDriveClient } from "./client.ts";
import { DrivePrepare } from "./prepare.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { input, skill } from "./testing/prepare-input.ts";
import { subjectOf } from "./tokens.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let drive: ReturnType<typeof createFakeDrive>;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

const LIB = "/library/src1/review";
const KIT = "/kits/tools/skills/lint";

beforeEach(async () => {
  drive = createFakeDrive();
  await drive.write(`${LIB}/SKILL.md`, Buffer.from("---\nname: review\n---\nReview.\n"));
  await drive.write(`${KIT}/SKILL.md`, Buffer.from("---\nname: lint\n---\nLint.\n"));
});

const harnesses = createHarnessRegistry([
  createClaudeAdapter({
    bins: { host: "claude", docker: "claude" },
    driver: new FakeDriver(),
    verifyDriver: new FakeDriver(),
  }),
  createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
]);

/** A DrivePrepare over the fake drive, with the Library resolving `review` and the real ACL writer's file lists. */
const prepareOf = (
  generatedAcl?: (id: string) => Promise<AclEntry[]>,
  hasSharedFolder?: (path: string) => Promise<boolean>,
  rewriteAcl?: (id: string) => void,
  onUnansweredAcl?: (id: string) => void,
  aclDrive?: Pick<DriveClient, "setAcl">,
  listReachedShared?: (id: string, file: string) => Promise<boolean>,
) =>
  new DrivePrepare({
    drive,
    aclDrive: aclDrive ?? drive,
    library: {
      resolveSkill: async (name) =>
        name === "review"
          ? { ok: true, name, dir: LIB, ref: "src1" }
          : { ok: false, reason: "not_added" },
    },
    harnesses,
    generatedAcl: generatedAcl ?? (async () => []),
    rewriteAcl: rewriteAcl ?? (() => {}),
    onUnansweredAcl: onUnansweredAcl ?? (() => {}),
    hasSharedFolder: hasSharedFolder ?? (async () => false),
    listReachedShared: listReachedShared ?? (async () => false),
  });

const text = async (p: string) => (await drive.read(p))?.body.toString("utf8");

test("generated files are read-only for the agent and readable by its managers", async () => {
  const mgr = randomUUID();
  const id = randomUUID();
  await insertAgent(t.sql, { id: mgr, handle: `mgr-${mgr.slice(0, 8)}` });
  await insertAgent(t.sql, { id, handle: `dev-${id.slice(0, 8)}`, reportsTo: mgr });
  const acl = new AclSync({ db: t.db, drive });
  const ref = testRef(id);
  const r = (who: string): AclEntry => ({ principal: `user:${subjectOf(who, 0)}`, write: false });
  const expected = [r(id), r(mgr)];
  const prepare = prepareOf((owner) => acl.generatedAcl(owner));

  await prepare.prepare(input(ref, { ownerId: id }));
  const claude = `/agents/${ref}/.claude-config`;
  for (const f of ["CLAUDE.md", "settings.json", "mcp.json"])
    expect(drive.acl(`${claude}/${f}`)).toEqual(expected);
  expect(drive.anchor(claude)).toBe("off");

  await prepare.prepare(input(ref, { ownerId: id, harness: "codex" }));
  const codex = `/agents/${ref}/.codex-home`;
  for (const f of ["AGENTS.md", "config.toml", "rules/brownie.rules"])
    expect(drive.acl(`${codex}/${f}`)).toEqual(expected);
  expect(drive.anchor(codex)).toBe("off");
  // The agent's own notes are its own: no carrier, so its folder's `rw` applies.
  expect(drive.acl(`/agents/${ref}/AGENTS.md`)).toBeUndefined();
});

test("a start whose files' list changed while it wrote them has them written again", async () => {
  const a: AclEntry = { principal: "user:a.g0", write: false };
  const b: AclEntry = { principal: "user:b.g0", write: false };
  const rewritten = async (after: () => Promise<AclEntry[]>) => {
    const asked: string[] = [];
    let reads = 0;
    const start = prepareOf(
      async () => (reads++ === 0 ? [a, b] : after()),
      undefined,
      (id) => void asked.push(id),
    ).prepare(input("chg1"));
    await expect(start).resolves.toBeDefined();
    return asked;
  };
  expect(await rewritten(async () => [b])).toEqual(["id-chg1"]);
  expect(await rewritten(async () => [a, { ...b, principal: "user:b.g1" }])).toEqual(["id-chg1"]);
  // The list can't be read, so it may have changed; the start itself goes on.
  expect(await rewritten(() => Promise.reject(new Error("no database")))).toEqual(["id-chg1"]);
  expect(await rewritten(async () => [a, b])).toEqual([]);
  // The order of a list says nothing.
  expect(await rewritten(async () => [b, a])).toEqual([]);
});

test.each([
  ["a list write without an answer is told, by its owner", "connection_lost", ["id-una1"]],
  ["a refused list write isn't", "internal", []],
])("%s, and the start fails", async (_, code, told) => {
  const failure = new DriveError(502, code, "no");
  drive.setAcl = () => Promise.reject(failure);
  const asked: string[] = [];
  const start = prepareOf(undefined, undefined, undefined, (id) => void asked.push(id)).prepare(
    input("una1", { session: "ses1" }),
  );
  await expect(start).rejects.toBe(failure);
  expect(asked).toEqual(told);
});

test("a list write that hangs fails the start at its own limit, and the agent's lists are then written again", async () => {
  const id = randomUUID();
  await insertAgent(t.sql, { id, handle: `dev-${id.slice(0, 8)}` });
  const acl = new AclSync({ db: t.db, drive });
  // The server's client for the lists, over a drive that never answers. The start's own client has no limit.
  const hanging = httpDriveClient({
    url: "http://drive",
    token: async () => "token",
    timeoutMs: 20,
    fetch: (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  });
  const rewrites: Promise<void>[] = [];
  const prepare = prepareOf(
    (owner) => acl.generatedAcl(owner),
    undefined,
    undefined,
    (owner) => void rewrites.push(acl.rewriteUnanswered(owner)),
    hanging,
  );
  const ref = testRef(id);

  await expect(prepare.prepare(input(ref, { ownerId: id }))).rejects.toMatchObject({
    status: 504,
    code: "timeout",
    message: "The drive didn't answer in time.",
  });
  await Promise.all(rewrites);
  acl.stop();

  expect(rewrites).toHaveLength(1);
  expect(drive.acl(`/agents/${ref}/.claude-config/settings.json`)).toEqual(
    await acl.generatedAcl(id),
  );
});

test("a link in a generated file's place is replaced by the file, and its target is untouched", async () => {
  const claude = "/agents/lnk1/.claude-config";
  await drive.write("/agents/lnk1/notes.md", Buffer.from("mine"));
  await drive.link(`${claude}/settings.json`, "/agents/lnk1/notes.md");
  const r: AclEntry = { principal: "user:lnk1.g0", write: false };
  await prepareOf(async () => [r]).prepare(input("lnk1"));
  expect(await text("/agents/lnk1/notes.md")).toBe("mine");
  expect(drive.acl("/agents/lnk1/notes.md")).toBeUndefined();
  expect((await drive.stat(`${claude}/settings.json`))?.kind).toBe("file");
  expect(JSON.parse((await text(`${claude}/settings.json`)) ?? "")).toBeTypeOf("object");
  expect(drive.acl(`${claude}/settings.json`)).toEqual([r]);
});

test("a folder in a generated file's place fails the start and is left alone", async () => {
  const claude = "/agents/dir1/.claude-config";
  await drive.write(`${claude}/CLAUDE.md/keep.txt`, Buffer.from("k"));
  const err = await prepareOf()
    .prepare(input("dir1"))
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(WorkspaceError);
  expect((err as Error).message).toContain(".claude-config/CLAUDE.md");
  expect(await text(`${claude}/CLAUDE.md/keep.txt`)).toBe("k");
});

test("a session's config folder has history off from its first start", async () => {
  await prepareOf().prepare(input("own1", { session: "ses1" }));
  expect(drive.anchor("/agents/own1/.claude-config-ses1")).toBe("off");
  expect(await text("/agents/own1/.claude-config-ses1/settings.json")).toBeDefined();
});

test("an agent's skills are server links in its config folder, never copies", async () => {
  await drive.write("/agents/dev/skills/mine/SKILL.md", Buffer.from("---\nname: mine\n---\n"));
  // Left by the agent: a copied skill and a link of its own, both gone at the start.
  await drive.write("/agents/dev/.claude-config/skills/placed/SKILL.md", Buffer.from("x"));
  await drive.link("/agents/dev/.claude-config/skills/stale", LIB);
  await drive.write("/agents/dev/.claude-config/agents/sub.md", Buffer.from("x"));
  const skills = [
    skill("review", { kind: "library" }),
    skill("lint", { kind: "bundled", dir: KIT }, { kind: "kit", name: "tools" }),
    skill("mine", { kind: "bundled", dir: "/agents/dev/skills/mine" }),
  ];
  const p = await prepareOf().prepare(input("dev", { skills }));
  const folder = "/agents/dev/.claude-config/skills";
  const entries = await drive.list(folder);
  expect(entries.map((e) => [e.name, e.kind, e.linkTarget])).toEqual([
    ["lint", "link", KIT],
    ["mine", "link", "/agents/dev/skills/mine"],
    ["review", "link", LIB],
  ]);
  expect([...drive.files().keys()].filter((k) => k.startsWith(`${folder}/`))).toEqual([]);
  expect(await drive.list("/agents/dev/.claude-config/agents")).toEqual([]);
  expect(p.skillsDir).toBe("/home/agent/brownie/agents/dev/.claude-config/skills");
  expect(p.env.CLAUDE_CONFIG_DIR).toBe("/home/agent/brownie/agents/dev/.claude-config");

  // Codex: the same links in CODEX_HOME/skills.
  const c = await prepareOf().prepare(input("dev", { skills, harness: "codex" }));
  expect((await drive.list("/agents/dev/.codex-home/skills")).map((e) => e.linkTarget)).toEqual([
    KIT,
    "/agents/dev/skills/mine",
    LIB,
  ]);
  expect(c.env.CODEX_HOME).toBe("/home/agent/brownie/agents/dev/.codex-home");
});

test("a bundled skill that isn't a folder where its layer keeps it fails the start", async () => {
  const moved = [
    skill("lint", { kind: "bundled", dir: "/elsewhere/lint" }, { kind: "kit", name: "tools" }),
  ];
  await expect(prepareOf().prepare(input("dev", { skills: moved }))).rejects.toBeInstanceOf(
    WorkspaceError,
  );
  const missing = [skill("mine", { kind: "bundled", dir: "/agents/dev/skills/mine" })];
  await expect(prepareOf().prepare(input("dev", { skills: missing }))).rejects.toThrow(
    "skills/mine must be a folder, not a link. Fix it in Configure.",
  );
});

test("Claude's instructions import the notes by their real path on this runner", async () => {
  await prepareOf().prepare(input("dev"));
  const docker = (await text("/agents/dev/.claude-config/CLAUDE.md")) ?? "";
  expect(docker).toContain("\n@/home/agent/brownie/agents/dev/AGENTS.md\n");
  expect(docker).toContain(
    "- Your notes: `/home/agent/brownie/agents/dev/AGENTS.md`. Keep what you want to carry forward there.",
  );
  expect(docker).toContain("- Your working directory is /home/agent.");

  const host = {
    driveRoot: "/home/u/.brownie/drive/dev",
    cwd: "/home/u/.brownie/drive/dev/agents/dev",
  };
  await prepareOf().prepare(input("dev", host));
  const md = (await text("/agents/dev/.claude-config/CLAUDE.md")) ?? "";
  expect(md).toContain("\n@/home/u/.brownie/drive/dev/agents/dev/AGENTS.md\n");
  expect(md).toContain("- Your working directory is /home/u/.brownie/drive/dev/agents/dev.");
  // The notes file exists, empty, so the import resolves; the agent's own text is never overwritten.
  expect(await text("/agents/dev/AGENTS.md")).toBe("");
  await drive.write("/agents/dev/AGENTS.md", Buffer.from("Ship on Fridays.\n"));
  await prepareOf().prepare(input("dev", host));
  expect(await text("/agents/dev/AGENTS.md")).toBe("Ship on Fridays.\n");
});

test("Codex carries the notes inline, except on a Host runner", async () => {
  await drive.write("/agents/dev/AGENTS.md", Buffer.from("Ship on Fridays.\n"));
  await prepareOf().prepare(input("dev", { harness: "codex" }));
  const docker = (await text("/agents/dev/.codex-home/AGENTS.md")) ?? "";
  expect(docker).toContain("\n## Your notes\n\nShip on Fridays.\n");
  expect(docker).toContain("- Your notes: `/home/agent/brownie/agents/dev/AGENTS.md`.");
  expect(docker).not.toContain("@/home/agent");

  await prepareOf().prepare(
    input("dev", {
      harness: "codex",
      driveRoot: "/home/u/.brownie/drive/dev",
      cwd: "/home/u/.brownie/drive/dev/agents/dev",
    }),
  );
  const host = (await text("/agents/dev/.codex-home/AGENTS.md")) ?? "";
  expect(host).not.toContain("Ship on Fridays.");
  expect(host).not.toContain("## Your notes");
  expect(host).toContain("- Your notes: `/home/u/.brownie/drive/dev/agents/dev/AGENTS.md`.");
});

test("Claude's generated CLAUDE.md tells it to read a repo's CLAUDE.md or AGENTS.md first", async () => {
  await prepareOf().prepare(input("dev"));
  expect(await text("/agents/dev/.claude-config/CLAUDE.md")).toContain(
    "\n- When you work in a repo, read its CLAUDE.md or AGENTS.md first.\n",
  );
  await prepareOf().prepare(input("dev", { harness: "codex" }));
  expect(await text("/agents/dev/.codex-home/AGENTS.md")).not.toContain("read its CLAUDE.md");
});

test("a skill frontmatter hook is still refused, read through the drive", async () => {
  const hooks = "---\nname: mine\nhooks:\n  PreToolUse: []\n---\n";
  await drive.write("/agents/dev/skills/mine/SKILL.md", Buffer.from(hooks));
  const mine = [skill("mine", { kind: "bundled", dir: "/agents/dev/skills/mine" })];
  const err = await prepareOf()
    .prepare(input("dev", { skills: mine }))
    .catch((e) => e);
  expect(err).toBeInstanceOf(WorkspaceError);
  expect(err.message).toBe("skills/mine declares hooks, which agents can't set; remove them.");
  expect(await drive.stat("/agents/dev/.claude-config/settings.json")).toBeUndefined();
  // A Library skill is registered by a human and admin-only on the drive: its hooks are allowed.
  await drive.write(`${LIB}/SKILL.md`, Buffer.from(hooks.replace("mine", "review")));
  await prepareOf().prepare(input("dev", { skills: [skill("review", { kind: "library" })] }));
  expect(await drive.stat("/agents/dev/.claude-config/skills/review")).toMatchObject({
    kind: "link",
  });
});

describe("a shared folder in the config folder", () => {
  const codex = (ref: string) => `/agents/${ref}/.codex-home`;
  test.each([
    ["as the config folder", "", codex],
    ["as `rules`", "", (ref: string) => `${codex(ref)}/rules`],
    ["deeper in `rules`", "", (ref: string) => `${codex(ref)}/rules/a/b`],
    ["as `skills`", "", (ref: string) => `${codex(ref)}/skills`],
    ["right before a file is written", "late", codex],
  ])("%s: the start fails, nothing in it changes, and it is put back", async (_, when, of) => {
    await t.sql`delete from projects`;
    const [a, id, folder] = [randomUUID(), randomUUID(), `p-${randomUUID().slice(0, 8)}`];
    await insertAgent(t.sql, { id: a, handle: `dev-${a.slice(0, 8)}` });
    await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${folder})`;
    const log = { warn: () => {}, error: () => {} };
    const acl = new AclSync({ db: t.db, drive, log });
    const place = `/shared/${folder}`;
    await acl.attempt([{ kind: "project", projectId: id }]);
    for (const f of ["AGENTS.md", "config.toml", "brownie.rules", "rules/brownie.rules"])
      await drive.write(`${place}/${f}`, Buffer.from("theirs"));
    const files = [...drive.files()]
      .filter(([p]) => p.startsWith(`${place}/`))
      .map(([p, body]) => [p, String(body)]);
    const at = of(testRef(a));
    const stand = async () => {
      if (await drive.stat(at)) await drive.removeFolder(at);
      await drive.move(place, at);
    };
    let checks = 0;
    const prepare = prepareOf(
      (owner) => acl.generatedAcl(owner),
      async (path) => {
        if (when === "late" && ++checks === 2) await stand();
        return acl.hasSharedFolder(path);
      },
    );
    if (when !== "late") await stand();
    const start = prepare.prepare(input(testRef(a), { ownerId: a, harness: "codex" }));
    await expect(start).rejects.toThrow(
      "Something in .codex-home doesn't belong there. Brownie is moving it. Start again in a minute.",
    );
    await expect(start).rejects.toBeInstanceOf(WorkspaceError);
    await acl.attempt([]);
    acl.stop();
    const now = [...drive.files()]
      .filter(([p]) => p.startsWith(`${place}/`))
      .map(([p, body]) => [p, String(body)]);
    expect(now).toEqual(files);
    expect([...drive.acls().keys()].filter((p) => p.startsWith(`${place}/`))).toEqual([
      `${place}/.brownie`,
    ]);
    expect(drive.anchor(place)).toBe("on");
    // And then the next start works.
    await prepare.prepare(input(testRef(a), { ownerId: a, harness: "codex" }));
    expect(await text(`${codex(testRef(a))}/config.toml`)).toBeDefined();
  });

  /** A start that writes the list of `rules/brownie.rules` on a file in a project's folder. */
  async function elsewhere() {
    await t.sql`delete from projects`;
    const [a, id, folder] = [randomUUID(), randomUUID(), `p-${randomUUID().slice(0, 8)}`];
    await insertAgent(t.sql, { id: a, handle: `dev-${a.slice(0, 8)}` });
    await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${folder})`;
    const acl = new AclSync({ db: t.db, drive, log: { warn: () => {}, error: () => {} } });
    await acl.attempt([{ kind: "project", projectId: id }]);
    const theirs = `/shared/${folder}/sub/brownie.rules`;
    await drive.write(theirs, Buffer.from("theirs"));
    const rules = `${codex(testRef(a))}/rules`;
    const aclDrive: Pick<DriveClient, "setAcl"> = {
      async setAcl(at, entries) {
        if (at === `${rules}/brownie.rules`) {
          await drive.removeFolder(rules);
          await drive.link(rules, `/shared/${folder}/sub`);
        }
        return drive.setAcl(at, entries);
      },
    };
    const start = () =>
      prepareOf(
        (owner) => acl.generatedAcl(owner),
        (path) => acl.hasSharedFolder(path),
        undefined,
        undefined,
        aclDrive,
        (owner, file) => acl.listReachedShared(owner, file),
      ).prepare(input(testRef(a), { ownerId: a, harness: "codex" }));
    return { acl, theirs, start };
  }

  test("a file's list is written in one: the start fails, and the file there keeps its text and no list", async () => {
    const { acl, theirs, start } = await elsewhere();
    await expect(start()).rejects.toThrow(
      ".codex-home/rules isn't a folder. Delete it and start again.",
    );
    acl.stop();
    expect(await text(theirs)).toBe("theirs");
    expect(drive.acl(theirs)).toBeUndefined();
  });

  test("a file's list is written in one, and the drive refuses to remove it: the start fails, and the agent's next lists remove it", async () => {
    const { acl, theirs, start } = await elsewhere();
    const { removeAcl } = drive;
    const failure = new DriveError(500, "internal", "no");
    drive.removeAcl = async () => {
      drive.removeAcl = removeAcl;
      throw failure;
    };
    await expect(start()).rejects.toBe(failure);
    await acl.attempt([]);
    acl.stop();
    expect(await text(theirs)).toBe("theirs");
    expect(drive.acl(theirs)).toBeUndefined();
  });

  test("a link in the config folder's place fails the start, and nothing is written on what it links to", async () => {
    await drive.setAnchor("/elsewhere", "on");
    await drive.link("/agents/cfg1/.claude-config", "/elsewhere");
    await expect(prepareOf().prepare(input("cfg1"))).rejects.toThrow(
      ".claude-config isn't a folder. Delete it and start again.",
    );
    expect(drive.anchor("/elsewhere")).toBe("on");
    expect(await drive.list("/elsewhere")).toEqual([]);
  });
});
