import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import {
  type AclEntry,
  DRIVE_NAME_REFUSED,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  type DriveClient,
  DriveError,
} from "../client.ts";

type ContractOptions<D> = {
  /** The list and history set on a path itself. */
  settingsOf: (drive: D, path: string) => Promise<Settings>;
  /** Whether the drive resolves a path below a link to a folder. The fake keeps such a path as it is. */
  followsFolderLinks: boolean;
};
type Settings = { list?: AclEntry[]; history?: "on" | "off" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The behaviours every DriveClient must have. It runs against real mindmount (`client.int.test.ts`) and against
 * the in-memory fake (`fake-drive.test.ts`), so the fake can't drift from the real drive.
 */
export function driveContract<D extends DriveClient>(make: () => D, options: ContractOptions<D>) {
  const fresh = () => ({ drive: make(), root: `/t-${randomUUID().slice(0, 8)}` });

  describe("the drive contract", () => {
    test("a write then a read returns the bytes and the same etag", async () => {
      const { drive, root } = fresh();
      const { etag } = await drive.write(`${root}/a b?.txt`, Buffer.from("hello"));
      const read = await drive.read(`${root}/a b?.txt`);
      expect(read?.body.toString()).toBe("hello");
      expect(read?.etag).toBe(etag);
      expect((await drive.stat(`${root}/a b?.txt`))?.etag).toBe(etag);
    });

    test("a stream write reads back and readStream reports its size", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/s.bin`, Readable.from([Buffer.from("ab"), Buffer.from("cde")]));
      const s = await drive.readStream(`${root}/s.bin`);
      const chunks: Buffer[] = [];
      if (!s) throw new Error("missing");
      for await (const c of s.body as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
      expect(Buffer.concat(chunks).toString()).toBe("abcde");
      expect(s.size).toBe(5);
    });

    test("a missing path reads and stats as undefined", async () => {
      const { drive, root } = fresh();
      expect(await drive.read(`${root}/nope`)).toBeUndefined();
      expect(await drive.readStream(`${root}/nope`)).toBeUndefined();
      expect(await drive.stat(`${root}/nope`)).toBeUndefined();
    });

    test("ifMatch with a stale etag rejects with 412 and leaves the file", async () => {
      const { drive, root } = fresh();
      const first = await drive.write(`${root}/f`, Buffer.from("one"));
      await drive.write(`${root}/f`, Buffer.from("two"), { ifMatch: first.etag });
      await expect(
        drive.write(`${root}/f`, Buffer.from("three"), { ifMatch: first.etag }),
      ).rejects.toMatchObject({
        status: 412,
        code: "stale",
      });
      expect((await drive.read(`${root}/f`))?.body.toString()).toBe("two");
    });

    test("ifNoneMatch * refuses to overwrite an existing file", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/f`, Buffer.from("one"), { ifNoneMatch: "*" });
      await expect(
        drive.write(`${root}/f`, Buffer.from("two"), { ifNoneMatch: "*" }),
      ).rejects.toMatchObject({
        status: 412,
      });
    });

    test("move is atomic: the source 404s and the target reads", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/from.txt`, Buffer.from("m"));
      await drive.move(`${root}/from.txt`, `${root}/deep/er/to.txt`);
      expect(await drive.stat(`${root}/from.txt`)).toBeUndefined();
      expect((await drive.read(`${root}/deep/er/to.txt`))?.body.toString()).toBe("m");
    });

    test("move of a folder carries everything under it", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/a/x.jsonl`, Buffer.from("x"));
      await drive.write(`${root}/a/sub/y.jsonl`, Buffer.from("y"));
      await drive.move(`${root}/a`, `${root}/b/a`);
      expect(await drive.stat(`${root}/a`)).toBeUndefined();
      expect((await drive.read(`${root}/b/a/x.jsonl`))?.body.toString()).toBe("x");
      expect((await drive.read(`${root}/b/a/sub/y.jsonl`))?.body.toString()).toBe("y");
    });

    test("copy of one file leaves the source", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/a`, Buffer.from("c"));
      await drive.copy(`${root}/a`, `${root}/b`);
      expect((await drive.read(`${root}/a`))?.body.toString()).toBe("c");
      expect((await drive.read(`${root}/b`))?.body.toString()).toBe("c");
    });

    test("copy of a file whose name has a space and non-ASCII characters works", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/my fïle ünï.txt`, Buffer.from("u"));
      await drive.copy(`${root}/my fïle ünï.txt`, `${root}/copy ö.txt`);
      expect((await drive.read(`${root}/copy ö.txt`))?.body.toString()).toBe("u");
    });

    test("a file is executable when a write or a copy says so, and a rewrite keeps it", async () => {
      const { drive, root } = fresh();
      const bit = async (name: string) => (await drive.stat(`${root}/${name}`))?.executable;
      await drive.write(`${root}/run.sh`, Buffer.from("one"), { executable: true });
      await drive.write(`${root}/run.sh`, Buffer.from("two"));
      expect(await bit("run.sh")).toBe(true);
      await drive.copy(`${root}/run.sh`, `${root}/copy.sh`, { executable: true });
      expect(await bit("copy.sh")).toBe(true);
      await drive.copy(`${root}/run.sh`, `${root}/plain.sh`);
      expect(await bit("plain.sh")).toBe(false);
      await drive.write(`${root}/run.sh`, Buffer.from("two"), { executable: false });
      expect(await bit("run.sh")).toBe(false);
      expect((await drive.list(root)).find((e) => e.name === "copy.sh")?.executable).toBe(true);
    });

    test("list returns a folder's entries across pages and kinds", async () => {
      const { drive, root } = fresh();
      for (let i = 0; i < 5; i++) await drive.write(`${root}/d/f${i}`, Buffer.from("x"));
      await drive.write(`${root}/d/sub/g`, Buffer.from("x"));
      const entries = await drive.list(`${root}/d`);
      expect(entries.map((e) => `${e.name}:${e.kind}`).sort()).toEqual(
        ["f0:file", "f1:file", "f2:file", "f3:file", "f4:file", "sub:dir"].sort(),
      );
    });

    test("link to another folder resolves on stat with linkTarget", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/library/s/x/SKILL.md`, Buffer.from("s"));
      await drive.link(`${root}/agent/skills`, `${root}/library/s/x`);
      const entry = await drive.stat(`${root}/agent/skills`);
      expect(entry?.kind).toBe("link");
      expect(entry?.linkTarget).toBe(`${root}/library/s/x`);
      await drive.unlink(`${root}/agent/skills`);
      expect(await drive.stat(`${root}/agent/skills`)).toBeUndefined();
    });

    test("setAcl on a missing folder creates it", async () => {
      const { drive, root } = fresh();
      await drive.setAcl(`${root}/team`, [{ principal: "user:u1", write: true }]);
      expect((await drive.stat(`${root}/team`))?.kind).toBe("dir");
    });

    test("setAnchor on a missing folder creates it", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(`${root}/hist`, "on");
      expect((await drive.stat(`${root}/hist`))?.kind).toBe("dir");
    });

    test("restore at a time before a delete brings the file back", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(root, "on");
      await drive.write(`${root}/r.txt`, Buffer.from("before"));
      await sleep(50);
      const at = new Date();
      await sleep(50);
      await drive.remove(`${root}/r.txt`);
      expect(await drive.stat(`${root}/r.txt`)).toBeUndefined();
      await drive.restore(`${root}/r.txt`, at);
      expect((await drive.read(`${root}/r.txt`))?.body.toString()).toBe("before");
    });

    test("restore of a deleted folder brings back every file under it", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(root, "on");
      await drive.write(`${root}/d/a.txt`, Buffer.from("A"));
      await drive.write(`${root}/d/sub/b.txt`, Buffer.from("B"));
      await sleep(50);
      const at = new Date();
      await sleep(50);
      await drive.removeFolder(`${root}/d`);
      await drive.restore(`${root}/d`, at);
      expect((await drive.read(`${root}/d/a.txt`))?.body.toString()).toBe("A");
      expect((await drive.read(`${root}/d/sub/b.txt`))?.body.toString()).toBe("B");
    });

    test("restore of a deleted link rejects: a link keeps no history", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(root, "on");
      await drive.write(`${root}/t.txt`, Buffer.from("T"));
      await drive.link(`${root}/l`, `${root}/t.txt`);
      await sleep(50);
      const at = new Date();
      await sleep(50);
      await drive.unlink(`${root}/l`);
      await expect(drive.restore(`${root}/l`, at)).rejects.toMatchObject({ status: 404 });
      expect(await drive.stat(`${root}/l`)).toBeUndefined();
    });

    test("a write to a link writes its target, and the link stays", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/t.txt`, Buffer.from("T"));
      await drive.link(`${root}/l`, `${root}/t.txt`);
      await drive.write(`${root}/l`, Buffer.from("X"));
      expect((await drive.read(`${root}/t.txt`))?.body.toString()).toBe("X");
      expect((await drive.stat(`${root}/l`))?.kind).toBe("link");
    });

    test("a stream that fails mid-write rejects with its own error and leaves no file", async () => {
      const { drive, root } = fresh();
      async function* refusing() {
        yield Buffer.alloc(1024 * 1024, 1);
        throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
      }
      await expect(drive.write(`${root}/cut.bin`, Readable.from(refusing()))).rejects.toMatchObject(
        {
          status: 413,
          code: "too_large",
        },
      );
      expect(await drive.stat(`${root}/cut.bin`)).toBeUndefined();
    });

    test("setAcl on a file keeps it the same file", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/f.txt`, Buffer.from("f"));
      await drive.setAcl(`${root}/f.txt`, []);
      expect(await drive.stat(`${root}/f.txt`)).toMatchObject({ kind: "file", size: 1 });
      await drive.remove(`${root}/f.txt`);
      expect(await drive.stat(`${root}/f.txt`)).toBeUndefined();
    });

    test("restore of a path with no history rejects", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/n.txt`, Buffer.from("x"));
      await expect(
        drive.restore(`${root}/n.txt`, new Date(Date.now() - 3_600_000)),
      ).rejects.toMatchObject({
        status: 404,
      });
    });

    test("a refused name rejects with the drive's name message", async () => {
      const { drive, root } = fresh();
      const err = await drive.write(`${root}/${"a".repeat(300)}`, Buffer.from("x")).catch((e) => e);
      expect(err).toBeInstanceOf(DriveError);
      expect(err.message).toBe(DRIVE_NAME_REFUSED);
    });

    test("remove of a missing path resolves", async () => {
      const { drive, root } = fresh();
      await expect(drive.remove(`${root}/gone`)).resolves.toBeUndefined();
    });

    test("removeFolder of a missing folder resolves", async () => {
      const { drive, root } = fresh();
      await expect(drive.removeFolder(`${root}/gone`)).resolves.toBeUndefined();
    });

    test("removeFolder deletes the files under it", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/x/a`, Buffer.from("1"));
      await drive.write(`${root}/x/y/b`, Buffer.from("2"));
      await drive.removeFolder(`${root}/x`);
      expect(await drive.read(`${root}/x/a`)).toBeUndefined();
      expect(await drive.read(`${root}/x/y/b`)).toBeUndefined();
    });
  });

  describe("within", () => withinContract(make, options));
}

type Call = (drive: DriveClient, o: { at: string; root: string; then: Date }) => Promise<unknown>;

/** Every method that reads or changes something, on the folder `at` or on what it holds. */
const CALLS: Record<string, Call> = {
  read: (d, { at }) => d.read(`${at}/f`),
  readStream: async (d, { at }) => {
    const file = await d.readStream(`${at}/f`);
    file?.body.resume();
    return file;
  },
  "write to a file": (d, { at }) => d.write(`${at}/f`, Buffer.from("x")),
  "write of a new file": (d, { at }) => d.write(`${at}/new`, Buffer.from("x")),
  "copy from it": (d, { at, root }) => d.copy(`${at}/f`, `${root}/a/new`),
  "copy to it": (d, { at, root }) => d.copy(`${root}/a/f`, `${at}/new`),
  "move from it": (d, { at, root }) => d.move(`${at}/f`, `${root}/a/new`),
  "move to it": (d, { at, root }) => d.move(`${root}/a/f`, `${at}/new`),
  remove: (d, { at }) => d.remove(`${at}/f`),
  removeFolder: (d, { at }) => d.removeFolder(`${at}/sub`),
  link: (d, { at, root }) => d.link(`${at}/new`, `${root}/a/f`),
  unlink: (d, { at }) => d.unlink(`${at}/l`),
  "setAcl on the folder": (d, { at }) => d.setAcl(at, []),
  "setAcl on a file": (d, { at }) => d.setAcl(`${at}/f`, []),
  "setAcl on a new folder": (d, { at }) => d.setAcl(`${at}/new`, []),
  "setAnchor on the folder": (d, { at }) => d.setAnchor(at, "off"),
  "setAnchor on a new folder": (d, { at }) => d.setAnchor(`${at}/new`, "off"),
  restore: (d, { at, then }) => d.restore(`${at}/f`, then),
};
const READS = ["read", "readStream"];
const REFUSED = { status: 403, code: "outside_folder", message: DRIVE_OUTSIDE_FOLDER };

function withinContract<D extends DriveClient>(
  make: () => D,
  { settingsOf, followsFolderLinks }: ContractOptions<D>,
) {
  /** `a`, `ab` and `b` hold the same: a file with an older version, a folder, a link, a list and history. */
  const setup = async () => {
    const drive = make();
    const root = `/t-${randomUUID().slice(0, 8)}`;
    const folders = ["a", "ab", "b"];
    for (const name of folders) {
      const folder = `${root}/${name}`;
      await drive.setAcl(folder, [{ principal: "user:u1", write: false }]);
      await drive.setAnchor(folder, "on");
      await drive.write(`${folder}/f`, Buffer.from(`${name} before`));
      await drive.write(`${folder}/sub/f`, Buffer.from(`${name} sub`));
      await drive.link(`${folder}/l`, `${folder}/f`);
    }
    await sleep(20);
    const then = new Date();
    await sleep(20);
    for (const name of folders) await drive.write(`${root}/${name}/f`, Buffer.from(name));
    await drive.link(`${root}/a/out`, `${root}/b`);
    await drive.link(`${root}/a/out-file`, `${root}/b/f`);
    await drive.link(`${root}/a/out-twice`, `${root}/a/out`);
    await drive.link(`${root}/a/in`, `${root}/a/sub`);
    return { drive, root, then, a: drive.within([`${root}/a`]) };
  };
  /** Everything below `folder`: each entry with its content, its list and its history. */
  const everything = async (drive: D, folder: string): Promise<unknown[]> => {
    const found: unknown[] = [[folder, await settingsOf(drive, folder)]];
    for (const e of await drive.list(folder)) {
      if (e.kind === "dir") found.push(...(await everything(drive, e.path)));
      else {
        const body = e.kind === "file" ? (await drive.read(e.path))?.body.toString() : undefined;
        found.push([e.path, e.kind, e.etag, e.linkTarget, body, await settingsOf(drive, e.path)]);
      }
    }
    return found;
  };
  const text = async (drive: DriveClient, path: string) =>
    (await drive.read(path))?.body.toString();

  const places = { "another folder": "b", "a name that begins alike": "ab", "a link out": "a/out" };
  describe.each(Object.entries(places))("outside its folder, %s", (_, place) => {
    test.each(Object.entries(CALLS))("%s is refused and changes nothing", async (name, call) => {
      const { drive, root, then, a } = await setup();
      const o = { at: `${root}/${place}`, root, then };
      const before = await everything(drive, root);
      await expect(call(a, o)).rejects.toMatchObject(REFUSED);
      expect(await everything(drive, root)).toEqual(before);

      if (place === "a/out" && !followsFolderLinks) return;
      const answer = await call(drive, o);
      if (READS.includes(name)) expect(answer).toBeDefined();
      else expect(await everything(drive, root)).not.toEqual(before);
    });
  });

  test("a call on a link out of its folder is refused and changes nothing", async () => {
    const { drive, root, then, a } = await setup();
    const before = await everything(drive, root);
    const [f, out, file] = [`${root}/a/f`, `${root}/a/out`, `${root}/a/out-file`];
    const calls: Record<string, () => Promise<unknown>> = {
      "write to a folder": () => a.write(out, Buffer.from("x")),
      "write to a file": () => a.write(file, Buffer.from("x")),
      "write through two links": () => a.write(`${root}/a/out-twice/f`, Buffer.from("x")),
      read: () => a.read(file),
      readStream: () => a.readStream(file),
      "copy from it": () => a.copy(file, `${root}/a/new`),
      "copy to it": () => a.copy(f, file),
      setAcl: () => a.setAcl(file, []),
      restore: () => a.restore(file, then),
      "link to it": () => a.link(`${root}/a/new`, out),
      "link through it": () => a.link(`${root}/a/new`, `${out}/f`),
    };
    for (const [name, call] of Object.entries(calls))
      await expect.soft(call(), name).rejects.toMatchObject(REFUSED);
    expect(await everything(drive, root)).toEqual(before);
    await drive.write(`${root}/a/out-file`, Buffer.from("x"));
    expect(await text(drive, `${root}/b/f`)).toBe("x");
  });

  test("a refusal carries the client's own folders, without a link's target", async () => {
    const { root, a } = await setup();
    const refused = { ...REFUSED, folders: [`${root}/a`] };
    await expect(a.write(`${root}/a/out/f`, Buffer.from("x"))).rejects.toMatchObject(refused);
    await expect(a.link(`${root}/a/out/new`, `${root}/ab/f`)).rejects.toMatchObject(refused);
  });

  test("a long stream outside its folder is refused and leaves no file", async () => {
    const { drive, root, a } = await setup();
    const before = await everything(drive, root);
    const body = () => Readable.from(Array.from({ length: 16 }, () => Buffer.alloc(65_536, 1)));
    await expect(a.write(`${root}/b/new`, body())).rejects.toMatchObject(REFUSED);
    expect(await everything(drive, root)).toEqual(before);
    await a.write(`${root}/a/new`, body());
    expect((await drive.stat(`${root}/a/new`))?.size).toBe(16 * 65_536);
  });

  test.each(["a", "a/in"])("every method works in its folder, at %s", async (place) => {
    const { drive, root, a } = await setup();
    const at = `${root}/${place}`;
    await a.write(`${at}/one`, Buffer.from("1"));
    expect(await text(a, `${at}/one`)).toBe("1");
    const stream = await a.readStream(`${at}/one`);
    stream?.body.resume();
    expect(stream?.size).toBe(1);
    await a.copy(`${at}/one`, `${at}/two`);
    await a.move(`${at}/two`, `${at}/three`);
    expect(await text(drive, `${at}/three`)).toBe("1");
    await sleep(20);
    const then = new Date();
    await sleep(20);
    await a.remove(`${at}/one`);
    expect(await drive.stat(`${at}/one`)).toBeUndefined();
    await a.restore(`${at}/one`, then);
    expect(await text(drive, `${at}/one`)).toBe("1");

    const list: AclEntry[] = [{ principal: "user:u2", write: true }];
    await a.setAcl(`${at}/listed`, list);
    await a.setAnchor(`${at}/kept`, "off");
    const real = `${root}/${place === "a/in" && followsFolderLinks ? "a/sub" : place}`;
    expect(await settingsOf(drive, `${real}/listed`)).toMatchObject({ list });
    expect(await settingsOf(drive, `${real}/kept`)).toMatchObject({ history: "off" });
    await a.removeFolder(`${at}/listed`);
    expect(await drive.stat(`${at}/listed`)).toBeUndefined();
  });

  test("a link that leads out is still seen", async () => {
    const { root, a } = await setup();
    const link = { path: `${root}/a/out`, kind: "link", linkTarget: `${root}/b` };
    expect(await a.stat(`${root}/a/out`)).toMatchObject(link);
    expect(await a.list(`${root}/a`)).toContainEqual(expect.objectContaining(link));
  });

  test("a link in its folder to something outside is made, moved and deleted, and the target stays", async () => {
    const { drive, root, a } = await setup();
    await a.link(`${root}/a/new`, `${root}/b/f`);
    expect((await drive.stat(`${root}/a/new`))?.linkTarget).toBe(`${root}/b/f`);
    await a.move(`${root}/a/new`, `${root}/a/moved`);
    expect(await drive.stat(`${root}/a/new`)).toBeUndefined();
    expect((await drive.stat(`${root}/a/moved`))?.linkTarget).toBe(`${root}/b/f`);
    await a.unlink(`${root}/a/moved`);
    expect(await drive.stat(`${root}/a/moved`)).toBeUndefined();
    expect(await text(drive, `${root}/b/f`)).toBe("b");
  });

  test("a link is made only at a free path outside its target, and deleted only as a link", async () => {
    const { drive, root, a } = await setup();
    const before = await everything(drive, root);
    const [link, b] = [`${root}/a/out`, `${root}/b`];
    const taken = { status: 409, code: "already_exists" };
    const invalid = { status: 400, code: "invalid_request" };
    await expect.soft(a.link(`${b}/f`, `${b}/f`)).rejects.toMatchObject(taken);
    await expect.soft(a.link(link, `${b}/f`)).rejects.toMatchObject(taken);
    await expect.soft(a.move(`${root}/a/f`, link)).rejects.toMatchObject(taken);
    await expect.soft(a.link(`${b}/new`, b)).rejects.toMatchObject(invalid);
    await expect.soft(a.link(`${link}/new`, b)).rejects.toMatchObject(invalid);
    await expect.soft(a.remove(link)).rejects.toMatchObject(invalid);
    await expect.soft(a.removeFolder(link)).rejects.toMatchObject(invalid);
    expect(await everything(drive, root)).toEqual(before);
  });

  test("a folder covers neither a link to it from elsewhere nor, as a link, what it leads to", async () => {
    const { drive, root } = await setup();
    const path = `${root}/a/out/f`;
    for (const folder of ["b", "a/out"])
      await expect
        .soft(drive.within([`${root}/${folder}`]).write(path, Buffer.from("x")))
        .rejects.toMatchObject(REFUSED);
    expect(await text(drive, `${root}/b/f`)).toBe("b");
  });

  test("a client for no folders, or for folders of a limited one, isn't made", () => {
    const drive = make();
    expect(() => drive.within([])).toThrow("no folders");
    expect(() => drive.within(["/a"]).within(["/a/d"])).toThrow("already limited");
  });

  test.each([
    ["empty", () => ""],
    ["with a slash at the end", (root: string) => `${root}/b/`],
    ["without a slash at the start", (root: string) => `${root}/b`.slice(1)],
    ["with an empty segment", (root: string) => `${root}//b`],
    ["with a dot segment", (root: string) => `${root}/a/../b`],
  ])("a folder %s is refused for every method, also beside another", async (_, folderIn) => {
    const { drive, root, then, a } = await setup();
    const folder = folderIn(root);
    const before = await everything(drive, root);
    const refused = { status: 401, code: "unauthenticated" };
    for (const folders of [[folder], [`${root}/a`, folder]])
      for (const place of ["a", "b"])
        for (const [name, call] of Object.entries(CALLS))
          await expect
            .soft(call(drive.within(folders), { at: `${root}/${place}`, root, then }), name)
            .rejects.toMatchObject(refused);
    if (folder) await expect.soft(a.link(`${root}/a/new`, folder)).rejects.toMatchObject(refused);
    expect(await everything(drive, root)).toEqual(before);
  });

  test("several folders are each covered, and no other", async () => {
    const { drive, root } = await setup();
    const both = drive.within([`${root}/a`, `${root}/b`]);
    await both.copy(`${root}/a/f`, `${root}/b/g`);
    expect(await text(drive, `${root}/b/g`)).toBe("a");
    await both.write(`${root}/a/out/h`, Buffer.from("h"));
    expect(await text(drive, `${root}/a/out/h`)).toBe("h");
    await expect(both.write(`${root}/ab/f`, Buffer.from("x"))).rejects.toMatchObject(REFUSED);
    expect(await text(drive, `${root}/ab/f`)).toBe("ab");
  });
}
