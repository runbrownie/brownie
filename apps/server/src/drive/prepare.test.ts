import { randomUUID } from "node:crypto";
import type { Entry } from "@brownie/shared";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { WorkspaceError } from "../workspace/errors.ts";
import { AclSync } from "./acl-sync.ts";
import { type AclEntry, DRIVE_OUTSIDE_FOLDER, type DriveClient, DriveError } from "./client.ts";
import { removeEntry } from "./folders.ts";
import {
  AGY_TOKEN_ACCOUNT_FILE,
  AGY_TOKEN_FILE,
  accountFile,
  accountFolder,
  agyAccountFolder,
  agyAccountTokenFile,
} from "./layout.ts";
import { DrivePrepare, type PrepareInput } from "./prepare.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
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
  createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
]);

/** A DrivePrepare over the fake drive, with the Library resolving `review` and the real ACL writer's file lists. */
const prepareOf = (
  generatedAcl?: (id: string) => Promise<AclEntry[]>,
  on: DriveClient = drive,
  log?: { info(o: object, msg: string): void; warn(o: object, msg: string): void },
) =>
  new DrivePrepare({
    drive: on,
    library: {
      resolveSkill: async (name) =>
        name === "review"
          ? { ok: true, name, dir: LIB, ref: "src1" }
          : { ok: false, reason: "not_added" },
    },
    harnesses,
    generatedAcl: generatedAcl ?? (async () => []),
    ...(log ? { log } : {}),
  });

const own = { kind: "own" } as const;
const skill = (
  key: string,
  value: Entry<unknown>["value"],
  source: Entry<unknown>["source"] = own,
) =>
  ({ key, value, source, overridden: [] }) as Entry<{ kind: "library" | "bundled"; dir?: string }>;

/** A start of `ref` on a Docker runner unless `driveRoot` and `cwd` say otherwise. */
function input(
  ref: string,
  o: {
    harness?: "claude" | "codex";
    skills?: ReturnType<typeof skill>[];
    driveRoot?: string;
    cwd?: string;
    ownerId?: string;
    session?: string;
  } = {},
): PrepareInput {
  const harness = o.harness ?? "claude";
  return {
    ownerId: o.ownerId ?? `id-${ref}`,
    ownerRef: ref,
    ref: o.session ?? ref,
    owner: !o.session,
    cwd: o.cwd ?? "/home/agent",
    driveRoot: o.driveRoot ?? "/home/agent/brownie",
    bwnPath: "/usr/local/bin/bwn",
    home: "/home/agent",
    handle: ref,
    self: { ref, handle: ref },
    displayName: "Dev",
    description: "Builds things.",
    effective: {
      doc: { settings: {}, mcp: {} },
      config: { harness, skills: [], permissionMode: "auto" },
      persona: null,
      capabilities: { skills: o.skills ?? [], mcpServers: [], env: [] },
    } as unknown as Effective,
    fromImage: true,
    manager: { kind: "human", ref: "u1", handle: "sam", name: "Sam" },
    peers: [],
    reports: [],
    humans: [],
    mcpUrl: "http://relay/mcp",
    kind: "persistent",
    spawner: null,
    spawning: false,
    secretNames: [],
    descriptionWrittenBy: null,
    chiefOfStaff: null,
    credential: { kind: "api_key" },
  };
}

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

/**
 * A start of `dev` with a link at `link` to a folder that isn't the agent's, or to `file` in it: what the link leads to
 * is never read or listed through it, and is the same after the start.
 */
async function startLeavesTarget(
  harness: "claude" | "codex" | "antigravity",
  link: string,
  file = "",
) {
  const folder = "/elsewhere/theirs";
  const names = [
    "AGENTS.md",
    "antigravity-oauth-token-unified",
    "brownie.rules",
    "config.toml",
    "hooks.json",
    "settings.json",
  ];
  await drive.setAnchor(folder, "on");
  for (const f of names) await drive.write(`${folder}/${f}`, Buffer.from(`theirs: ${f}`));
  await drive.link(link, `${folder}${file}`);
  const now = () => ({
    files: [...drive.files()]
      .filter(([p]) => p.startsWith(`${folder}/`))
      .map(([p, body]) => [p, String(body)]),
    lists: ["", ...names.map((f) => `/${f}`)].map((f) => drive.acl(`${folder}${f}`)),
    history: drive.anchor(folder),
  });
  const before = now();
  const { list, read } = drive;
  const through: string[] = [];
  const watch = async (p: string) => {
    const under = p === link || p.startsWith(`${link}/`);
    if (under && (await drive.stat(link))?.kind === "link") through.push(p);
  };
  drive.list = async (p) => {
    await watch(p);
    return list(p);
  };
  drive.read = async (p) => {
    await watch(p);
    return read(p);
  };
  const i = input("dev", { skills: [skill("review", { kind: "library" })] });
  i.effective.config.harness = harness;
  await prepareOf().prepare(i);
  Object.assign(drive, { list, read });
  expect(through).toEqual([]);
  expect(now()).toEqual(before);
}

test.each([
  ["the config folder", "claude", ".claude-config", ""],
  ["Claude's skills", "claude", ".claude-config/skills", ""],
  ["a folder Claude's start empties", "claude", ".claude-config/agents", ""],
  ["Codex's skills", "codex", ".codex-home/skills", ""],
  ["a folder Codex's start empties", "codex", ".codex-home/rules", ""],
  ["Codex's hooks file", "codex", ".codex-home/hooks.json", "/hooks.json"],
  ["the folder above Antigravity's skills", "antigravity", ".agy-home/config", ""],
  ["a folder Antigravity's start empties", "antigravity", ".agy-home/config/rules", ""],
  ["Antigravity's MCP file", "antigravity", ".agy-home/config/mcp_config.json", "/settings.json"],
  ["the folder of a generated file", "antigravity", ".agy-home/antigravity-cli", ""],
] as const)(
  "a start removes a link in the place of %s, and leaves its target unchanged and unread",
  async (_, harness, at, file) => {
    await startLeavesTarget(harness, `/agents/dev/${at}`, file);
    expect((await drive.stat(`/agents/dev/${at}`))?.kind).not.toBe("link");
  },
);

test.each([
  ["claude", ".claude-config/CLAUDE.md"],
  ["codex", ".codex-home/AGENTS.md"],
  ["antigravity", ".agy-home/AGENTS.md"],
] as const)(
  "a link in the place of the notes counts as empty notes and stays, for %s",
  async (harness, file) => {
    await startLeavesTarget(harness, "/agents/dev/AGENTS.md", "/AGENTS.md");
    expect((await drive.stat("/agents/dev/AGENTS.md"))?.kind).toBe("link");
    const instructions = await text(`/agents/dev/${file}`);
    expect(instructions).toContain("- Your notes: ");
    expect(instructions).not.toContain("theirs");
  },
);

test.each([
  ["its folder", ".codex-home/rules", ""],
  ["the file", ".codex-home/rules/brownie.rules", "/brownie.rules"],
])(
  "a link in the place of %s before a generated file's list is written fails the start, and its target keeps its content and list",
  async (_, at, file) => {
    const theirs = "/elsewhere/theirs/brownie.rules";
    await drive.write(theirs, Buffer.from("theirs"));
    const { write } = drive;
    drive.write = async (p, body, o) => {
      const written = await write(p, body, o);
      if (p === "/agents/dev/.codex-home/rules/brownie.rules") {
        drive.write = write;
        const placed = await drive.stat(`/agents/dev/${at}`);
        if (placed) await removeEntry(drive, placed);
        await drive.link(`/agents/dev/${at}`, `/elsewhere/theirs${file}`);
      }
      return written;
    };
    // The fake drive keeps a list on the path it is given, where the real one follows a link: none may be written then.
    const { setAcl } = drive;
    const through: string[] = [];
    drive.setAcl = async (p, entries) => {
      const under = p === `/agents/dev/${at}` || p.startsWith(`/agents/dev/${at}/`);
      if (under && (await drive.stat(`/agents/dev/${at}`))?.kind === "link") through.push(p);
      return setAcl(p, entries);
    };
    const start = prepareOf(async () => [{ principal: "user:dev.g0", write: false }]).prepare(
      input("dev", { harness: "codex" }),
    );
    await expect(start).rejects.toThrow(
      ".codex-home/rules/brownie.rules isn't a file Brownie can write. Delete it and start again.",
    );
    expect(through).toEqual([]);
    expect(await text(theirs)).toBe("theirs");
    expect(drive.acl(theirs)).toBeUndefined();
  },
);

test("a link in the place of Codex's config folder before its sign-in link is synced is removed, and its target keeps its files", async () => {
  const home = "/agents/dev/.codex-home";
  await drive.write("/elsewhere/theirs/auth.json", Buffer.from("theirs"));
  const { stat } = drive;
  drive.stat = async (p) => {
    const found = await stat(p);
    if (p === `${home}/config.toml`) {
      drive.stat = stat;
      await drive.removeFolder(home);
      await drive.link(home, "/elsewhere/theirs");
    }
    return found;
  };
  await prepareOf().prepare(input("dev", { harness: "codex" }));
  expect(await text("/elsewhere/theirs/auth.json")).toBe("theirs");
  expect((await drive.stat(home))?.kind).toBe("dir");
});

/** The fake drive, with the calls made on it itself and the folders its limited clients were made for. */
function watched() {
  const calls = new Set<string>();
  const folders: (readonly string[])[] = [];
  const on = { ...drive } as Record<string, unknown>;
  for (const [name, method] of Object.entries(drive))
    on[name] = (...args: unknown[]) => {
      calls.add(name);
      return (method as (...a: unknown[]) => unknown)(...args);
    };
  on.within = (f: readonly string[]) => {
    folders.push(f);
    return drive.within(f);
  };
  return { on: on as unknown as DriveClient, calls, folders };
}

test.each([
  ["claude", "api_key", ".claude-config", undefined],
  ["codex", "api_key", ".codex-home", undefined],
  ["codex", "chatgpt", ".codex-home", accountFolder("k1")],
  ["antigravity", "api_key", ".agy-home", undefined],
  ["antigravity", "google", ".agy-home", agyAccountFolder("k1")],
] as const)(
  "a start does everything in the agent's folder with its token, for %s on %s",
  async (harness, kind, dir, account) => {
    const home = `/agents/dev/${dir}`;
    await drive.write(
      accountFile("k1"),
      Buffer.from(JSON.stringify({ tokens: { account_id: "k1", refresh_token: "rt" } })),
    );
    await drive.write(agyAccountTokenFile("k1"), Buffer.from("old"));
    // What each part of a start finds to put right: its folders, its files and its sign-in.
    for (const f of ["skills/placed/SKILL.md", "agents/a.md", "rules/a.md", "config/rules/a.md"])
      await drive.write(`${home}/${f}`, Buffer.from("x"));
    for (const f of ["auth.json", "hooks.json", AGY_TOKEN_FILE])
      await drive.write(`${home}/${f}`, Buffer.from("new"));
    await drive.write(`${home}/${AGY_TOKEN_ACCOUNT_FILE}`, Buffer.from("k1"));
    await drive.write("/agents/dev/skills/mine/SKILL.md", Buffer.from("---\nname: mine\n---\n"));
    const i = input("dev", {
      skills: [
        skill("review", { kind: "library" }),
        skill("lint", { kind: "bundled", dir: KIT }, { kind: "kit", name: "tools" }),
        skill("mine", { kind: "bundled", dir: "/agents/dev/skills/mine" }),
      ],
    });
    i.effective.config.harness = harness;
    i.credential = account ? { kind, accountKey: "k1" } : { kind };
    const { on, calls, folders } = watched();

    await prepareOf(undefined, on).prepare(i);

    expect([...calls].filter((c) => c !== "stat" && c !== "list")).toEqual([]);
    expect(folders).toEqual([["/agents/dev"], ...(account ? [[account]] : [])]);
    // The agent's newer token is the account's now.
    expect(await text(agyAccountTokenFile("k1"))).toBe(kind === "google" ? "new" : "old");
  },
);

test.each([
  ["folder", "rules", ""],
  ["file", "rules/brownie.rules", "/brownie.rules"],
])("a start writes with the agent's folder's token, for a %s", async (_, at, file) => {
  const rules = "/agents/dev/.codex-home/rules/brownie.rules";
  await drive.write("/elsewhere/x/brownie.rules", Buffer.from("x"));
  const { stat } = drive;
  drive.stat = async (p) => {
    const found = await stat(p);
    // The file has its list.
    if (p === rules && drive.acl(rules)) {
      drive.stat = stat;
      const placed = await stat(`/agents/dev/.codex-home/${at}`);
      if (placed) await removeEntry(drive, placed);
      await drive.link(`/agents/dev/.codex-home/${at}`, `/elsewhere/x${file}`);
    }
    return found;
  };
  const warned: [object, string][] = [];
  const log = { info() {}, warn: (o: object, msg: string) => void warned.push([o, msg]) };
  const err = await prepareOf(undefined, drive, log)
    .prepare(input("dev", { harness: "codex" }))
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(WorkspaceError);
  expect(err).toMatchObject({
    message: `Couldn't start @dev. ${DRIVE_OUTSIDE_FOLDER}`,
    diagnosis: "A link in this path leads out of the agent's folder.",
    fix: undefined,
  });
  expect(warned).toEqual([[{ err: expect.any(DriveError), agent: "dev" }, "start.outside_folder"]]);
  expect((await drive.list("/elsewhere/x")).map((e) => e.name)).toEqual(["brownie.rules"]);
  expect(await text("/elsewhere/x/brownie.rules")).toBe("x");
});

test("a start whose skills folder leads elsewhere says so when the agent has a skill of its own", async () => {
  await drive.write("/elsewhere/x/mine/SKILL.md", Buffer.from("x"));
  await drive.link("/agents/dev/skills", "/elsewhere/x");
  // As the real drive, a look follows the link.
  const { stat } = drive;
  drive.stat = (p) => stat(p.replace("/agents/dev/skills/", "/elsewhere/x/"));
  const skills = [skill("mine", { kind: "bundled", dir: "/agents/dev/skills/mine" })];
  for (const harness of ["claude", "codex"] as const) {
    const err = await prepareOf()
      .prepare(input("dev", { skills, harness }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err).toMatchObject({ message: `Couldn't start @dev. ${DRIVE_OUTSIDE_FOLDER}` });
  }
  expect(await text("/elsewhere/x/mine/SKILL.md")).toBe("x");
});

test("a refusal in the account's folder stays the drive's own error", async () => {
  await drive.write("/elsewhere/x/auth.json", Buffer.from("x"));
  await drive.link(accountFolder("k1"), "/elsewhere/x");
  const i = input("dev", { harness: "codex" });
  i.credential = { kind: "chatgpt", accountKey: "k1" };
  const err = await prepareOf()
    .prepare(i)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(DriveError);
  expect(err).toMatchObject({ code: "outside_folder", folders: [accountFolder("k1")] });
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
