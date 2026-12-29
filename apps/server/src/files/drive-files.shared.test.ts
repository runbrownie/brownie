import { Readable } from "node:stream";
import { needsRepair } from "@brownie/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { agentFolder, EVERYONE, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { DriveFiles } from "./drive-files.ts";

const TIMEOUT = 10_000;
const AWAY = "/agents/ada/moved";
const PROJECT = projectFolder("brownie");
const AGENT = agentFolder("ada");
const a = Buffer.from("a");
const x = Buffer.from("x");

const UNREACHABLE = {
  status: 503,
  code: "files_unreachable",
  message: "The files here can't be reached right now. Try again in a few minutes.",
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Fake = ReturnType<typeof createFakeDrive>;

/**
 * `a.md` is in the root, and `gone.md` was deleted from it a moment ago. The root keeps history, an agent's too, so an
 * undo has something to bring back.
 */
async function setup(path: string, drive = createFakeDrive({ timeoutMs: TIMEOUT })) {
  const { id } = await drive.setAcl(path, []);
  await drive.setAnchor(path, "on");
  await drive.write(`${path}/a.md`, a);
  await drive.write(`${path}/gone.md`, x);
  const deletedAt = new Date();
  vi.advanceTimersByTime(1);
  await drive.remove(`${path}/gone.md`);
  const away = vi.fn();
  const state = { blocked: false };
  const filesWith = (folderId: string | null) =>
    new DriveFiles(
      drive,
      path === AGENT
        ? { kind: "agent", path }
        : { kind: "shared", path, folderId, blocked: () => state.blocked, away },
    );
  return { drive, away, state, deletedAt, filesWith, files: filesWith(id) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Each operation, the calls it makes with a token for some folders only, and the last call it can't do without. */
const operations: {
  name: string;
  run: (files: DriveFiles, s: Setup) => Promise<unknown>;
  calls: string[];
  last: keyof DriveClient;
}[] = [
  { name: "list", run: (f) => f.list([]), calls: [], last: "list" },
  { name: "open", run: (f) => f.open(["a.md"]), calls: ["readStream"], last: "readStream" },
  {
    name: "raw",
    run: (f) => f.raw(["a.md"]),
    calls: ["readStream", "readStream"],
    last: "readStream",
  },
  {
    name: "save",
    run: (f) => f.save(["a.md"], x, fileHash(a)),
    calls: ["read", "write"],
    last: "write",
  },
  { name: "upload", run: (f) => f.upload(["new.md"], x), calls: ["write"], last: "write" },
  { name: "new folder", run: (f) => f.mkdir(["new"]), calls: ["setAnchor"], last: "setAnchor" },
  { name: "delete", run: (f) => f.remove(["a.md"]), calls: ["remove"], last: "remove" },
  {
    name: "undo",
    run: (f, s) => f.undoRemove(["gone.md"], s.deletedAt),
    calls: ["restore"],
    last: "restore",
  },
];
const reads = ["list", "open", "raw"];

const driveCalls = [
  "stat",
  "list",
  "find",
  "read",
  "readStream",
  "write",
  "copy",
  "move",
  "remove",
  "removeFolder",
  "link",
  "unlink",
  "setAcl",
  "removeAcl",
  "setAnchor",
  "restore",
] as const;

/** The calls made to `drive` from now on, its limited clients' included, with the folders such a client is for. */
function recordCalls(drive: Fake) {
  const used: { method: string; path: unknown; folders?: readonly string[] }[] = [];
  const record = (client: DriveClient, folders?: readonly string[]) => {
    const methods = client as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const method of driveCalls) {
      const fn = methods[method] as (...a: unknown[]) => unknown;
      methods[method] = (...args) => {
        used.push({ method, path: args[0], ...(folders ? { folders } : {}) });
        return fn.apply(client, args);
      };
    }
    return client;
  };
  const { within } = drive;
  drive.within = function (this: DriveClient, folders) {
    return record(within.call(this, folders), folders);
  };
  record(drive);
  return used;
}

/** How `call` fails, with the drive's timeouts over. */
async function failure(call: Promise<unknown>): Promise<unknown> {
  const caught = call.then(
    () => "it worked",
    (e: unknown) => e,
  );
  await vi.advanceTimersByTimeAsync(TIMEOUT);
  return caught;
}

const contents = async (drive: Fake) => ({
  files: drive.files(),
  shared: await drive.list("/shared"),
});

describe.each([PROJECT, EVERYONE])("the files of %s", (root) => {
  describe.each(operations)("$name", ({ run, last }) => {
    test.each<[string, (drive: Fake) => Promise<unknown>]>([
      ["is elsewhere", (drive) => drive.move(root, AWAY)],
      ["is gone", (drive) => drive.removeFolder(root)],
      [
        "is another one with the same path",
        async (drive) => {
          await drive.move(root, AWAY);
          await drive.setAcl(root, []);
          await drive.write(`${root}/a.md`, a);
        },
      ],
      [
        "has a link to it at its place",
        async (drive) => {
          await drive.move(root, AWAY);
          await drive.link(root, AWAY);
        },
      ],
    ])("when the folder %s: unreachable, it is told, and nothing changes", async (_, leave) => {
      const s = await setup(root);
      await leave(s.drive);
      const before = await contents(s.drive);
      expect(await failure(run(s.files, s))).toMatchObject(UNREACHABLE);
      expect(s.away).toHaveBeenCalled();
      expect(await contents(s.drive)).toEqual(before);
    });

    test("when the folder's id isn't known yet: unreachable, it is told, and only the folder is looked up", async () => {
      const s = await setup(root);
      const used = recordCalls(s.drive);
      expect(await failure(run(s.filesWith(null), s))).toMatchObject(UNREACHABLE);
      expect(s.away).toHaveBeenCalled();
      expect(used.map(({ method, path }) => [method, path])).toEqual([["stat", root]]);
    });

    test("when the folder is blocked: that is the answer, also while it is elsewhere, and nothing changes", async () => {
      const s = await setup(root);
      s.state.blocked = true;
      await s.drive.move(root, AWAY);
      const before = await contents(s.drive);
      expect(await failure(run(s.files, s))).toMatchObject({
        status: 409,
        code: "files_blocked",
        message: needsRepair(root === EVERYONE ? "everyone" : "brownie"),
      });
      expect(s.away).not.toHaveBeenCalled();
      expect(await contents(s.drive)).toEqual(before);
    });

    test("when the drive doesn't answer: unreachable, and nothing changes", async () => {
      const s = await setup(root);
      const before = await contents(s.drive);
      const release = s.drive.holdAll();
      expect(await failure(run(s.files, s))).toMatchObject(UNREACHABLE);
      expect(s.away).not.toHaveBeenCalled();
      release();
      expect(await contents(s.drive)).toEqual(before);
    });

    test("when only its last call gets no answer: unreachable", async () => {
      const s = await setup(root);
      s.drive.hold(last);
      expect(await failure(run(s.files, s))).toMatchObject(UNREACHABLE);
      expect(s.away).not.toHaveBeenCalled();
    });
  });

  describe.each<[string, string[]]>([
    ["the folder itself", []],
    ["a folder in it", ["sub"]],
  ])("listing %s", (_, segments) => {
    const listed = [root, ...segments].join("/");

    test.each<[string, (drive: Fake) => Promise<unknown>]>([
      ["is moved", (drive) => drive.move(root, AWAY)],
      ["is removed", (drive) => drive.removeFolder(root)],
    ])(
      "a shared folder that %s as the listing is read is unreachable, never listed as empty",
      async (_, leave) => {
        const { drive, away, files } = await setup(root);
        await drive.write(`${root}/sub/b.md`, a);
        const { list } = drive;
        drive.list = async (p) => {
          await leave(drive);
          return list.call(drive, p);
        };
        expect(await failure(files.list(segments))).toMatchObject(UNREACHABLE);
        expect(away).toHaveBeenCalled();
      },
    );

    test("an empty folder at its place is listed as empty", async () => {
      const { drive, away, files } = await setup(root);
      await drive.setAnchor(`${root}/sub`, "on");
      await drive.remove(`${root}/a.md`);
      if (segments.length === 0) await drive.removeFolder(`${root}/sub`);
      expect((await drive.stat(listed))?.kind).toBe("dir");
      expect(await files.list(segments)).toMatchObject({ entries: [], total: 0 });
      expect(away).not.toHaveBeenCalled();
    });
  });

  test("a listing whose link gets no answer is unreachable, not a broken link", async () => {
    const { drive, files } = await setup(root);
    await drive.link(`${root}/l`, `${root}/a.md`);
    drive.hold("stat", `${root}/a.md`);
    expect(await failure(files.list([]))).toMatchObject(UNREACHABLE);
  });

  test("a file whose content breaks off while it is opened is unreachable", async () => {
    const { drive, files } = await setup(root);
    drive.readStream = async () => ({
      body: Readable.from(
        (async function* () {
          yield Buffer.from("");
          throw new TypeError("terminated");
        })(),
      ),
      size: 1,
      etag: "",
    });
    expect(await failure(files.open(["a.md"]))).toMatchObject(UNREACHABLE);
  });

  test("another error of the drive stays what it is", async () => {
    const { drive, files } = await setup(root);
    drive.write = async () => {
      throw new DriveError(500, "internal", "disk full");
    };
    expect(await failure(files.upload(["new.md"], x))).toMatchObject({
      status: 502,
      code: "drive_error",
      message: "disk full",
    });
  });

  test("a new folder keeps history, and no file is a generated one", async () => {
    const { drive, files } = await setup(root);
    await files.mkdir([".claude-config"]);
    expect(drive.anchor(`${root}/.claude-config`)).toBe("on");
    await files.save([".claude-config", "settings.json"], x, null);
    expect(await files.open([".claude-config", "settings.json"])).not.toHaveProperty("readOnly");
  });
});

describe.each([PROJECT, EVERYONE])("the files of %s with a limit on looks only", (root) => {
  /** `setup`, whose drive has no limit; what only looks goes through a client that has one. */
  async function limited() {
    const drive = createFakeDrive();
    const s = await setup(root, drive);
    const own = <T>(call: Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        setTimeout(() => reject(new DriveError(504, "timeout", "x")), TIMEOUT);
        call.then(resolve, reject);
      });
    const looker: DriveClient = {
      ...drive,
      stat: (p) => own(drive.stat(p)),
      list: (p) => own(drive.list(p)),
    };
    const { id } = await drive.setAcl(root, []);
    const files = new DriveFiles(
      drive,
      { kind: "shared", path: root, folderId: id, blocked: () => false, away: s.away },
      drive,
      looker,
    );
    return { ...s, files };
  }

  test.each(["stat", "list"] as const)(
    "a %s of the folder that never gets an answer is unreachable, and nobody is told that it is away",
    async (look) => {
      const { drive, away, files } = await limited();
      drive.hold(look, root);
      expect(await failure(files.list([]))).toMatchObject(UNREACHABLE);
      expect(away).not.toHaveBeenCalled();
    },
  );

  test.each(operations.filter((o) => o.name !== "list"))(
    "$name takes as long as the drive needs",
    async ({ run, last }) => {
      const s = await limited();
      const release = s.drive.hold(last);
      const done = vi.fn();
      const running = run(s.files, s).then(done);
      await vi.advanceTimersByTimeAsync(TIMEOUT * 6);
      expect(s.drive.waiting(last)).toBe(1);
      expect(done).not.toHaveBeenCalled();
      release();
      await running;
    },
  );

  test.each<[string, (files: DriveFiles) => Promise<unknown>]>([
    ["a save", (f) => f.save(["a.md"], Buffer.from("four"), fileHash(a))],
    ["an upload", (f) => f.upload(["new.md"], Buffer.from("four"))],
    [
      "a streamed upload",
      (f) => f.upload(["new.md"], Readable.from([Buffer.from("fo"), Buffer.from("ur")])),
    ],
  ])(
    "%s that worked is answered as one, though the look after it gets no answer",
    async (_, run) => {
      const { drive, files } = await limited();
      const { write } = drive;
      drive.write = async (...args) => {
        const out = await write(...args);
        drive.hold("stat");
        return out;
      };
      const saved = run(files);
      await vi.advanceTimersByTimeAsync(TIMEOUT);
      expect(await saved).toMatchObject({ size: 4, modifiedAt: expect.stringMatching(/^2/) });
    },
  );
});

describe.each([PROJECT, EVERYONE])("an undo in %s while its folder is elsewhere", (root) => {
  /** The folder is moved away, and looking into that ends only when `lookedInto` is called. */
  async function elsewhere() {
    const s = await setup(root);
    await s.drive.move(root, AWAY);
    let lookedInto = () => {};
    s.away.mockReturnValue(
      new Promise<void>((resolve) => {
        lookedInto = resolve;
      }),
    );
    const asked = s.files.undoRemove(["gone.md"], s.deletedAt).catch((e: unknown) => e);
    await vi.waitFor(() => expect(s.away).toHaveBeenCalled());
    return { ...s, asked, lookedInto };
  }

  test("is told that it needs repair when that is found within 10 s of waiting", async () => {
    const { state, asked, lookedInto } = await elsewhere();
    state.blocked = true;
    lookedInto();
    expect(await asked).toMatchObject({ status: 409, code: "files_blocked" });
    expect(vi.getTimerCount()).toBe(0);
  });

  test("is told that it needs repair when that is known by the time the wait ends", async () => {
    const { state, asked } = await elsewhere();
    state.blocked = true;
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(await asked).toMatchObject({ status: 409, code: "files_blocked" });
  });
});

describe.each([PROJECT, EVERYONE])("the files of %s after a change", (root) => {
  test.each<[string, (files: DriveFiles) => Promise<unknown>]>([
    ["a save", (f) => f.save(["a.md"], Buffer.from("four"), fileHash(a))],
    ["an upload", (f) => f.upload(["new.md"], Buffer.from("four"))],
  ])("%s that worked is answered as one, though the look after it is refused", async (_, run) => {
    const { drive, files } = await setup(root);
    const { write } = drive;
    drive.write = async (...args) => {
      const out = await write(...args);
      drive.stat = async () => {
        throw new DriveError(500, "internal", "x");
      };
      return out;
    };
    expect(await run(files)).toMatchObject({ size: 4, modifiedAt: expect.stringMatching(/^2/) });
  });
});

test.each([
  ["an agent's folder", AGENT],
  ["Everyone", EVERYONE],
  ["another project", projectFolder("other")],
])("a project's link to %s is refused for reads and changes", async (_, to) => {
  const { drive, files } = await setup(PROJECT);
  await drive.write(`${to}/plan.md`, a);
  await drive.link(`${PROJECT}/dir`, to);
  await drive.link(`${PROJECT}/file`, `${to}/plan.md`);
  for (const call of [
    () => files.list(["dir"]),
    () => files.open(["file"]),
    () => files.raw(["dir", "plan.md"]),
    () => files.save(["file"], x, fileHash(a)),
    () => files.upload(["dir", "new.md"], x),
    () => files.mkdir(["dir", "new"]),
    () => files.remove(["dir", "plan.md"]),
    () => files.undoRemove(["dir", "gone.md"], new Date()),
  ])
    await expect(call()).rejects.toMatchObject({ status: 403, code: "link_outside" });
  expect((await drive.list(to)).map((e) => e.name)).toEqual(["plan.md"]);
  expect((await drive.read(`${to}/plan.md`))?.body).toEqual(a);
  // The row of a refused link names its target, unless that is in a project.
  const row = (await files.list([])).entries.find((e) => e.name === "dir");
  expect(row?.linkTarget).toBe(to === projectFolder("other") ? undefined : to);
});

describe.each([AGENT, PROJECT, EVERYONE])("the drive's token in %s", (root) => {
  test.each(operations)("$name uses one for the folders it needs", async ({ name, run, calls }) => {
    const s = await setup(root);
    const id = (await s.drive.stat(root))?.id ?? null;
    const used = recordCalls(s.drive);
    await run(s.filesWith(id), s);
    const folders = root === AGENT && reads.includes(name) ? [root, EVERYONE] : [root];
    // A limited client's call also reaches the drive itself, which is recorded without folders.
    const limited = used.flatMap((c) => (c.folders ? [[c.method, c.folders]] : []));
    expect(limited).toEqual(calls.map((method) => [method, folders]));
  });

  test.each(operations.filter((o) => o.name !== "list"))(
    "$name that the drive refuses as outside those folders is link_outside",
    async ({ run, last }) => {
      const s = await setup(root);
      s.drive[last] = (async () => {
        throw new DriveError(403, "outside_folder", "x", { folders: [root] });
      }) as never;
      expect(await failure(run(s.files, s))).toMatchObject({
        status: 403,
        code: "link_outside",
        message: "This link leads outside these files.",
      });
    },
  );
});
