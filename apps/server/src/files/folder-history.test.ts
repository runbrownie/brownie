import {
  type DeletedFiles,
  joinDeleted,
  MAX_TEXT_BYTES,
  needsRepair,
  type Restored,
} from "@brownie/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { subjectOf } from "../drive/tokens.ts";
import { FolderHistory } from "./folder-history.ts";

const TIMEOUT = 10_000;
const OTHER = projectFolder("other");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const REFS = new Map([
  ["person-1", "ref-person"],
  ["person-2", "ref-second"],
  ["agent-1", "ref-agent"],
]);
const NOT_KEPT = {
  status: 404,
  code: "version_not_found",
  message: "That version isn't kept any more.",
};
const NOTHING = {
  status: 404,
  code: "nothing_deleted",
  message: "It was already restored, or it isn't kept any more.",
};
const CHANGED = {
  status: 409,
  code: "version_conflict",
  message: "Couldn't restore that version. The file was changed meanwhile. Try again.",
};
const KEEPS_CHANGING = {
  status: 409,
  code: "version_conflict",
  message: "Couldn't restore that file. Something at its place keeps changing. Try again.",
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime("2026-12-28T10:00:10.000Z");
});
afterEach(() => {
  vi.useRealTimers();
});

/** `prepare` gets the drive before the history does. `logRows`: the most rows of the log for one answer. */
async function setup(
  root: string,
  prepare: (drive: DriveClient) => void = () => {},
  logRows?: number,
) {
  const drive = createFakeDrive({ timeoutMs: TIMEOUT });
  prepare(drive);
  const { id } = await drive.setAcl(root, []);
  for (const folder of [root, OTHER]) await drive.setAnchor(folder, "on");
  const state = { blocked: false };
  const away = vi.fn(async () => {});
  const log = { warn: vi.fn() };
  /** The history of the folder that has this id. */
  const historyOf = (folderId: string) =>
    new FolderHistory({
      drive,
      root: { kind: "shared", path: root, folderId, blocked: () => state.blocked, away },
      writer: drive.as("person-1"),
      looker: drive,
      log,
      refs: async (ids) => new Map([...REFS].filter(([principal]) => ids.includes(principal))),
      logRows,
    });
  const history = historyOf(id);
  /** A save, in a minute of its own: it is never merged into the one before. */
  const save = async (path: string, body: string | Buffer, by?: string) => {
    vi.advanceTimersByTime(60_000);
    const as = by === undefined ? drive : drive.as(by);
    await as.write(path.startsWith("/") ? path : `${root}/${path}`, Buffer.from(body));
  };
  const at = (path: string) => (path.startsWith("/") ? path : `${root}/${path}`);
  const move = (from: string, to: string) => drive.move(at(from), at(to));
  const list = (path: string) => history.versions(path.split("/"));
  const ids = async (path: string) => (await list(path)).map((v) => v.id);
  const open = async (path: string, version: number) => {
    const { view } = await history.openVersion(path.split("/"), version);
    return view.kind === "text" ? view.content : view;
  };
  /** What each listed version holds, newest first. */
  const contents = async (path: string) => {
    const out: unknown[] = [];
    for (const id of await ids(path)) out.push(await open(path, id));
    return out;
  };
  const restore = (path: string, version: number) =>
    history.restoreVersion(path.split("/"), version);
  const now = async (path: string) => (await drive.read(at(path)))?.body.toString();
  /** The version is neither opened, downloaded nor restored, and the file stays as it is. */
  const refusedAll = async (path: string, version: number) => {
    const before = await now(path);
    const segments = path.split("/");
    await expect(history.openVersion(segments, version)).rejects.toMatchObject(NOT_KEPT);
    await expect(history.rawVersion(segments, version)).rejects.toMatchObject(NOT_KEPT);
    await expect(restore(path, version)).rejects.toMatchObject(NOT_KEPT);
    expect(await now(path)).toBe(before);
  };
  /** The ids of all the versions the drive has of the file, newest first. */
  const kept = async (path: string) => ((await drive.versions(at(path))) ?? []).map((v) => v.id);
  return {
    drive,
    state,
    away,
    log,
    history,
    historyOf,
    save,
    move,
    list,
    ids,
    open,
    contents,
    restore,
    now,
    refusedAll,
    kept,
    at,
  };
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

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("a file's versions in %s", (_, root) => {
  test("are newest first, with who made each, when, and its size", async () => {
    const { save, list } = await setup(root);
    await save("a.md", "1", "person-1");
    await save("a.md", "22", subjectOf("agent-1", 1));
    await save("a.md", "333", subjectOf("agent-1", 12));
    await save("a.md", "4444");
    await save("a.md", "", subjectOf("deleted-agent", 1));
    const found = await list("a.md");
    expect(found.map(({ by, size, at, restoredFrom }) => [by, size, at, restoredFrom])).toEqual([
      ["unknown", 0, "2026-12-28T10:05:10.000Z", null],
      ["brownie", 4, "2026-12-28T10:04:10.000Z", null],
      [{ ref: "ref-agent" }, 3, "2026-12-28T10:03:10.000Z", null],
      [{ ref: "ref-agent" }, 2, "2026-12-28T10:02:10.000Z", null],
      [{ ref: "ref-person" }, 1, "2026-12-28T10:01:10.000Z", null],
    ]);
  });

  test("follow it through a rename and moves in the folder, which add none; each opens and restores", async () => {
    const { save, move, contents, ids, restore, now } = await setup(root);
    await save("a.md", "one");
    await save("a.md", "two");
    await move("a.md", "b.md");
    await save("b.md", "three");
    await move("b.md", "sub/b.md");
    await save("sub/b.md", "four");
    await move("sub", "sub2");
    const file = "sub2/b.md";
    expect(await contents(file)).toEqual(["four", "three", "two", "one"]);
    const all = await ids(file);
    for (const [i, body] of [
      [3, "one"],
      [2, "two"],
      [1, "three"],
    ] as const) {
      await restore(file, all[i] as number);
      expect(await now(file)).toBe(body);
    }
  });

  test("stay when a program saves by renaming a new file over it", async () => {
    const { drive, save, contents, at } = await setup(root);
    await save("a.md", "one");
    vi.advanceTimersByTime(60_000);
    drive.saveByRename(at("a.md"), Buffer.from("two"), { by: "person-1" });
    expect(await contents("a.md")).toEqual(["two", "one"]);
  });

  test("are only those from while it was in this folder", async () => {
    const { save, move, contents, list, kept, open, restore, now } = await setup(root);
    const own = `${OTHER}/m.md`;
    await save(own, "one");
    await save(own, "two");
    await move(own, "m.md");
    expect(await contents("m.md")).toEqual(["two"]);
    await save("m.md", "three");
    expect(await contents("m.md")).toEqual(["three", "two"]);
    const listed = (await list("m.md")).map((v) => v.id);
    const others = (await kept("m.md")).filter((id) => !listed.includes(id));
    expect(others).toHaveLength(2);
    for (const id of others) {
      await expect(open("m.md", id)).rejects.toMatchObject(NOT_KEPT);
      await expect(restore("m.md", id)).rejects.toMatchObject(NOT_KEPT);
    }
    expect(await now("m.md")).toBe("three");
  });

  test.each([[false], [true]])(
    "the newest entry is always the file as it is (saved again: %s)",
    async (again) => {
      const { save, move, contents, restore, ids, now } = await setup(root);
      await save("a.md", "one");
      await move("a.md", `${OTHER}/a.md`);
      await save(`${OTHER}/a.md`, "two");
      await save(`${OTHER}/a.md`, "three");
      await move(`${OTHER}/a.md`, "a.md");
      if (again) await save("a.md", "four");
      const present = again ? ["four"] : [];
      expect(await contents("a.md")).toEqual([...present, "three", "one"]);
      const all = await ids("a.md");
      const { before } = await restore("a.md", all.at(-1) as number);
      expect(before).toBe(all[0]);
      await restore("a.md", before);
      expect(await now("a.md")).toBe(again ? "four" : "three");
    },
  );

  test("the newest entry is the file as it is, also when the version before it isn't kept", async () => {
    const { drive, save, move, contents } = await setup(root);
    await save("a.md", "one");
    await move("a.md", `${OTHER}/a.md`);
    await save(`${OTHER}/a.md`, "three");
    await move(`${OTHER}/a.md`, "a.md");
    await drive.purge(OTHER);
    expect(await contents("a.md")).toEqual(["three", "one"]);
  });

  test("the newest entry is the file as it is, also after changes in a folder without history", async () => {
    const { save, move, contents, ids, restore, now } = await setup(root);
    const own = "/agents/ada/a.md";
    await save("a.md", "one");
    await move("a.md", own);
    await save(own, "three");
    await move(own, "a.md");
    expect(await contents("a.md")).toEqual(["three", "one"]);
    const { before } = await restore("a.md", (await ids("a.md"))[1] as number);
    expect(await now("a.md")).toBe("one");
    await restore("a.md", before);
    expect(await now("a.md")).toBe("three");
  });

  test("have what the file was before its folder's history was turned on", async () => {
    const { drive, save, list, contents, restore, now } = await setup(root);
    await drive.setAnchor(root, "off");
    await save("a.md", "before", "person-2");
    await drive.setAnchor(root, "on");
    await save("a.md", "after");
    expect(await contents("a.md")).toEqual(["after", "before"]);
    const [, first] = await list("a.md");
    expect(first).toMatchObject({ by: { ref: "ref-second" }, at: "2026-12-28T10:01:10.000Z" });
    await restore("a.md", first?.id as number);
    expect(await now("a.md")).toBe("before");
  });

  test("leave out its delete when it was restored, and say what the restore brought back", async () => {
    const { drive, save, list, at, contents } = await setup(root);
    await save("a.md", "one");
    await save("a.md", "two");
    await drive.remove(at("a.md"));
    const deleted = (await drive.changes(at("a.md"), { op: "delete" })).changes[0]?.id as number;
    vi.advanceTimersByTime(60_000);
    await drive.restore(at("a.md"), deleted - 1);
    await save("a.md", "three");
    expect(await contents("a.md")).toEqual(["three", "two", "two", "one"]);
    const [saved, restored, second] = await list("a.md");
    expect(restored?.restoredFrom).toBe(second?.at);
    expect(saved?.restoredFrom).toBeNull();
  });

  test("say what each restore brought back, also after a rename since", async () => {
    const { save, move, ids, restore, list } = await setup(root);
    await save("a.md", "one");
    await save("a.md", "two");
    const [second, first] = (await ids("a.md")) as [number, number];
    vi.advanceTimersByTime(60_000);
    await restore("a.md", first);
    await move("a.md", "b.md");
    vi.advanceTimersByTime(60_000);
    await restore("b.md", second);
    const found = await list("b.md");
    expect(found.map((v) => v.restoredFrom)).toEqual([found[2]?.at, found[3]?.at, null, null]);
  });

  test("don't say when a version was made that isn't listed", async () => {
    const { drive, save, move, list, kept, at } = await setup(root);
    await save(`${OTHER}/a.md`, "one");
    await save(`${OTHER}/a.md`, "two");
    await move(`${OTHER}/a.md`, "a.md");
    const oldest = (await kept("a.md")).at(-1) as number;
    await drive.restore(`${OTHER}/a.md`, oldest, { to: at("a.md"), overwrite: true });
    expect((await list("a.md")).map((v) => v.restoredFrom)).toEqual([null, null]);
  });

  test("from up to the folder's newest purge aren't listed, opened or restored", async () => {
    const { drive, history, save, contents, kept, open, restore, now, at } = await setup(root);
    expect(await history.cutoff()).toBe(0);
    await save("a.md", "one");
    await save("a.md", "two");
    // A purge leaves the present version: what stands before the newest purge is hidden all the same.
    await drive.purge(root);
    await drive.purge(`${root}/elsewhere`);
    const [old] = await kept("a.md");
    expect(await history.cutoff()).toBeGreaterThan(old as number);
    expect(await contents("a.md")).toEqual([]);
    await save("a.md", "three");
    await save("a.md", "four");
    expect(await contents("a.md")).toEqual(["four", "three"]);
    expect(await kept("a.md")).toContain(old);
    await expect(open("a.md", old as number)).rejects.toMatchObject(NOT_KEPT);
    await expect(history.rawVersion(["a.md"], old as number)).rejects.toMatchObject(NOT_KEPT);
    await expect(restore("a.md", old as number)).rejects.toMatchObject(NOT_KEPT);
    expect(await drive.read(at("a.md"), { at: old })).toBeDefined();
    expect(await now("a.md")).toBe("four");
  });

  test("the newest purge counts, whatever the pages of the log hold", async () => {
    const { drive, history } = await setup(root);
    const row = (id: number, path: string) => ({
      id,
      op: "purge",
      operation: "o",
      fileId: "",
      path,
      oldPath: null,
      actor: "brownie",
      at: new Date().toISOString(),
      hash: null,
      restoredFrom: null,
    });
    drive.changes = async (_path, { cursor } = {}) =>
      cursor === undefined
        ? { changes: [], next: 50 }
        : { changes: [row(40, root), row(30, root)] };
    expect(await history.cutoff()).toBe(40);
  });

  test("an id of another file, of a rename or of nothing isn't opened or restored", async () => {
    const { save, move, ids, kept, open, restore, now } = await setup(root);
    await save("a.md", "a");
    await move("a.md", "a2.md");
    await save("b.md", "b1");
    await save("b.md", "b2");
    const [renamed] = await kept("a2.md");
    for (const id of [(await ids("b.md"))[1], renamed, 999_999] as number[]) {
      await expect(open("a2.md", id)).rejects.toMatchObject(NOT_KEPT);
      await expect(restore("a2.md", id)).rejects.toMatchObject(NOT_KEPT);
    }
    expect(await now("a2.md")).toBe("a");
  });

  test("from inside the folder Brownie keeps aren't listed, opened or restored", async () => {
    const { save, move, contents, kept, refusedAll } = await setup(root);
    await save(`${guardOf(root)}/x.md`, "one");
    await save(`${guardOf(root)}/x.md`, "two");
    await move(`${guardOf(root)}/x.md`, "x.md");
    await save("x.md", "three");
    expect(await contents("x.md")).toEqual(["three", "two"]);
    for (const id of (await kept("x.md")).slice(2)) await refusedAll("x.md", id);
  });

  test("from while its path was a credential's aren't listed, opened or restored", async () => {
    const { save, move, contents, kept, refusedAll } = await setup(root);
    await save(".codex-home/auth.json", "secret");
    await save(".codex-home/auth.json", "{}");
    await move(".codex-home/auth.json", "x.json");
    expect(await contents("x.json")).toEqual(["{}"]);
    for (const id of (await kept("x.json")).slice(1)) await refusedAll("x.json", id);
  });

  test("open as the file itself does: text, an image, empty, too large and a download", async () => {
    const { history, save, list } = await setup(root);
    const large = Buffer.alloc(MAX_TEXT_BYTES + 1, "a");
    const bodies = ["# text", PNG, "", large, Buffer.from([0, 1, 2, 255])];
    for (const body of bodies) await save("a.md", body);
    await save("a.md", "now");
    const found = (await list("a.md")).slice(1).reverse();
    const opened = await Promise.all(found.map((v) => history.openVersion(["a.md"], v.id)));
    expect(opened.map((o) => o.view)).toEqual([
      { kind: "text", content: "# text", hash: expect.any(String) },
      { kind: "image", mime: "image/png", width: 1, height: 1 },
      { kind: "text", content: "", hash: expect.any(String) },
      { kind: "file", tooLarge: true },
      { kind: "file", tooLarge: false },
    ]);
    expect(opened.map((o) => o.size)).toEqual(bodies.map((b) => b.length));
    expect(opened.map((o) => o.modifiedAt)).toEqual(found.map((v) => v.at));

    const raw = await Promise.all(found.map((v) => history.rawVersion(["a.md"], v.id)));
    expect(raw.map((r) => [r.name, r.size, r.image])).toEqual(
      bodies.map((b) => ["a.md", b.length, b === PNG ? "image/png" : undefined]),
    );
    const chunks: Buffer[] = [];
    for await (const c of raw[1]?.stream ?? []) chunks.push(Buffer.from(c));
    expect(Buffer.concat(chunks)).toEqual(PNG);
    expect(raw[2]?.stream).toBeUndefined();
  });

  test("a link in the folder has those of its file, and they open and restore as there", async () => {
    const { drive, history, save, contents, ids, restore, now, at } = await setup(root);
    await save("a.md", "one");
    await save("a.md", "two");
    await drive.link(at("l.md"), at("a.md"));
    expect(await contents("l.md")).toEqual(["two", "one"]);
    const [, first] = (await ids("l.md")) as [number, number];
    expect(await history.openVersion(["l.md"], first)).toMatchObject({
      path: "l.md",
      linkTarget: at("a.md"),
    });
    await restore("l.md", first);
    expect(await now("a.md")).toBe("one");
    expect((await drive.stat(at("l.md")))?.kind).toBe("link");
  });

  test.each<[string, string[], object]>([
    ["a link that leads outside", ["out.md"], { status: 403, code: "link_outside" }],
    [
      "a file below a link that leads outside",
      ["out", "o.md"],
      { status: 403, code: "link_outside" },
    ],
    ["a folder", ["sub"], { status: 422, code: "not_a_file" }],
    ["the folder itself", [], { status: 422, code: "not_a_file" }],
    ["a missing path", ["nope.md"], { status: 404, code: "path_not_found" }],
  ])("%s has none", async (_, path, refused) => {
    const { drive, history, save, at, kept, now } = await setup(root);
    await save("sub/a.md", "a");
    await save(`${OTHER}/o.md`, "one");
    await save(`${OTHER}/o.md`, "two");
    await drive.link(at("out.md"), `${OTHER}/o.md`);
    await drive.link(at("out"), OTHER);
    const id = (await kept(`${OTHER}/o.md`))[1] as number;
    for (const call of [
      () => history.versions(path),
      () => history.openVersion(path, id),
      () => history.rawVersion(path, id),
      () => history.restoreVersion(path, id),
    ])
      await expect(call()).rejects.toMatchObject(refused);
    expect(await now(`${OTHER}/o.md`)).toBe("two");
  });

  test("content is read and restored with a token for this folder only", async () => {
    const calls: string[] = [];
    const limited: string[] = [];
    const { history, save, ids } = await setup(root, (drive) => {
      const { within } = drive;
      for (const method of ["readStream", "restore"] as const) {
        const call = drive[method] as (...args: unknown[]) => Promise<never>;
        drive[method] = (...args: unknown[]) => {
          calls.push(method);
          return call(...args);
        };
      }
      drive.within = function (folders) {
        const client = within.call(this, folders);
        for (const method of ["readStream", "restore"] as const) {
          const call = client[method] as (...args: unknown[]) => Promise<never>;
          client[method] = (...args: unknown[]) => {
            limited.push(`${method} ${folders}`);
            return call(...args);
          };
        }
        return client;
      };
    });
    await save("a.md", "one");
    await save("a.md", "two");
    const first = (await ids("a.md"))[1] as number;
    await history.openVersion(["a.md"], first);
    await history.rawVersion(["a.md"], first);
    await history.restoreVersion(["a.md"], first);
    expect(new Set(calls)).toEqual(new Set(["readStream", "restore"]));
    expect(limited).toEqual(calls.map((method) => `${method} ${root}`));
  });

  type Setup = Awaited<ReturnType<typeof setup>>;
  /** Each makes a file with "one" and "two" from an old path, and answers where it is now and what takes that path. */
  const OLD_PATHS: [string, (s: Setup) => Promise<{ file: string; link: () => Promise<void> }>][] =
    [
      [
        "by its last name",
        async ({ drive, save, move, at }) => {
          await save("other.md", "other");
          for (const body of ["one", "two"]) await save("l.md", body);
          await move("l.md", "m.md");
          return { file: "m.md", link: () => drive.link(at("l.md"), at("other.md")) };
        },
      ],
      [
        "by a folder above it",
        async ({ drive, save, move, at }) => {
          await save("v2/sub/a.md", "other");
          for (const body of ["one", "two"]) await save("current/sub/a.md", body);
          await move("current", "v1");
          return { file: "v1/sub/a.md", link: () => drive.link(at("current"), at("v2")) };
        },
      ],
      [
        "by a credential's path",
        async ({ drive, save, move, at }) => {
          await save(".codex-home/auth.json", "secret");
          for (const body of ["one", "two"]) await save("l.json", body);
          await move("l.json", "m.json");
          return {
            file: "m.json",
            link: () => drive.link(at("l.json"), at(".codex-home/auth.json")),
          };
        },
      ],
    ];

  test.each(OLD_PATHS)(
    "a version from an old path that isn't the file's own any more, %s, isn't opened or restored",
    async (_, make) => {
      const s = await setup(root);
      const { file, link } = await make(s);
      const [, first] = (await s.ids(file)) as [number, number];
      expect(await s.open(file, first)).toBe("one");
      await link();
      const calls = [vi.spyOn(s.drive, "readStream"), vi.spyOn(s.drive, "restore")];
      await s.refusedAll(file, first);
      for (const call of calls) expect(call).not.toHaveBeenCalled();
    },
  );

  test("Undo of a restore is refused from an old path that isn't the file's own any more", async () => {
    const { drive, save, move, ids, restore, refusedAll, now, at } = await setup(root);
    await save("other.md", "other");
    await save("l.md", "one");
    await save("l.md", "two");
    const { before } = await restore("l.md", (await ids("l.md"))[1] as number);
    await move("l.md", "m.md");
    await drive.link(at("l.md"), at("other.md"));
    await refusedAll("m.md", before);
    expect(await now("m.md")).toBe("one");
  });

  test.each(OLD_PATHS)(
    "a version isn't opened from an old path that isn't the file's own any more, %s, just before the read",
    async (_, make) => {
      const s = await setup(root);
      const { file, link } = await make(s);
      const first = (await s.ids(file))[1] as number;
      const { readStream } = s.drive;
      s.drive.readStream = async (...args) => {
        s.drive.readStream = readStream;
        await link();
        return readStream(...args);
      };
      await expect(s.open(file, first)).rejects.toMatchObject(NOT_KEPT);
    },
  );

  test.each(OLD_PATHS)(
    "a version isn't restored from an old path that isn't the file's own any more, %s, just before the restore",
    async (_, make) => {
      const s = await setup(root);
      const { file, link } = await make(s);
      const first = (await s.ids(file))[1] as number;
      const restore = s.drive.restore;
      s.drive.restore = async (...args) => {
        s.drive.restore = restore;
        await link();
        return restore(...args);
      };
      await expect(s.restore(file, first)).rejects.toMatchObject(NOT_KEPT);
      expect(await s.now(file)).toBe("two");
      expect(s.log.warn).toHaveBeenCalledOnce();
    },
  );

  test("a version whose old path is in what is a file now isn't kept, and one whose old path is a folder now opens", async () => {
    const { save, move, ids, open, refusedAll } = await setup(root);
    await save("d/a.md", "one");
    await save("d/a.md", "two");
    await move("d", "d2");
    await save("d", "a file");
    await refusedAll("d2/a.md", (await ids("d2/a.md"))[1] as number);

    await save("n", "one");
    await move("n", "n2");
    await save("n/in.md", "in");
    expect(await open("n2", (await ids("n2"))[0] as number)).toBe("one");
  });
});

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("restoring a version in %s", (_, root) => {
  const file = "a.md";
  const three = async () => {
    const s = await setup(root);
    for (const body of ["one", "two", "three"]) await s.save(file, body, "person-2");
    const [third, second, first] = (await s.ids(file)) as [number, number, number];
    return { ...s, first, second, third };
  };

  test("adds a version by the person, and restoring `before` undoes it", async () => {
    const { drive, restore, contents, list, now, first, third, at } = await three();
    const { id } = (await drive.stat(at(file))) ?? {};
    vi.advanceTimersByTime(60_000);
    expect(await restore(file, first)).toEqual({ before: third });
    expect(await contents(file)).toEqual(["one", "three", "two", "one"]);
    expect((await list(file))[0]).toMatchObject({ by: { ref: "ref-person" } });
    expect((await drive.stat(at(file)))?.id).toBe(id);
    await restore(file, third);
    expect(await now(file)).toBe("three");
  });

  test("of the content the file has now, and its undo, both succeed and change nothing", async () => {
    const { drive, save, restore, list, now, third, at } = await three();
    await save(file, "one");
    const before = await list(file);
    const same = before[0]?.id as number;
    const { etag } = (await drive.stat(at(file))) ?? {};
    const call = vi.spyOn(drive, "restore");
    const first = before.at(-1)?.id as number;
    for (const id of [first, same]) {
      expect(await restore(file, id)).toEqual({ before: same });
      expect(await restore(file, same)).toEqual({ before: same });
    }
    expect(call).not.toHaveBeenCalled();
    expect(await list(file)).toEqual(before);
    expect((await drive.stat(at(file)))?.etag).toBe(etag);
    await restore(file, third);
    expect(await now(file)).toBe("three");
  });

  test("a version is restored when the drive has no hash to compare it with", async () => {
    const { drive, restore, now, first, third } = await three();
    const { stat, versions } = drive;
    drive.stat = async (...args) => {
      const entry = await stat(...args);
      return entry && { ...entry, hash: null };
    };
    drive.versions = async (path) => (await versions(path))?.map((v) => ({ ...v, hash: null }));
    expect(await restore(file, first)).toEqual({ before: third });
    expect(await now(file)).toBe("one");
  });

  /** Runs `change` before each of the next `times` restores reaches the drive. */
  const meanwhile = (
    drive: DriveClient,
    times: number,
    change: (n: number) => Promise<unknown>,
  ) => {
    const { restore } = drive;
    let n = 0;
    drive.restore = async (...args) => {
      if (n < times) await change(++n);
      return restore.apply(drive, args);
    };
    return () => n;
  };

  test("a save that lands between the look and the restore is what undo brings back", async () => {
    const { drive, save, restore, now, first } = await three();
    meanwhile(drive, 1, () => save(file, "meanwhile", "person-1"));
    const { before } = await restore(file, first);
    expect(await now(file)).toBe("one");
    await restore(file, before);
    expect(await now(file)).toBe("meanwhile");
  });

  test("a save that is merged into the present version meanwhile is what undo brings back", async () => {
    const { drive, restore, now, first, third, at } = await three();
    meanwhile(drive, 1, () => drive.as("person-2").write(at(file), Buffer.from("merged")));
    const { before } = await restore(file, first);
    expect(before).toBe(third);
    await restore(file, before);
    expect(await now(file)).toBe("merged");
  });

  test("a save that lands while its versions are read is what undo brings back", async () => {
    const { drive, save, restore, now, first } = await three();
    const { versions } = drive;
    drive.versions = async (path) => {
      drive.versions = versions;
      await save(file, "meanwhile", "person-1");
      return versions.call(drive, path);
    };
    const { before } = await restore(file, first);
    expect(await now(file)).toBe("one");
    await restore(file, before);
    expect(await now(file)).toBe("meanwhile");
  });

  test("a save that lands after the look, over the content that is wanted, is what undo brings back", async () => {
    const { drive, save, restore, now, third } = await three();
    const { versions } = drive;
    drive.versions = async (path) => {
      drive.versions = versions;
      await save(file, "meanwhile", "person-1");
      return versions.call(drive, path);
    };
    const { before } = await restore(file, third);
    expect(await now(file)).toBe("three");
    await restore(file, before);
    expect(await now(file)).toBe("meanwhile");
  });

  test("a save that lands right after the restore stays", async () => {
    const { drive, save, restore, now, log, first, third } = await three();
    const original = drive.restore;
    drive.restore = async (...args) => {
      await original(...args);
      await save(file, "later", "person-1");
    };
    expect(await restore(file, first)).toEqual({ before: third });
    expect(await now(file)).toBe("later");
    expect(log.warn).not.toHaveBeenCalled();
  });

  test("it works at the third look, and is refused after three saves meanwhile", async () => {
    const s = await three();
    meanwhile(s.drive, 2, (n) => s.save(file, `save ${n}`));
    await s.restore(file, s.first);
    expect(await s.now(file)).toBe("one");

    const other = await three();
    const saves = meanwhile(other.drive, 10, (n) => other.save(file, `save ${n}`));
    await expect(other.restore(file, other.first)).rejects.toMatchObject(CHANGED);
    expect(saves()).toBe(3);
    expect(await other.now(file)).toBe("save 3");
  });

  test("a file deleted meanwhile stays deleted", async () => {
    const { drive, restore, first, at } = await three();
    meanwhile(drive, 1, () => drive.remove(at(file)));
    await expect(restore(file, first)).rejects.toMatchObject({ code: "path_not_found" });
    expect(await drive.stat(at(file))).toBeUndefined();
  });

  test("a version the drive has let go meanwhile isn't kept any more", async () => {
    const { drive, restore, now, first, at } = await three();
    meanwhile(drive, 1, () => drive.purge(at(file)));
    await expect(restore(file, first)).rejects.toMatchObject(NOT_KEPT);
    expect(await now(file)).toBe("three");
  });
});

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("the deleted files of %s", (_, root) => {
  const made = async (paths: string[], o: { logRows?: number } = {}) => {
    const s = await setup(root, undefined, o.logRows);
    for (const path of paths) await s.save(path, `content of ${path}`);
    const remove = async (path: string, by?: string) => {
      vi.advanceTimersByTime(60_000);
      const { drive } = s;
      const as = by === undefined ? drive : drive.as(by);
      const { kind } = (await drive.stat(s.at(path))) ?? {};
      await (kind === "dir" ? as.removeFolder(s.at(path)) : as.remove(s.at(path)));
    };
    return { ...s, remove };
  };
  const rows = (found: DeletedFiles) =>
    found.entries.map((e) => [e.path, e.kind, e.files] as const);
  /** Every answer, from the newest to the last. */
  const answers = async (history: FolderHistory) => {
    const out = [await history.deleted()];
    for (let next = out[0]?.next; next !== undefined; next = out.at(-1)?.next)
      out.push(await history.deleted(Number(next)));
    return out;
  };

  test("are newest first, with who deleted each and when", async () => {
    const { drive, history, remove, at } = await made(["a.md", "sub/b.md", "sub/stays.md", "c.md"]);
    await remove("a.md", "person-2");
    await remove("sub/b.md", subjectOf("agent-1", 3));
    await remove("c.md", "deleted-person");
    const file = { kind: "file", files: 1, id: expect.any(Number) };
    const found = await history.deleted();
    for (const e of found.entries)
      expect(e).toMatchObject({ id: await drive.lastChangeId(at(e.path)) });
    expect(found).toEqual({
      entries: [
        { ...file, path: "c.md", at: "2026-12-28T10:07:10.000Z", by: "unknown" },
        { ...file, path: "sub/b.md", at: "2026-12-28T10:06:10.000Z", by: { ref: "ref-agent" } },
        { ...file, path: "a.md", at: "2026-12-28T10:05:10.000Z", by: { ref: "ref-second" } },
      ],
      since: "2026-11-28T10:07:10.000Z",
    });
  });

  test("in a missing folder are one row for the highest one, with the newest delete's time and name", async () => {
    const { history, remove } = await made([
      "d/a.md",
      "d/sub/b.md",
      "d/sub/deep/c.md",
      "keep/gone/e.md",
      "keep/f.md",
    ]);
    await remove("d/sub/b.md", "person-1");
    await remove("keep/gone", "person-1");
    await remove("d", "person-2");
    const found = await history.deleted();
    expect(rows(found)).toEqual([
      ["d", "folder", 3],
      ["keep/gone", "folder", 1],
    ]);
    expect(found.entries[0]).toMatchObject({
      at: "2026-12-28T10:08:10.000Z",
      by: { ref: "ref-second" },
    });
  });

  test("in a missing folder with a list of its own are one row, which doesn't count the folder", async () => {
    const { drive, history, remove, at } = await made(["d/a.md", "d/sub/b.md"]);
    await drive.setAcl(at("d"), []);
    await drive.setAnchor(at("d/sub"), "on");
    await remove("d");
    expect(rows(await history.deleted())).toEqual([["d", "folder", 2]]);
  });

  test("have a path that was deleted twice once, one that a new file or a folder has, and not one that a link has or that is restored", async () => {
    const { drive, history, save, remove, at } = await made(["a.md", "b.md", "c.md", "d.md", "e"]);
    for (const path of ["a.md", "b.md", "c.md", "d.md", "e"]) await remove(path);
    await save("a.md", "again");
    await remove("a.md", "person-1");
    await save("b.md", "another");
    await drive.restore(at("c.md"), ((await drive.lastChangeId(at("c.md"))) as number) - 1);
    await drive.link(at("d.md"), at("b.md"));
    await save("e/in.md", "in");
    const found = await history.deleted();
    expect(rows(found)).toEqual([
      ["a.md", "file", 1],
      ["e", "file", 1],
      ["b.md", "file", 1],
    ]);
    expect(found.entries[0]?.by).toEqual({ ref: "ref-person" });
  });

  test("don't have a file that is back at its path and was edited, in an answer that ends before that", async () => {
    const { drive, history, save, remove, at } = await made(["a.md"], { logRows: 2 });
    await remove("a.md");
    await save("a.md", "the second");
    await remove("a.md");
    await drive.restore(at("a.md"), ((await drive.lastChangeId(at("a.md"))) as number) - 1);
    await save("a.md", "edited");
    // The restore and the edit, the second file, and the first one, which is still gone.
    const all = await answers(history);
    expect(all.slice(0, 3).map(rows)).toEqual([[], [], [["a.md", "file", 1]]]);
  });

  test("have a folder whose name a file or a link has now", async () => {
    const { drive, history, save, remove, at } = await made(["d/a.md", "l/b.md", "other/b.md"]);
    await remove("d");
    await remove("l");
    await save("d", "a file");
    await drive.link(at("l"), at("other"));
    expect(rows(await history.deleted())).toEqual([
      ["l", "folder", 1],
      ["d", "folder", 1],
    ]);
  });

  test("have a file and a folder that had the same name", async () => {
    const { history, save, remove } = await made(["n/in.md"]);
    await remove("n");
    await save("n", "a file");
    await remove("n");
    expect(rows(await history.deleted())).toEqual([
      ["n", "file", 1],
      ["n", "folder", 1],
    ]);
  });

  test("don't have the temporary file of a save", async () => {
    const { drive, history, save, at } = await made(["a.md", "b.md"]);
    await save("b.md", "two");
    drive.saveByRename(at("a.md"), Buffer.from("two"));
    expect(rows(await history.deleted())).toEqual([]);
  });

  test("have a file that was deleted in the operation of a save, or with the saved content", async () => {
    const { drive, history, save, remove, at } = await made(["a.md", "real.md"]);
    for (const path of ["same.md", "sub/same.md"]) await save(path, "two");
    await save("sub/stays.md", "s");
    await remove("same.md");
    drive.saveByRename(at("a.md"), Buffer.from("two"));
    await remove("real.md");
    await remove("sub/same.md");
    // What was written since `same.md` went is one operation.
    const mark = (await drive.changes(at("same.md"), { op: "delete" })).changes[0]?.id as number;
    const { changes } = drive;
    drive.changes = async (...args) => {
      const page = await changes(...args);
      const one = page.changes.map((c) => (c.id > mark ? { ...c, operation: "one" } : c));
      return { ...page, changes: one };
    };
    expect(rows(await history.deleted())).toEqual([
      ["sub/same.md", "file", 1],
      ["real.md", "file", 1],
      ["same.md", "file", 1],
    ]);
  });

  test("don't have a file that has another path now", async () => {
    const { history, move } = await made(["a.md", "b.md", "d/c.md", "e/f.md"]);
    await move("a.md", "a2.md");
    await move("b.md", `${OTHER}/b.md`);
    await move("d", "d2");
    await move("e", `${OTHER}/e`);
    expect(rows(await history.deleted())).toEqual([]);
  });

  test.each([
    ["a new name", "d/a.md", "d/final.md"],
    ["a new name of its folder", "d", "d2"],
    ["another path", "d/a.md", `${OTHER}/a.md`],
  ])("don't have a file that was deleted, restored and then got %s", async (_, from, to) => {
    const { drive, history, move, remove, at } = await made(["d/a.md", "d/b.md"]);
    await remove("d/a.md");
    const id = (await drive.lastChangeId(at("d/a.md"))) as number;
    await drive.restore(at("d/a.md"), id - 1);
    await move(from, to);
    expect(rows(await history.deleted())).toEqual([]);
  });

  test("don't have a file that was restored under another name, moved back and then renamed", async () => {
    const { drive, history, move, remove, at } = await made(["a.md"]);
    await remove("a.md");
    const id = (await drive.lastChangeId(at("a.md"))) as number;
    await drive.restore(at("a.md"), id - 1, { to: at("a (restored).md") });
    await move("a (restored).md", "a.md");
    await move("a.md", "final.md");
    expect(rows(await history.deleted())).toEqual([]);
  });

  test("have two files that had the same name one after the other", async () => {
    const { history, save, move, remove } = await made(["a.md"]);
    await move("a.md", "b.md");
    await save("a.md", "another");
    await remove("a.md");
    await remove("b.md");
    expect(rows(await history.deleted())).toEqual([
      ["b.md", "file", 1],
      ["a.md", "file", 1],
    ]);
  });

  test.each<[string, (drive: DriveClient, path: string) => Promise<unknown>]>([
    ["a folder", (drive, path) => drive.setAcl(path, [])],
    [
      "a folder with its own list and history",
      async (drive, path) => {
        await drive.setAcl(path, []);
        await drive.setAnchor(path, "off");
        await drive.setAnchor(path, "on");
      },
    ],
    ["a link", (drive, path) => drive.link(path, `${root}/stays.md`)],
  ])(
    "have a deleted file while and after %s has its name, but not while a link has",
    async (what, make) => {
      const { drive, history, at } = await made(["n", "stays.md"]);
      await drive.as("person-1").remove(at("n"));
      await make(drive, at("n"));
      expect(rows(await history.deleted())).toEqual(what === "a link" ? [] : [["n", "file", 1]]);
      await (what === "a link" ? drive.unlink(at("n")) : drive.removeFolder(at("n")));
      const found = await history.deleted();
      expect(rows(found)).toEqual([["n", "file", 1]]);
      expect(found.entries[0]).toMatchObject({
        at: "2026-12-28T10:02:10.000Z",
        by: { ref: "ref-person" },
      });
    },
  );

  test("have a file whose name a new file has, also once that one was renamed", async () => {
    const { history, save, move, remove } = await made(["plan.md"]);
    await remove("plan.md", "person-1");
    await save("plan.md", "a new plan");
    const found = await history.deleted();
    await move("plan.md", "final.md");
    expect((await history.deleted()).entries).toEqual(found.entries);
    expect(rows(found)).toEqual([["plan.md", "file", 1]]);
    expect(found.entries[0]).toMatchObject({
      at: "2026-12-28T10:02:10.000Z",
      by: { ref: "ref-person" },
    });
  });

  test.each<[string, (drive: DriveClient, path: string) => Promise<unknown>]>([
    [
      "a folder with its own list and history",
      async (drive, path) => {
        await drive.setAcl(path, []);
        await drive.setAnchor(path, "on");
      },
    ],
    ["another file", (drive, path) => drive.write(path, Buffer.from("another"))],
    ["a link", (drive, path) => drive.link(path, `${root}/stays.md`)],
  ])(
    "have a deleted file while and after %s was moved to its name, but not while a link has it",
    async (what, make) => {
      const { drive, history, move, remove, at } = await made(["to", "from", "stays.md"]);
      await remove("to");
      await remove("from");
      const both = [
        ["from", "file", 1],
        ["to", "file", 1],
      ];
      await make(drive, at("one"));
      await move("one", "to");
      expect(rows(await history.deleted())).toEqual(what === "a link" ? both.slice(0, 1) : both);
      await move("to", "two");
      expect(rows(await history.deleted())).toEqual(both);
      await make(drive, at("from"));
      await move("from", "three");
      expect(rows(await history.deleted())).toEqual(both);
    },
  );

  test("have the newest one with another content than the file that has the name", async () => {
    const { history, save, remove } = await made([]);
    const listed = async () => (await history.deleted()).entries.map((e) => [e.path, e.at]);
    await save("a.md", "v1");
    await remove("a.md");
    const first = [["a.md", new Date().toISOString()]];
    await save("a.md", "v2");
    expect(await listed()).toEqual(first);
    await remove("a.md");
    const second = [["a.md", new Date().toISOString()]];
    expect(await listed()).toEqual(second);
    await save("a.md", "v2");
    expect(await listed()).toEqual(first);
    await save("a.md", "v1");
    expect(await listed()).toEqual(second);
    await save("a.md", "v3");
    expect(await listed()).toEqual(second);
  });

  test("have a file when there is no hash to compare it with", async () => {
    const { drive, history, save, remove } = await made(["a.md"]);
    await remove("a.md");
    await save("a.md", "content of a.md");
    expect(rows(await history.deleted())).toEqual([]);
    const { list } = drive;
    drive.list = async (path) => (await list(path)).map((e) => ({ ...e, hash: null }));
    expect(rows(await history.deleted())).toEqual([["a.md", "file", 1]]);
  });

  test("of a folder that was deleted and built again are those whose content changed", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `dist/${i % 3 ? "js/" : ""}${i}.js`);
    const { history, save, remove } = await made(paths);
    await remove("dist");
    expect(rows(await history.deleted())).toEqual([["dist", "folder", 12]]);
    for (const path of paths) await save(path, `content of ${path}`);
    expect(rows(await history.deleted())).toEqual([]);
    for (const path of paths.slice(0, 2)) await save(path, "changed");
    expect(rows(await history.deleted()).sort()).toEqual([
      ["dist/0.js", "file", 1],
      ["dist/js/1.js", "file", 1],
    ]);
  });

  test("a folder's row counts each path once", async () => {
    const { history, save, remove } = await made(["d/a.md"]);
    await remove("d");
    await save("d/a.md", "another");
    await remove("d");
    expect(rows(await history.deleted())).toEqual([["d", "folder", 1]]);
  });

  test("don't have what was in a .git folder that is there, and have one that is gone whole", async () => {
    const { history, remove } = await made([
      "repo/.git/HEAD",
      "repo/.git/index.lock",
      "repo/.git/refs/heads/main",
      "repo/code.ts",
      "repo/x.git/a",
      "repo/x.git/stays",
      "sub/.git",
      "sub/stays",
    ]);
    for (const path of ["repo/.git/index.lock", "repo/.git/refs", "repo/x.git/a", "sub/.git"])
      await remove(path);
    const others = [
      ["sub/.git", "file", 1],
      ["repo/x.git/a", "file", 1],
    ];
    expect(rows(await history.deleted())).toEqual(others);
    await remove("repo/.git");
    expect(rows(await history.deleted())).toEqual([["repo/.git", "folder", 3], ...others]);
    await remove("repo");
    expect(rows(await history.deleted())).toEqual([["repo", "folder", 6], others[0]]);
  });

  test("have the newest of the files that were deleted at one path", async () => {
    const { history, save, move, remove } = await made(["a.md", "b.md"]);
    await remove("a.md", "person-1");
    await move("b.md", "a.md");
    await remove("a.md", "person-2");
    await save("a.md", "a third one");
    await move("a.md", "c.md");
    const found = await history.deleted();
    expect(rows(found)).toEqual([["a.md", "file", 1]]);
    expect(found.entries[0]?.by).toEqual({ ref: "ref-second" });
  });

  test("of a folder that was deleted and made again are its files, without itself and what Brownie keeps in it", async () => {
    const { drive, historyOf } = await made([
      "a.md",
      "sub/b.md",
      `${guardOf(root)}/x.md`,
      "sub/.brownie/mine.md",
      ".codex-home/auth.json",
    ]);
    await drive.removeFolder(root);
    const { id } = await drive.setAcl(root, []);
    await drive.setAnchor(root, "on");
    expect(rows(await historyOf(id).deleted())).toEqual([
      ["sub", "folder", 2],
      ["a.md", "file", 1],
    ]);
  });

  test("from up to the folder's newest purge aren't listed, and nothing says that there were any", async () => {
    const { drive, history, save, remove } = await made(["old.md", "old/a.md"], { logRows: 3 });
    await remove("old.md");
    await remove("old");
    const mark = (await drive.lastChangeId(root)) as number;
    await drive.purge(root);
    const none = await history.deleted();
    expect(none).toEqual({ entries: [], since: "2026-11-28T10:04:10.000Z" });
    await save("new.md", "new");
    await remove("new.md");
    const found = await history.deleted();
    expect(rows(found)).toEqual([["new.md", "file", 1]]);
    expect(found.next).toBeUndefined();
    expect(await history.deleted(mark + 1)).toMatchObject({ entries: [] });
    expect(await history.deleted(mark + 1)).not.toHaveProperty("next");
  });

  test("a full answer that reaches the purge is the last one", async () => {
    const { drive, history, save, remove } = await made(["old.md"], { logRows: 2 });
    await drive.purge(root);
    await save("new.md", "new");
    await remove("new.md");
    // The page ends with the purge's row, and more rows follow it.
    const { changes } = drive;
    drive.changes = async (path, o) => {
      const page = await changes(path, o);
      return o?.recursive ? { changes: page.changes.slice(0, 3), next: page.changes[2]?.id } : page;
    };
    const found = await history.deleted();
    expect(rows(found)).toEqual([["new.md", "file", 1]]);
    expect(found).not.toHaveProperty("next");
  });

  test("are those of the last 30 days", async () => {
    const { history, save, remove } = await made(["a.md"]);
    const day = 24 * 3_600_000;
    await remove("a.md");
    vi.advanceTimersByTime(2 * day);
    await save("b.md", "b");
    await remove("b.md");
    vi.advanceTimersByTime(29 * day);
    expect(rows(await history.deleted())).toEqual([["b.md", "file", 1]]);
  });

  test("an answer ends between two operations, and all of them together have every file once", async () => {
    const others = Array.from({ length: 14 }, (_, i) => `keep/${i}.md`);
    const paths = ["a.md", "old/1.md", "old/2.md", "old/3.md", ...others];
    const { drive, history, remove, at } = await made(paths, { logRows: 50 });
    // Each is three rows: one operation of one row, and then one of two.
    const saves = (n: number) => {
      for (let i = 0; i < n; i++) drive.saveByRename(at("a.md"), Buffer.from(`save ${i}`));
    };
    await remove("old/1.md");
    saves(1);
    saves(15);
    await remove("old/2.md");
    // The 50th and the 51st row of an answer are the two rows of the first of these, and of the first above.
    saves(1);
    saves(16);
    await remove("old/3.md", "person-1");
    await drive.removeFolder(at("old"));
    const log = (await drive.changes(root, { recursive: true })).changes.map((c) => `${c.id}`);
    // The oldest three are the folder's own, from its list and history.
    expect(log).toHaveLength(123);

    const all = await answers(history);
    // The last row of each answer that has a next one.
    expect(all.map((a) => a.next && log.indexOf(a.next) + 1)).toEqual([49, 98, undefined]);
    expect(all.map(rows)).toEqual(Array(3).fill([["old", "folder", 1]]));
    const since = all.map((a) => a.since);
    expect(since).toEqual([...new Set(since)].sort().reverse());
    const joined = all.reduce(joinDeleted);
    expect(joined).toEqual({
      entries: [
        {
          path: "old",
          kind: "folder",
          id: await drive.lastChangeId(at("old/3.md")),
          files: 3,
          at: all[0]?.entries[0]?.at,
          by: { ref: "ref-person" },
        },
      ],
      since: "2026-11-28T10:21:10.000Z",
    });
  });

  test("an answer doesn't end inside operations whose rows alternate", async () => {
    const paths = ["1.md", "2.md", "3.md", "4.md"];
    const { drive, history, remove } = await made(paths, { logRows: 2 });
    for (const path of paths) await remove(path);
    const { changes } = drive;
    drive.changes = async (...args) => {
      const page = await changes(...args);
      const alternating = page.changes.map((c) =>
        c.op === "delete" ? { ...c, operation: `operation ${c.id % 2}` } : c,
      );
      return { ...page, changes: alternating };
    };
    expect(rows(await history.deleted())).toHaveLength(4);
  });

  test("an answer whose limit is a page's end doesn't end inside operations whose rows alternate", async () => {
    const paths = ["1.md", "2.md", "3.md", "4.md"];
    const { drive, history, remove } = await made(paths, { logRows: 2 });
    for (const path of paths) await remove(path);
    const { changes } = drive;
    // Pages of two rows, so the first one ends where the answer's limit is.
    drive.changes = async (path, o) => {
      const page = await changes(path, o);
      if (!o?.recursive) return page;
      const two = page.changes
        .slice(0, 2)
        .map((c) => (c.op === "delete" ? { ...c, operation: `operation ${c.id % 2}` } : c));
      const next = page.changes.length > 2 ? two.at(-1)?.id : page.next;
      return next === undefined ? { changes: two } : { changes: two, next };
    };
    expect(rows(await history.deleted())).toHaveLength(4);
  });

  test("an answer whose limit is inside an operation ends before it, and the next one has all of it", async () => {
    const files = ["d/1.md", "d/2.md", "d/3.md", "d/4.md"];
    const { history, remove } = await made([...files, "last.md"], { logRows: 3 });
    await remove("d");
    await remove("last.md");
    const all = await answers(history);
    expect(all.slice(0, 2).map(rows)).toEqual([[["last.md", "file", 1]], [["d", "folder", 4]]]);
    expect(rows(all.reduce(joinDeleted))).toEqual([
      ["last.md", "file", 1],
      ["d", "folder", 4],
    ]);
  });

  test("one operation that is longer than an answer is read to its end", async () => {
    const { drive, history, save, remove, at } = await made(["first.md"], { logRows: 50 });
    await remove("first.md");
    for (let i = 0; i < 1100; i++) await drive.write(at(`big/${i}`), Buffer.from("x"));
    await remove("big");
    await save("last.md", "x");
    const all = await answers(history);
    expect(all.slice(0, 2).map(rows)).toEqual([[], [["big", "folder", 1100]]]);
    expect(rows(all.reduce(joinDeleted))).toEqual([
      ["big", "folder", 1100],
      ["first.md", "file", 1],
    ]);
  });

  test("a page of the log without a row doesn't end the answer", async () => {
    const { drive, history, remove } = await made(["a.md"]);
    await remove("a.md");
    const { changes } = drive;
    drive.changes = async (path, o) =>
      o?.cursor === undefined ? { changes: [], next: 999 } : changes(path, o);
    expect(rows(await history.deleted())).toEqual([["a.md", "file", 1]]);
  });

  test("have their names as they are", async () => {
    const names = ["a\u2215b\u202e.md", "bell\u0007\n.md", "%2e%2e%2fc.md", "e\\f.md"];
    const { history, remove } = await made(names);
    for (const name of names) await remove(name);
    expect((await history.deleted()).entries.map((e) => e.path)).toEqual(names.toReversed());
  });

  test("are looked for only in folders that had one, four at a time", async () => {
    const folders = ["1", "2", "3", "4", "5", "6"];
    const { drive, history, remove } = await made([
      ...folders.flatMap((f) => [`${f}/gone.md`, `${f}/stays.md`]),
      "other/stays.md",
    ]);
    for (const f of folders) await remove(`${f}/gone.md`);
    const listed: string[] = [];
    let running = 0;
    let most = 0;
    const { list } = drive;
    drive.list = async (path) => {
      listed.push(path);
      most = Math.max(most, ++running);
      await new Promise((r) => setImmediate(r));
      running--;
      return list(path);
    };
    expect((await history.deleted()).entries).toHaveLength(6);
    expect(listed.sort()).toEqual([root, ...folders.map((f) => `${root}/${f}`)]);
    expect(most).toBe(4);
  });

  test("are unreachable when the folder isn't found at the end", async () => {
    const { drive, history, remove } = await made(["a.md", "b.md"]);
    await remove("a.md");
    const { changes } = drive;
    drive.changes = async (...args) => {
      const page = await changes(...args);
      if (args[1]?.recursive) await drive.move(root, "/agents/ada/moved");
      return page;
    };
    await expect(history.deleted()).rejects.toMatchObject({ code: "files_unreachable" });
  });

  test.each(["changes", "list"] as const)(
    "are unreachable when the drive doesn't answer `%s`",
    async (method) => {
      const { drive, history, remove } = await made(["a.md"]);
      await remove("a.md");
      const release = drive.hold(method);
      expect(await failure(history.deleted())).toMatchObject({
        status: 503,
        code: "files_unreachable",
      });
      release();
    },
  );
});

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("restoring what was deleted in %s", (_, root) => {
  const made = async (paths: string[], prepare?: (drive: DriveClient) => void) => {
    const s = await setup(root, prepare);
    for (const path of paths) await s.save(path, `content of ${path}`);
    const remove = async (path: string) => {
      vi.advanceTimersByTime(60_000);
      const { kind } = (await s.drive.stat(s.at(path))) ?? {};
      await (kind === "dir" ? s.drive.removeFolder(s.at(path)) : s.drive.remove(s.at(path)));
    };
    /** The id of the newest delete at the path; 0 without one. */
    const deleteOf = async (path: string) => {
      const { changes } = await s.drive.changes(root, { recursive: true, op: "delete" });
      return changes.find((c) => c.path === s.at(path) && c.hash !== null)?.id ?? 0;
    };
    const file = async (path: string, id?: number) =>
      s.history.restoreDeleted(path.split("/"), {
        kind: "file",
        id: id ?? (await deleteOf(path)),
      });
    /** `id`: the newest delete of a file in the folder, if not given. */
    const folder = async (path: string, id?: number) => {
      const { changes } = await s.drive.changes(root, { recursive: true, op: "delete" });
      const newest = changes.find((c) => c.path?.startsWith(`${s.at(path)}/`) && c.hash !== null);
      return s.history.restoreDeleted(path.split("/"), {
        kind: "folder",
        id: id ?? newest?.id ?? 0,
      });
    };
    /** The paths of the list, and a restore of its row for the path. */
    const listed = async () => (await s.history.deleted()).entries.map((e) => e.path);
    const row = async (path: string) => {
      const found = (await s.history.deleted()).entries.find((e) => e.path === path);
      if (!found) throw new Error(`${path} isn't listed`);
      return found;
    };
    const press = async (path: string) =>
      s.history.restoreDeleted(path.split("/"), await row(path));
    /** Every file and what it holds, by its path in the folder. */
    const all = () =>
      Object.fromEntries(
        [...(s.drive as ReturnType<typeof createFakeDrive>).files()].flatMap(([path, body]) =>
          path.startsWith(`${root}/`) ? [[path.slice(root.length + 1), body.toString()]] : [],
        ),
      );
    /** Runs `change` right before each of the next `times` restores reaches the drive. */
    const meanwhile = (times: number, change: (to: string, n: number) => Promise<unknown>) => {
      const { restore } = s.drive;
      let n = 0;
      s.drive.restore = async (path, at, o) => {
        if (n < times) await change(o?.to ?? path, ++n);
        return restore(path, at, o);
      };
      return () => n;
    };
    return { ...s, remove, deleteOf, file, folder, listed, row, press, all, meanwhile };
  };
  const at = (path: string, o: Partial<Restored> = {}) => ({
    path,
    renamed: false,
    files: 1,
    failed: 0,
    ...o,
  });
  const renamed = (path: string, files = 1) => at(path, { renamed: true, files });
  const outcomes = async (calls: Promise<unknown>[]) =>
    (await Promise.allSettled(calls)).map((r) => (r.status === "fulfilled" ? r.value : r.reason));

  test("a file comes back at its path, in a folder that is there and in one that isn't", async () => {
    const { remove, file, all, history } = await made(["d/a.md", "d/stays.md", "gone/b.md"]);
    await remove("d/a.md");
    await remove("gone");
    expect(await file("d/a.md")).toEqual(at("d/a.md"));
    expect(await file("gone/b.md")).toEqual(at("gone/b.md"));
    expect(all()).toEqual({
      "d/a.md": "content of d/a.md",
      "d/stays.md": "content of d/stays.md",
      "gone/b.md": "content of gone/b.md",
    });
    expect((await history.deleted()).entries).toEqual([]);
  });

  test("each file of a folder comes back as it was before its own delete", async () => {
    const { drive, save, remove, folder, all } = await made(["d/a.md", "d/sub/b.md", "d/c.md"]);
    await remove("d/a.md");
    await save("d/c.md", "changed since");
    vi.advanceTimersByTime(3 * 24 * 3_600_000);
    await remove("d/sub/b.md");
    await save("d/sub/b.md", "another b");
    await remove("d");
    const { restore } = drive;
    let running = 0;
    let most = 0;
    drive.restore = async (...args) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setImmediate(r));
      running--;
      return restore(...args);
    };
    expect(await folder("d")).toEqual(at("d", { files: 3 }));
    expect(all()).toEqual({
      "d/a.md": "content of d/a.md",
      "d/sub/b.md": "another b",
      "d/c.md": "changed since",
    });
    expect(most).toBeLessThanOrEqual(4);
    expect(most).toBeGreaterThan(1);
  });

  test("the drive records them as made by the person", async () => {
    const { drive, remove, file, folder, at } = await made(["a.md", "d/b.md"]);
    await remove("a.md");
    await remove("d");
    await file("a.md");
    await folder("d");
    for (const path of ["a.md", "d/b.md"])
      expect((await drive.changes(at(path))).changes[0]).toMatchObject({
        op: "restore",
        actor: "person-1",
      });
  });

  test.each([
    ["plan.md", "plan (restored).md", "plan (restored 2).md"],
    ["LICENSE", "LICENSE (restored)", "LICENSE (restored 2)"],
    [".env", ".env (restored)", ".env (restored 2)"],
    ["a.tar.gz", "a.tar (restored).gz", "a.tar (restored 2).gz"],
    ["v1.2/plan.md", "v1.2/plan (restored).md", "v1.2/plan (restored 2).md"],
  ])("a file whose name is taken, %s, comes back beside it", async (path, first, second) => {
    const { save, remove, file, all } = await made([path]);
    await remove(path);
    await save(path, "another");
    expect(await file(path)).toEqual(renamed(first));
    await remove(path);
    await save(path, "a third");
    expect(await file(path)).toEqual(renamed(second));
    expect(all()).toEqual({
      [path]: "a third",
      [first]: `content of ${path}`,
      [second]: "another",
    });
  });

  test("a folder whose name another folder has comes back beside it", async () => {
    const { save, remove, folder, all } = await made(["v1.2/a.md", "v1.2/sub/b.md"]);
    await remove("v1.2");
    await save("v1.2/new.md", "new");
    expect(await folder("v1.2")).toEqual(renamed("v1.2 (restored)", 2));
    const first = {
      "v1.2 (restored)/a.md": "content of v1.2/a.md",
      "v1.2 (restored)/sub/b.md": "content of v1.2/sub/b.md",
    };
    expect(all()).toEqual({ "v1.2/new.md": "new", ...first });
  });

  test("the next name of a folder is taken when the first is", async () => {
    const { save, remove, folder, all } = await made(["d/a.md"]);
    await remove("d");
    await save("d/new.md", "new");
    await save("d (restored)/other.md", "other");
    expect(await folder("d")).toEqual(renamed("d (restored 2)"));
    expect(all()["d (restored 2)/a.md"]).toBe("content of d/a.md");
  });

  test("a name that gets too long is shortened between whole characters, and keeps its extension", async () => {
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    const long = `${"a".repeat(230)}${family}${"b".repeat(4)}.md`;
    const folderName = `${"\u00e9".repeat(127)}x`;
    expect([long, folderName].map((s) => Buffer.byteLength(s))).toEqual([255, 255]);
    const { save, remove, file, folder } = await made([long, `${folderName}/in.md`]);
    await remove(long);
    await remove(folderName);
    await save(long, "another");
    await save(`${folderName}/new.md`, "new");
    expect(await file(long)).toEqual(renamed(`${"a".repeat(230)} (restored).md`));
    expect(await folder(folderName)).toEqual(renamed(`${"\u00e9".repeat(122)} (restored)`));
  });

  test("a folder isn't restored while a file or a link has its name", async () => {
    const s = await made(["d/a.md", "l/b.md", "o/b.md"]);
    const { drive, save, remove, folder, listed, press, all, at } = s;
    await remove("d");
    await remove("l");
    await save("d", "a file");
    await drive.link(at("l"), at("o"));
    const before = all();
    for (const path of ["d", "l"])
      await expect(folder(path)).rejects.toMatchObject({
        status: 409,
        code: "exists",
        message:
          "Couldn't restore that folder. A file or a link has its name now. Delete that first, then try again.",
      });
    expect(all()).toEqual(before);
    await drive.unlink(at("l"));
    expect(await folder("l")).toEqual({ path: "l", renamed: false, files: 1, failed: 0 });
    await remove("d");
    expect(await folder("d")).toEqual({ path: "d", renamed: false, files: 1, failed: 0 });
    // The file that was there is listed, and comes back beside the folder.
    expect(await listed()).toEqual(["d"]);
    expect(await press("d")).toEqual(renamed("d (restored)"));
    expect(all()).toEqual({
      "d/a.md": "content of d/a.md",
      "l/b.md": "content of l/b.md",
      "o/b.md": "content of o/b.md",
      "d (restored)": "a file",
    });
    expect(await listed()).toEqual([]);
  });

  test("a name that a file has is only a conflict for a folder that has deleted files", async () => {
    const { save, move, remove, folder } = await made(["never", "d/a.md"]);
    await remove("d");
    await folder("d");
    await move("d", "e");
    await save("d", "a file");
    for (const path of ["never", "d"]) await expect(folder(path)).rejects.toMatchObject(NOTHING);
  });

  test("a path that isn't the folder's own gets the same answer as a missing one", async () => {
    const { drive, save, file, folder, at } = await made([
      ".brownie/there",
      ".codex-home/auth.json",
      "o/there",
    ]);
    await drive.link(at("l"), at("o"));
    await save(`${OTHER}/there`, "x");
    await drive.link(at("out"), OTHER);
    const missing = await folder("none").catch((e) => ({ ...e, message: e.message }));
    expect(missing).toMatchObject(NOTHING);
    for (const path of [
      ".brownie/there",
      ".brownie/none",
      ".codex-home/auth.json",
      "l/there",
      "l/none",
      "out/there",
      "out/none",
    ])
      for (const call of [folder(path), file(path, 1)])
        expect(await call.catch((e) => ({ ...e, message: e.message })), path).toEqual(missing);
  });

  test("of a file and a folder that were deleted at one path, only the kind that was asked for comes back", async () => {
    const first = await made(["n/in.md"]);
    await first.remove("n");
    await first.save("n", "a file");
    await first.remove("n");
    expect(await first.file("n")).toEqual(at("n"));
    expect(first.all()).toEqual({ n: "a file" });

    const other = await made(["n/in.md"]);
    await other.remove("n");
    await other.save("n", "a file");
    await other.remove("n");
    expect(await other.folder("n")).toEqual(at("n"));
    expect(other.all()).toEqual({ "n/in.md": "content of n/in.md" });
    expect(await other.file("n")).toEqual(renamed("n (restored)"));
  });

  test.each<[string, (drive: DriveClient, path: string) => Promise<unknown>]>([
    [
      "a folder",
      async (drive, path) => {
        await drive.setAcl(path, []);
        await drive.removeFolder(path);
      },
    ],
    [
      "a folder with its own list and history",
      async (drive, path) => {
        await drive.setAcl(path, []);
        await drive.setAnchor(path, "on");
        await drive.removeFolder(path);
      },
    ],
    [
      "a link",
      async (drive, path) => {
        await drive.link(path, `${root}/stays.md`);
        await drive.unlink(path);
      },
    ],
  ])("a file comes back after %s was made and deleted at its name", async (_, thereAndGone) => {
    const { drive, remove, file, folder, now, at: abs } = await made(["n", "d/n", "stays.md"]);
    await remove("n");
    await thereAndGone(drive, abs("n"));
    expect(await file("n")).toEqual(at("n"));
    expect(await now("n")).toBe("content of n");
    await remove("d");
    await thereAndGone(drive, abs("d/n"));
    await drive.removeFolder(abs("d"));
    expect(await folder("d")).toEqual(at("d"));
    expect(await now("d/n")).toBe("content of d/n");
  });

  test("a file that was deleted twice comes back as before the second delete", async () => {
    const { save, remove, file, now } = await made(["a.md"]);
    await remove("a.md");
    await file("a.md");
    await save("a.md", "changed");
    await remove("a.md");
    expect(await file("a.md")).toEqual(at("a.md"));
    expect(await now("a.md")).toBe("changed");
  });

  test("a file that is restored, changed and deleted meanwhile comes back as before that delete", async () => {
    const { drive, save, remove, file, now, meanwhile } = await made(["a.md"]);
    await remove("a.md");
    const id = (await drive.lastChangeId(`${root}/a.md`)) as number;
    meanwhile(1, async (to) => {
      await drive.restore(to, id - 1);
      await save("a.md", "changed");
      await remove("a.md");
    });
    expect(await file("a.md")).toEqual(at("a.md"));
    expect(await now("a.md")).toBe("changed");
  });

  test("two files that were deleted at one path come back one after the other, each by its own row only", async () => {
    const { drive, remove, save, deleteOf, file, folder, press, listed, all } = await made([
      "d/a.md",
    ]);
    await remove("d/a.md");
    const older = await deleteOf("d/a.md");
    await save("d/a.md", "newer");
    await remove("d/a.md");
    const newer = await deleteOf("d/a.md");
    expect(await press("d/a.md")).toEqual(at("d/a.md"));
    for (const again of await outcomes([file("d/a.md", newer), folder("d")]))
      expect(again).toMatchObject(NOTHING);
    expect(all()).toEqual({ "d/a.md": "newer" });
    expect((await drive.changes(`${root}/d/a.md`)).changes[0]?.op).toBe("restore");
    expect(await press("d/a.md")).toEqual(renamed("d/a (restored).md"));
    for (const id of [newer, older])
      await expect(file("d/a.md", id)).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({ "d/a.md": "newer", "d/a (restored).md": "content of d/a.md" });
    expect(await listed()).toEqual([]);
  });

  test("the file of an older delete comes back when that one is named", async () => {
    const { remove, save, deleteOf, file, all } = await made(["a.md"]);
    await remove("a.md");
    const older = await deleteOf("a.md");
    await save("a.md", "newer");
    await remove("a.md");
    expect(await file("a.md", older)).toEqual(at("a.md"));
    expect(all()).toEqual({ "a.md": "content of a.md" });
  });

  test("a deleted plan.md is listed after a new one was written, and comes back beside it once", async () => {
    const { save, remove, deleteOf, file, press, listed, all } = await made(["plan.md"]);
    await remove("plan.md");
    const id = await deleteOf("plan.md");
    await save("plan.md", "a new plan");
    expect(await listed()).toEqual(["plan.md"]);
    expect(await press("plan.md")).toEqual(renamed("plan (restored).md"));
    await expect(file("plan.md", id)).rejects.toMatchObject(NOTHING);
    expect(await listed()).toEqual([]);
    expect(all()).toEqual({ "plan.md": "a new plan", "plan (restored).md": "content of plan.md" });
  });

  test("a file whose name a folder has comes back beside it", async () => {
    const { save, remove, press, all } = await made(["n"]);
    await remove("n");
    await save("n/in.md", "in");
    expect(await press("n")).toEqual(renamed("n (restored)"));
    expect(all()).toEqual({ "n/in.md": "in", "n (restored)": "content of n" });
  });

  test("only the id of a file's own newest delete at that path is taken", async () => {
    const { save, remove, deleteOf, file, all } = await made(["a.md", "b.md", "d/c.md"]);
    await remove("a.md");
    const first = await deleteOf("a.md");
    await file("a.md");
    await save("a.md", "changed");
    await remove("b.md");
    const another = await deleteOf("b.md");
    await remove("d");
    await remove("a.md");
    for (const [path, id] of [
      ["a.md", first],
      ["a.md", another],
      ["a.md", 0],
      ["d", await deleteOf("d/c.md")],
    ] as const)
      await expect(file(path, id)).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({});
    expect(await file("a.md")).toEqual(at("a.md"));
    expect(all()).toEqual({ "a.md": "changed" });
  });

  test("an older file never goes into a folder with another name", async () => {
    const { save, move, remove, file, folder, press, all } = await made(["d/a.md"]);
    await remove("d/a.md");
    await save("d/a.md", "newer");
    await remove("d/a.md");
    await file("d/a.md");
    await move("d/a.md", "moved.md");
    await save("d/new.md", "new");
    await expect(folder("d")).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({ "moved.md": "newer", "d/new.md": "new" });
    expect(await press("d/a.md")).toEqual(at("d/a.md"));
  });

  test("nothing comes back into a .git folder that is there, and one that is gone comes back whole", async () => {
    const s = await made(["repo/.git/HEAD", "repo/.git/refs/main", "repo/a.ts"]);
    const { remove, file, folder, press, all } = s;
    const before = all();
    await remove("repo/.git/HEAD");
    await remove("repo/.git/refs");
    for (const call of await outcomes([file("repo/.git/HEAD"), folder("repo/.git/refs")]))
      expect(call).toMatchObject(NOTHING);
    await remove("repo");
    expect(await press("repo")).toEqual(at("repo", { files: 3 }));
    expect(all()).toEqual(before);
    await remove("repo/.git");
    expect(await press("repo/.git")).toEqual(at("repo/.git", { files: 2 }));
    expect(all()).toEqual(before);
  });

  test("while a link has its name a file isn't restored, and it is once the link is gone", async () => {
    const { drive, remove, file, press, listed, all, at: abs } = await made(["a.md", "o.md"]);
    await remove("a.md");
    const id = (await drive.lastChangeId(abs("a.md"))) as number;
    await drive.link(abs("a.md"), abs("o.md"));
    expect(await listed()).toEqual([]);
    await expect(file("a.md", id)).rejects.toMatchObject(NOTHING);
    await drive.unlink(abs("a.md"));
    expect(await press("a.md")).toEqual(at("a.md"));
    expect(all()).toEqual({ "a.md": "content of a.md", "o.md": "content of o.md" });
  });

  test("a restored file is compared with the deleted one", async () => {
    const {
      drive,
      log,
      save,
      remove,
      file,
      meanwhile,
      all,
      at: abs,
    } = await made(["a.md", "o.md"]);
    // Something had the name after the delete, and `o.md` was saved in between.
    await remove("a.md");
    const id = (await drive.lastChangeId(abs("a.md"))) as number;
    await save("o.md", "saved since");
    await drive.setAcl(abs("a.md"), []);
    await drive.removeFolder(abs("a.md"));
    meanwhile(1, () => drive.link(abs("a.md"), abs("o.md")));
    await expect(file("a.md", id)).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({ "o.md": "saved since" });
    expect(log.warn).toHaveBeenCalledTimes(1);

    // Beside a file that has the name: what came there stays.
    await drive.unlink(abs("a.md"));
    await save("a.md", "another");
    meanwhile(1, async () => {
      await drive.remove(abs("a.md"));
      await drive.link(abs("a.md"), abs("o.md"));
    });
    await expect(file("a.md", id)).rejects.toMatchObject(NOTHING);
    expect((await drive.read(abs("o.md")))?.body.toString()).toBe("saved since");
  });

  test("each restored file of a folder is compared with the deleted one", async () => {
    const {
      drive,
      log,
      save,
      remove,
      folder,
      meanwhile,
      all,
      at: abs,
    } = await made(["d/sub/a.md", "o/a.md"]);
    await remove("d");
    await save("o/a.md", "saved since");
    await drive.setAcl(abs("d/sub/a.md"), []);
    await drive.removeFolder(abs("d"));
    meanwhile(1, () => drive.link(abs("d/sub"), abs("o")));
    expect(await folder("d")).toEqual(at("d", { failed: 1 }));
    expect(all()).toEqual({ "o/a.md": "saved since" });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test("after a comparison only what the restore wrote is taken back", async () => {
    const { drive, save, remove, file, meanwhile, all, at: abs } = await made(["a.md", "o.md"]);
    await save("o.md", "wrong");
    // `o.md` was restored itself before.
    const wrong = (await drive.lastChangeId(abs("o.md"))) as number;
    await drive.restore(abs("o.md"), wrong - 1);
    await remove("a.md");
    meanwhile(1, () => drive.link(abs("a.md"), abs("o.md")));
    await expect(file("a.md")).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({ "o.md": "content of o.md" });
  });

  test("a save that lands right after the restore stays, and the restore worked", async () => {
    const { drive, save, remove, file, folder, all } = await made(["a.md", "d/b.md"]);
    await remove("a.md");
    await remove("d");
    const { restore } = drive;
    drive.restore = async (path, moment, o) => {
      await restore(path, moment, o);
      await save(o?.to ?? path, "saved since", "person-2");
    };
    expect(await file("a.md")).toEqual(at("a.md"));
    expect(await folder("d")).toEqual(at("d"));
    expect(all()).toEqual({ "a.md": "saved since", "d/b.md": "saved since" });
  });

  test("after 100 taken names a restore is refused", async () => {
    const { drive, save, remove, file, folder, at: abs } = await made(["a.md", "d/b.md"]);
    await remove("a.md");
    const id = (await drive.lastChangeId(abs("a.md"))) as number;
    await remove("d");
    await save("a.md", "another");
    await save("d/new.md", "new");
    for (let n = 1; n <= 100; n++) {
      const mark = n === 1 ? "(restored)" : `(restored ${n})`;
      await save(`a ${mark}.md`, "x");
      await save(`d ${mark}/x.md`, "x");
    }
    await expect(file("a.md", id)).rejects.toMatchObject(KEEPS_CHANGING);
    await expect(folder("d")).rejects.toMatchObject({
      status: 409,
      code: "version_conflict",
      message: "Couldn't restore that folder. Try again.",
    });
    await drive.remove(abs("a (restored 100).md"));
    await drive.removeFolder(abs("d (restored 100)"));
    expect(await file("a.md", id)).toEqual(renamed("a (restored 100).md"));
    expect(await folder("d")).toEqual(renamed("d (restored 100)"));
  });

  test("a folder of more than 1,000 files comes back whole", async () => {
    const { drive, history, folder, all, at: abs } = await made([]);
    for (let i = 0; i < 1100; i++)
      await drive.write(abs(`d/${i % 10}/${i}.md`), Buffer.from(`content ${i}`));
    const before = all();
    await drive.removeFolder(abs("d"));
    expect((await history.deleted()).entries).toMatchObject([
      { path: "d", kind: "folder", files: 1100 },
    ]);
    expect(await folder("d")).toEqual(at("d", { files: 1100 }));
    expect(all()).toEqual(before);
  }, 60_000);

  test.each([
    ["was never there", async () => {}],
    ["wasn't deleted", async (s: Made) => s.save("d/a.md", "a")],
    ["was moved", async (s: Made) => s.save("d/a.md", "a").then(() => s.move("d", "e"))],
    ["is back", async (s: Made) => backAgain(s)],
    ["is back under a new name", async (s: Made) => backAgain(s, "d/a.md", "d/b.md")],
    ["is back in a folder with a new name", async (s: Made) => backAgain(s, "d", "e")],
    ["is back at another path", async (s: Made) => backAgain(s, "d/a.md", `${OTHER}/a.md`)],
  ] as [string, (s: Made) => Promise<unknown>][])(
    "what %s isn't restored, and the answer is always the same",
    async (_, prepare) => {
      const s = await made([]);
      await prepare(s);
      const before = (s.drive as ReturnType<typeof createFakeDrive>).files();
      for (const call of [s.file("d/a.md"), s.folder("d"), s.file("d"), s.folder("d/a.md/x")]) {
        const error = await call.catch((e) => e);
        expect(error).toMatchObject(NOTHING);
        expect(error.details).toBeUndefined();
      }
      expect((s.drive as ReturnType<typeof createFakeDrive>).files()).toEqual(before);
    },
  );
  type Made = Awaited<ReturnType<typeof made>>;
  /** `d/a.md`, deleted and restored; and then moved. */
  const backAgain = async (s: Made, from?: string, to?: string) => {
    await s.save("d/a.md", "a");
    await s.remove("d/a.md");
    await s.file("d/a.md");
    if (from && to) await s.move(from, to);
  };

  test("a file that was deleted, restored, renamed and deleted again comes back at its last path only", async () => {
    const s = await made([]);
    await backAgain(s, "d/a.md", "last.md");
    await s.remove("last.md");
    await expect(s.file("d/a.md")).rejects.toMatchObject(NOTHING);
    await expect(s.folder("d")).rejects.toMatchObject(NOTHING);
    expect(await s.file("last.md")).toEqual(at("last.md"));
    expect(s.all()).toEqual({ "last.md": "a" });
  });

  test("what came back under another name isn't restored once more", async () => {
    const { save, remove, file, folder, all } = await made(["a.md", "d/b.md", "d/c.md"]);
    await remove("a.md");
    await remove("d");
    await save("a.md", "another");
    await save("d/new.md", "new");
    expect(await file("a.md")).toEqual(renamed("a (restored).md"));
    expect(await folder("d")).toEqual(renamed("d (restored)", 2));
    const before = all();
    await expect(file("a.md")).rejects.toMatchObject(NOTHING);
    await expect(folder("d")).rejects.toMatchObject(NOTHING);
    // Also once the names are free.
    await remove("a.md");
    await remove("d/new.md");
    expect(await file("a.md")).toEqual(at("a.md"));
    await expect(folder("d/b.md")).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({
      ...Object.fromEntries(Object.entries(before).filter(([path]) => path !== "d/new.md")),
    });
  });

  test("a file that was restored under another name and deleted there comes back at its first path", async () => {
    const { save, move, remove, file, all } = await made(["a.md"]);
    await remove("a.md");
    await save("a.md", "another");
    await file("a.md");
    await remove("a (restored).md");
    await move("a.md", "b.md");
    expect(await file("a.md")).toEqual(at("a.md"));
    expect(all()).toEqual({ "b.md": "another", "a.md": "content of a.md" });
  });

  test("a file that somebody else restored and changed stays as it is", async () => {
    const { save, remove, file, folder, all } = await made(["d/a.md", "d/b.md"]);
    await remove("d");
    await file("d/a.md");
    await save("d/a.md", "edited", "person-2");
    await expect(file("d/a.md")).rejects.toMatchObject(NOTHING);
    expect(await folder("d")).toEqual(at("d", { files: 2 }));
    expect(all()).toEqual({ "d/a.md": "edited", "d/b.md": "content of d/b.md" });
  });

  test("a file that somebody else restores and changes meanwhile stays as it is", async () => {
    const { drive, save, remove, file, folder, all, meanwhile } = await made(["a.md", "d/b.md"]);
    await remove("a.md");
    await remove("d");
    const restoredAndChanged = async (to: string) => {
      const id = (await drive.lastChangeId(to)) as number;
      await drive.restore(to, id - 1);
      await save(to, "edited", "person-2");
    };
    meanwhile(1, restoredAndChanged);
    await expect(file("a.md")).rejects.toMatchObject(NOTHING);
    meanwhile(1, restoredAndChanged);
    await expect(folder("d")).rejects.toMatchObject(NOTHING);
    expect(all()).toEqual({ "a.md": "edited", "d/b.md": "edited" });
  });

  test.each([
    ["a file", "file", "a.md", { "a.md": "content of a.md" }],
    ["a folder", "folder", "d", { "d/b.md": "content of d/b.md", "d/c.md": "content of d/c.md" }],
  ] as const)("of two restores of %s at once, one copy is there", async (_, kind, path, copy) => {
    const paths = Object.keys(copy);
    const s = await made(paths);
    await s.remove(path);
    const answers = await outcomes([s[kind](path), s[kind](path)]);
    expect(answers).toContainEqual(at(path, { files: paths.length }));
    for (const answer of answers)
      if (answer instanceof Error) expect(answer).toMatchObject(NOTHING);
      else expect(answer).toEqual(at(path, { files: paths.length }));
    expect(s.all()).toEqual(copy);
  });

  test.each([
    ["a file", "file", "a.md", ["a.md"], "a.md", "a (restored).md", ["a (restored).md"]],
    [
      "a folder",
      "folder",
      "d",
      ["d/1", "d/2", "d/3", "d/4", "d/5", "d/6"],
      "d/new",
      "d (restored)",
      [1, 2, 3, 4, 5, 6].map((n) => `d (restored)/${n}`),
    ],
  ] as const)(
    "of two restores of %s at once under a taken name, one copy is there",
    async (_, kind, path, paths, taken, name, copies) => {
      const s = await made([...paths]);
      await s.remove(path);
      await s.save(taken, "another");
      const answers = await outcomes([s[kind](path), s[kind](path)]);
      expect(answers).toContainEqual(renamed(name, copies.length));
      for (const answer of answers)
        if (answer instanceof Error) expect(answer).toMatchObject(NOTHING);
        else expect(answer).toEqual(renamed(name, copies.length));
      expect(Object.keys(s.all()).sort()).toEqual([taken, ...copies].sort());
    },
  );

  test("a file that another restore brings back during the look isn't counted as failed", async () => {
    const { drive, remove, folder, all, at: abs } = await made(["d/a.md"]);
    await remove("d");
    const id = (await drive.lastChangeId(abs("d/a.md"))) as number;
    const { find, stat } = drive;
    let looking: Promise<unknown> | undefined;
    let n = 0;
    // The second look for the file's id is that of its restore: it ends before the look at the path.
    drive.find = (ids) => {
      const found = find(ids).then(async (out) => {
        if (++n === 2) await drive.restore(abs("d/a.md"), id - 1);
        return out;
      });
      looking = found;
      return found;
    };
    drive.stat = async (...args) => {
      await Promise.resolve();
      await looking;
      return stat(...args);
    };
    await expect(folder("d")).rejects.toMatchObject(NOTHING);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(all()).toEqual({ "d/a.md": "content of d/a.md" });
  });

  test("a second restore of a folder that starts while the first runs puts its files into the same one", async () => {
    const { drive, save, remove, folder, all } = await made(["d/1", "d/2", "d/3", "d/4", "d/5"]);
    await remove("d");
    await save("d/new", "new");
    const { restore } = drive;
    let second: unknown;
    let done = () => {};
    const secondEnded = new Promise<void>((resolve) => {
      done = resolve;
    });
    let calls = 0;
    // The first four are the first restore's: one file is there, and the others wait until the second has ended.
    drive.restore = async (...args) => {
      const n = ++calls;
      if (n > 1 && n <= 4) await secondEnded;
      await restore(...args);
      if (n > 1) return;
      second = await folder("d").catch((e) => e);
      done();
    };
    expect(await folder("d")).toEqual(renamed("d (restored)", 5));
    expect(second).toEqual(renamed("d (restored)", 5));
    expect(Object.keys(all()).sort()).toEqual(
      ["d/new", ...[1, 2, 3, 4, 5].map((n) => `d (restored)/${n}`)].sort(),
    );
  });

  test.each<[string, (s: Made, to: string) => Promise<unknown>, string]>([
    ["another file is made", (s, to) => s.save(to, "new"), "a.md"],
    ["a folder is made", (s, to) => s.save(`${to}/in.md`, "new"), "a.md/in.md"],
  ])("when %s at the name meanwhile, a file comes back beside it", async (_, change, other) => {
    const s = await made(["a.md"]);
    await s.remove("a.md");
    s.meanwhile(1, (to) => change(s, to));
    expect(await s.file("a.md")).toEqual(renamed("a (restored).md"));
    expect(s.all()).toEqual({ [other]: "new", "a (restored).md": "content of a.md" });
  });

  test("when another file takes the place of one of a folder's meanwhile, that one stays and is counted", async () => {
    const { save, remove, folder, all, meanwhile } = await made(["d/a.md"]);
    await remove("d");
    meanwhile(1, (to) => save(to, "new"));
    expect(await folder("d")).toEqual(at("d", { failed: 1 }));
    expect(all()).toEqual({ "d/a.md": "new" });
  });

  test("at its own path a file is tried three times while the name is used and free again", async () => {
    const used = async (s: Made, to: string) => {
      await s.save(to, "new");
      await s.drive.remove(to);
    };
    const works = await made(["a.md"]);
    await works.remove("a.md");
    works.meanwhile(2, (to) => used(works, to));
    expect(await works.file("a.md")).toEqual(at("a.md"));
    expect(await works.now("a.md")).toBe("content of a.md");

    const refused = await made(["a.md", "d/b.md"]);
    await refused.remove("a.md");
    await refused.remove("d");
    const tries = refused.meanwhile(6, (to) => used(refused, to));
    await expect(refused.file("a.md")).rejects.toMatchObject(KEEPS_CHANGING);
    expect(tries()).toBe(3);
    expect(await refused.folder("d")).toEqual(at("d", { failed: 1 }));
    expect(tries()).toBe(6);
    expect(refused.all()).toEqual({});
  });

  test("when another name is used meanwhile, the next one is taken", async () => {
    const s = await made(["a.md"]);
    await s.remove("a.md");
    await s.save("a.md", "another");
    s.meanwhile(1, async (to) => {
      await s.save(to, "new");
      await s.drive.remove(to);
    });
    expect(await s.file("a.md")).toEqual(renamed("a (restored 2).md"));
  });

  test("another name that was used and is free is taken", async () => {
    const { save, remove, file } = await made(["a.md"]);
    await remove("a.md");
    await save("a (restored).md", "new");
    await remove("a (restored).md");
    await save("a.md", "another");
    expect(await file("a.md")).toEqual(renamed("a (restored).md"));
  });

  test.each([
    ["at its path", false, "d"],
    ["under another name", true, "d (restored)"],
  ])(
    "a folder of which one file fails is restored %s, and again brings that one",
    async (_, taken, to) => {
      const paths = Array.from({ length: 12 }, (_, i) => `d/${i}.md`);
      const { drive, save, remove, folder, all, at: abs } = await made(paths);
      await remove("d");
      if (taken) await save("d/new.md", "new");
      const { restore } = drive;
      let fails = true;
      drive.restore = async (path, ...rest) => {
        if (fails && path === abs("d/5.md")) throw new DriveError(413, "too_large", "no");
        return restore(path, ...rest);
      };
      const inFolder = () =>
        Object.keys(all()).filter((p) => p.startsWith(`${to}/`) && p !== "d/new.md");
      expect(await folder("d")).toEqual(at(to, { renamed: taken, files: 12, failed: 1 }));
      expect(inFolder()).toHaveLength(11);
      fails = false;
      expect(await folder("d")).toEqual(at(to, { renamed: taken, files: 12 }));
      expect(inFolder()).toHaveLength(12);
      expect(Object.keys(all())).toHaveLength(taken ? 13 : 12);
    },
  );

  test.each([[false], [true]])(
    "a folder of which every file fails is answered with its own path and all its files (name taken: %s)",
    async (taken) => {
      const { drive, save, move, remove, folder, all } = await made(["d/a.md", "d/b.md", "d/c.md"]);
      // Of the two files that were deleted at `d/c.md`, the newer one exists elsewhere.
      await remove("d/c.md");
      await save("d/c.md", "newer");
      await remove("d");
      await folder("d");
      await move("d/c.md", "moved.md");
      await remove("d");
      if (taken) await save("d/new.md", "new");
      const before = all();
      const { restore } = drive;
      drive.restore = async () => {
        throw new DriveError(413, "too_large", "no");
      };
      expect(await folder("d")).toEqual(at("d", { files: 3, failed: 3 }));
      expect(all()).toEqual(before);
      drive.restore = restore;
      expect(await folder("d")).toEqual(taken ? renamed("d (restored)", 2) : at("d", { files: 3 }));
    },
  );

  test("a folder's missing file that fails again is counted where the others are", async () => {
    const { drive, save, remove, folder, at: abs } = await made(["d/a.md", "d/b.md"]);
    await remove("d");
    await save("d/new.md", "new");
    const { restore } = drive;
    drive.restore = async (path, ...rest) => {
      if (path === abs("d/b.md")) throw new DriveError(413, "too_large", "no");
      return restore(path, ...rest);
    };
    for (let n = 0; n < 2; n++)
      expect(await folder("d")).toEqual(at("d (restored)", { renamed: true, files: 2, failed: 1 }));
  });

  test("files that another restore brings back meanwhile count as back", async () => {
    const s = await made(["d/a.md", "d/b.md"]);
    const { drive, save, remove, deleteOf, folder, at: abs } = s;
    await remove("d");
    const id = await deleteOf("d/a.md");
    await save("d/new.md", "new");
    const { find, restore } = drive;
    let looks = 0;
    drive.find = async (ids) => {
      // After the look for the folder's name.
      if (++looks === 2) await restore(abs("d/a.md"), id - 1, { to: abs("d (restored)/a.md") });
      return find(ids);
    };
    drive.restore = async () => {
      throw new DriveError(413, "too_large", "no");
    };
    expect(await folder("d")).toEqual(at("d (restored)", { renamed: true, files: 2, failed: 1 }));
  });

  test.each(["repo", "repo/.git"])(
    "%s, restored without one file of its .git folder, gets that file when it is restored again",
    async (path) => {
      const paths = ["repo/.git/HEAD", "repo/.git/refs/main", "repo/a.ts"];
      const { drive, history, remove, file, listed, row, all, at: abs } = await made(paths);
      const before = all();
      const files = path === "repo" ? 3 : 2;
      await remove(path);
      const pressed = await row(path);
      const again = () => history.restoreDeleted(path.split("/"), pressed);
      const { restore } = drive;
      drive.restore = async (from, ...rest) => {
        if (from === abs("repo/.git/HEAD")) throw new DriveError(413, "too_large", "no");
        return restore(from, ...rest);
      };
      expect(await again()).toEqual(at(path, { files, failed: 1 }));
      drive.restore = restore;
      expect(await listed()).toEqual([]);
      await expect(file("repo/.git/HEAD")).rejects.toMatchObject(NOTHING);
      expect(await again()).toEqual(at(path, { files }));
      expect(all()).toEqual(before);
    },
  );

  test("a folder's row brings back nothing that was deleted after it", async () => {
    const { history, save, remove, row, all } = await made(["d/a.md", "d/b.md"]);
    await remove("d");
    const first = await row("d");
    await save("d/later.md", "later");
    await save("d/stays.md", "stays");
    await remove("d/later.md");
    // The folder that is there is another one, so it goes beside it.
    expect(await history.restoreDeleted(["d"], first)).toEqual(renamed("d (restored)", 2));
    expect(all()).toEqual({
      "d (restored)/a.md": "content of d/a.md",
      "d (restored)/b.md": "content of d/b.md",
      "d/stays.md": "stays",
    });
  });

  test("a folder's row brings back nothing that was restored and deleted again after it", async () => {
    const s = await made(["d/a.md", "d/b.md", "d/c.md"]);
    const { drive, history, remove, row, listed, all, at: abs } = s;
    await remove("d");
    const first = await row("d");
    const { restore } = drive;
    drive.restore = async (from, ...rest) => {
      if (from === abs("d/b.md")) throw new DriveError(413, "too_large", "no");
      return restore(from, ...rest);
    };
    const press = () => history.restoreDeleted(["d"], first);
    expect(await press()).toEqual(at("d", { files: 3, failed: 1 }));
    drive.restore = restore;
    await remove("d/a.md");
    expect(await press()).toEqual(at("d", { files: 2 }));
    expect(all()).toEqual({ "d/b.md": "content of d/b.md", "d/c.md": "content of d/c.md" });
    expect(await listed()).toEqual(["d/a.md"]);
  });

  test("the rest of a folder goes into the one that is there, without what was deleted there since", async () => {
    const { history, save, remove, file, row, all } = await made(["d/a.md", "d/b.md"]);
    await remove("d");
    const first = await row("d");
    await file("d/a.md");
    await save("d/later.md", "later");
    await remove("d/later.md");
    expect(await history.restoreDeleted(["d"], first)).toEqual(at("d", { files: 2 }));
    expect(all()).toEqual({ "d/a.md": "content of d/a.md", "d/b.md": "content of d/b.md" });
  });

  test("a folder also has files that were deleted in it earlier", async () => {
    const { save, remove, press, all } = await made(["repo/old.ts", "repo/.git/HEAD"]);
    const before = all();
    await remove("repo/old.ts");
    await save("repo/.git/HEAD", "content of repo/.git/HEAD");
    await save("repo/new.ts", "new");
    await remove("repo");
    expect(await press("repo")).toEqual(at("repo", { files: 3 }));
    expect(all()).toEqual({ ...before, "repo/new.ts": "new" });
  });

  test("a folder of which the drive fails a file has the others and that failure as the answer, and again brings the missing one", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `d/${i}.md`);
    const { drive, remove, folder, all, at: abs } = await made(paths);
    await remove("d");
    const { restore } = drive;
    drive.restore = async (path, ...rest) => {
      // The drive did the second one all the same.
      if (path === abs("d/1.md")) await restore(path, ...rest);
      if (path === abs("d/0.md") || path === abs("d/1.md"))
        throw new DriveError(500, "internal", "failed");
      return restore(path, ...rest);
    };
    await expect(folder("d")).rejects.toMatchObject({
      status: 502,
      code: "drive_error",
      cause: { status: 500 },
    });
    expect(Object.keys(all())).toHaveLength(11);
    drive.restore = restore;
    expect(await folder("d")).toEqual(at("d", { files: 12 }));
    expect(all()).toEqual(Object.fromEntries(paths.map((path) => [path, `content of ${path}`])));
  });

  test("a drive that stops answering ends a folder's restore once those that run have ended, and again brings the rest", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `d/${i}.md`);
    const { drive, remove, folder, all, at: abs } = await made(paths);
    await remove("d");
    const { restore } = drive;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fails = true;
    let running = 0;
    drive.restore = async (path, ...rest) => {
      if (!fails) return restore(path, ...rest);
      if (path === abs("d/11.md")) throw new DriveError(502, "connection_lost", "lost");
      running++;
      await held;
      await restore(path, ...rest);
      running--;
    };
    let ended = false;
    const first = folder("d")
      .catch((e) => e)
      .finally(() => {
        ended = true;
      });
    await vi.waitFor(() => expect(running).toBe(3));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(ended).toBe(false);
    release();
    expect(await first).toMatchObject({ status: 503, code: "files_unreachable" });
    expect(running).toBe(0);
    expect(Object.keys(all())).toHaveLength(3);
    fails = false;
    expect(await folder("d")).toEqual(at("d", { files: 12 }));
    expect(Object.keys(all())).toHaveLength(12);
  });

  test("a folder's restore ends when the files can't be reached any more, and makes no folder", async () => {
    const { drive, remove, folder } = await made(["d/1", "d/2", "d/3", "d/4", "d/5", "d/6"]);
    await remove("d");
    const { restore } = drive;
    let n = 0;
    drive.restore = async (...args) => {
      await restore(...args);
      if (++n === 4) await drive.move(root, "/agents/ada/moved");
    };
    expect(await failure(folder("d"))).toMatchObject({ code: "files_unreachable" });
    expect(await drive.stat(root)).toBeUndefined();
  });

  test("a file that may still land is the failure of a folder's restore, also when the files then can't be reached", async () => {
    const { drive, remove, folder } = await made(["d/1", "d/2", "d/3", "d/4", "d/5", "d/6"]);
    await remove("d");
    const { restore } = drive;
    let n = 0;
    drive.restore = async (...args) => {
      if (++n === 1) throw new DriveError(500, "internal", "failed");
      await restore(...args);
      if (n === 4) await drive.move(root, "/agents/ada/moved");
    };
    expect(await failure(folder("d"))).toMatchObject({ cause: { status: 500 } });
  });

  test("the temporary file of a save isn't restored, but a file that was deleted at its name is", async () => {
    const s = await made(["d/a.md", "d/x.tmp"]);
    const { remove, file, folder, all, at: abs } = s;
    const drive = s.drive as ReturnType<typeof createFakeDrive>;
    await remove("d/x.tmp");
    const id = await s.deleteOf("d/x.tmp");
    const saveOver = () =>
      drive.saveByRename(abs("d/a.md"), Buffer.from("saved"), { tmp: "x.tmp" });
    saveOver();
    drive.saveByRename(abs("d/a.md"), Buffer.from("saved"), { tmp: "only.tmp" });
    for (const path of ["d/only.tmp", "d/x.tmp"])
      await expect(file(path)).rejects.toMatchObject(NOTHING);
    expect(await file("d/x.tmp", id)).toEqual(at("d/x.tmp"));
    expect(all()).toEqual({ "d/a.md": "saved", "d/x.tmp": "content of d/x.tmp" });
    await remove("d/x.tmp");
    saveOver();
    await remove("d");
    expect(await folder("d")).toEqual(at("d", { files: 2 }));
    expect(all()).toEqual({ "d/a.md": "saved", "d/x.tmp": "content of d/x.tmp" });
  });

  test("the temporary file of a save isn't restored when the log has it on a later page", async () => {
    const s = await made(["x.tmp", "real.md", "a.md", "other.md"]);
    const { drive, save, remove, file, deleteOf, at: abs } = s;
    await save("a.md", "content of x.tmp");
    await save("other.md", "other");
    await remove("x.tmp");
    await remove("real.md");
    const [saved, gone] = [await drive.lastChangeId(abs("a.md")), await deleteOf("x.tmp")];
    const { changes } = drive;
    // The first page of the writes is empty, and each one after it has one row.
    let first = true;
    drive.changes = async (path, o) => {
      const page = await changes(path, o);
      const found = page.changes.map((c) =>
        c.id === saved || c.id === gone ? { ...c, operation: "a save" } : c,
      );
      if (o?.op !== "write") return { ...page, changes: found };
      if (first) {
        first = false;
        return { changes: [], next: o.cursor };
      }
      const next = found.length > 1 ? found[0]?.id : page.next;
      return next === undefined ? { changes: found } : { changes: found.slice(0, 1), next };
    };
    await expect(file("x.tmp", gone)).rejects.toMatchObject(NOTHING);
    first = true;
    expect(await file("real.md")).toEqual(at("real.md"));
  });

  test("what was deleted up to the folder's newest purge, or over 30 days ago, isn't restored", async () => {
    const { drive, save, remove, file, folder, all } = await made(["old.md", "d/old.md"]);
    await remove("old.md");
    await remove("d");
    await drive.purge(root);
    for (const call of await outcomes([file("old.md"), folder("d"), file("d/old.md")]))
      expect(call).toMatchObject(NOTHING);
    await save("d/new.md", "new");
    await remove("d");
    expect(await folder("d")).toEqual(at("d"));
    expect(all()).toEqual({ "d/new.md": "new" });
    await remove("d");
    vi.advanceTimersByTime(31 * 24 * 3_600_000);
    await expect(folder("d")).rejects.toMatchObject(NOTHING);
  });

  test("a file whose content the drive has let go isn't kept any more", async () => {
    const { drive, remove, file, folder, all, at: abs } = await made(["a.md", "d/b.md", "d/c.md"]);
    for (const path of ["a.md", "d"]) await remove(path);
    for (const path of ["a.md", "d/b.md"]) await drive.purge(abs(path));
    await expect(file("a.md")).rejects.toMatchObject(NOTHING);
    expect(await folder("d")).toEqual(at("d", { files: 2, failed: 1 }));
    expect(all()).toEqual({ "d/c.md": "content of d/c.md" });
  });

  test("nothing is restored in the folder Brownie keeps, or at a credential's path", async () => {
    const paths = [".brownie/x.md", ".codex-home/auth.json", ".codex-home/notes.md"];
    const { drive, history, remove, file, folder, all, at: abs } = await made(paths);
    await drive.remove(abs(".brownie/x.md"));
    await remove(".codex-home");
    for (const call of await outcomes([
      file(".brownie/x.md"),
      folder(".brownie"),
      file(".codex-home/auth.json"),
      history.restoreDeleted([], { kind: "file", id: 1 }),
      history.restoreDeleted([], { kind: "folder", id: Number.MAX_SAFE_INTEGER }),
    ]))
      expect(call).toMatchObject(NOTHING);
    expect(await folder(".codex-home")).toEqual(at(".codex-home"));
    expect(all()).toEqual({ ".codex-home/notes.md": "content of .codex-home/notes.md" });
  });

  test("nothing is restored from an old path that isn't the file's own any more", async () => {
    const {
      drive,
      save,
      remove,
      file,
      folder,
      all,
      at: abs,
    } = await made(["a.md", "d/b.md", "d/sub/c.md", "f/in.md", "f/deep/in.md", "o/b.md", "o/c.md"]);
    await remove("a.md");
    await remove("d");
    await remove("f");
    await save("f", "a file");
    await drive.link(abs("a.md"), abs("o/b.md"));
    await save("d/b.md/in.md", "in");
    await drive.link(abs("d/sub"), abs("o"));
    const before = all();
    for (const call of await outcomes([
      file("a.md"),
      file("d/sub/c.md"),
      file("f/in.md"),
      folder("f/deep"),
    ]))
      expect(call).toMatchObject(NOTHING);
    expect(all()).toEqual(before);
    expect(await folder("d")).toEqual(at("d (restored)", { renamed: true, files: 2, failed: 1 }));
    expect(all()).toEqual({ ...before, "d (restored)/b.md": "content of d/b.md" });
  });

  test("they are restored with a token for this folder only", async () => {
    const limits: (readonly string[])[] = [];
    const used: unknown[] = [];
    const { remove, file, folder } = await made(["a.md", "d/b.md"], (drive) => {
      const { within } = drive;
      drive.within = function (this: DriveClient, folders) {
        limits.push(folders);
        const limited = within.call(this, folders);
        const { restore } = limited;
        limited.restore = async (path, ...rest) => {
          used.push(path);
          return restore(path, ...rest);
        };
        return limited;
      };
    });
    await remove("a.md");
    await remove("d");
    await file("a.md");
    await folder("d");
    expect(used).toEqual([`${root}/a.md`, `${root}/d/b.md`]);
    expect(new Set(limits.flat())).toEqual(new Set([root]));
  });

  test.each([[false], [true]])(
    "a restored file has the versions it had here (saved here: %s)",
    async (saved) => {
      const s = await made([]);
      const own = `${OTHER}/m.md`;
      await s.save(own, "one");
      await s.save(own, "two");
      await s.move(own, "m.md");
      if (saved) await s.save("m.md", "three");
      const here = saved ? ["three", "two"] : ["two"];
      const listed = await s.ids("m.md");
      const others = (await s.kept("m.md")).filter((id) => !listed.includes(id));
      vi.advanceTimersByTime(60_000);
      await s.drive.as("person-2").remove(s.at("m.md"));
      const { entries } = await s.history.deleted();
      expect(entries).toEqual([
        {
          path: "m.md",
          kind: "file",
          id: await s.deleteOf("m.md"),
          files: 1,
          at: new Date().toISOString(),
          by: { ref: "ref-second" },
        },
      ]);
      expect(await s.file("m.md")).toEqual(at("m.md"));
      expect(await s.now("m.md")).toBe(here[0]);
      expect(await s.contents("m.md")).toEqual([here[0], ...here]);
      expect(others.length).toBeGreaterThan(0);
      for (const id of others) await s.refusedAll("m.md", id);
    },
  );
});

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("history in %s while its files can't be used", (_, root) => {
  const calls: [string, (h: FolderHistory, id: number) => Promise<unknown>][] = [
    ["the list", (h) => h.versions(["a.md"])],
    ["opening a version", (h, id) => h.openVersion(["a.md"], id)],
    ["a version's bytes", (h, id) => h.rawVersion(["a.md"], id)],
    ["a restore", (h, id) => h.restoreVersion(["a.md"], id)],
    ["the deleted files", (h) => h.deleted()],
    ["a restore of a deleted file", (h) => h.restoreDeleted(["gone.md"], { kind: "file", id: 1 })],
    [
      "a restore of a deleted folder",
      (h, id) => h.restoreDeleted(["gone"], { kind: "folder", id }),
    ],
  ];
  const saved = async () => {
    const s = await setup(root);
    await s.save("a.md", "one");
    await s.save("a.md", "two");
    for (const path of ["gone.md", "gone/b.md"]) {
      await s.save(path, "gone");
      await s.drive.remove(s.at(path));
    }
    return { ...s, first: (await s.ids("a.md"))[1] as number };
  };

  test.each(calls)("%s is refused as blocked", async (_, call) => {
    const { history, state, first, now } = await saved();
    state.blocked = true;
    await expect(call(history, first)).rejects.toMatchObject({
      status: 409,
      code: "files_blocked",
      message: needsRepair(root.slice("/shared/".length)),
    });
    expect(await now("a.md")).toBe("two");
  });

  test.each(calls)("%s is unreachable when the folder isn't at its place", async (_, call) => {
    const { drive, history, away, first } = await saved();
    await drive.move(root, "/agents/ada/moved");
    expect(await failure(call(history, first))).toMatchObject({ code: "files_unreachable" });
    expect(away).toHaveBeenCalled();
  });

  test.each(calls)("%s is unreachable when the drive doesn't answer", async (_, call) => {
    const { drive, history, first, now } = await saved();
    const release = drive.holdAll();
    expect(await failure(call(history, first))).toMatchObject({
      status: 503,
      code: "files_unreachable",
    });
    release();
    expect(await now("a.md")).toBe("two");
  });
});
