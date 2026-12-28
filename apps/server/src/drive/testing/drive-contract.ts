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

    test("lastChange is the time of the newest change of those kinds in a folder, at any depth", async () => {
      const { drive, root } = fresh();
      const folder = `${root}/p`;
      const kinds = ["create", "write", "edit", "move", "delete", "restore"] as const;
      const last = () => drive.lastChange(folder, [...kinds]);
      expect(await last()).toBeUndefined();
      await drive.setAcl(folder, []);
      await drive.setAnchor(folder, "on");
      expect(await last()).toBeUndefined();

      const times: string[] = [];
      const after = async (change: () => Promise<unknown>) => {
        await sleep(20);
        await change();
        times.push((await last()) ?? "");
      };
      await after(() => drive.write(`${folder}/sub/a`, Buffer.from("one")));
      await after(() => drive.write(`${folder}/sub/a`, Buffer.from("two")));
      await after(() => drive.move(`${folder}/sub/a`, `${folder}/b`));
      await sleep(20);
      const then = new Date();
      await after(() => drive.remove(`${folder}/b`));
      await after(() => drive.restore(`${folder}/b`, then));
      await after(() => drive.move(`${folder}/b`, `${root}/out`));
      expect(new Set(times).size).toBe(6);
      expect(times).toEqual([...times].sort());

      await sleep(20);
      await drive.setAcl(folder, [{ principal: "user:u1", write: true }]);
      await drive.write(`${root}/beside`, Buffer.from("x"));
      expect(await last()).toBe(times[5]);
      expect(await drive.lastChange(folder, ["create"])).toBe(times[0]);
    });

    test("lastChangeId grows with each change in a folder, at any depth, and with no other", async () => {
      const { drive, root } = fresh();
      const folder = `${root}/p`;
      const last = () => drive.lastChangeId(folder);
      expect(await last()).toBeUndefined();
      const ids: number[] = [];
      for (const change of [
        () => drive.write(`${folder}/sub/a`, Buffer.from("one")),
        () => drive.write(`${folder}/sub/a`, Buffer.from("two")),
        () => drive.move(`${folder}/sub/a`, `${folder}/b`),
        () => drive.remove(`${folder}/b`),
      ]) {
        await change();
        ids.push((await last()) ?? 0);
      }
      expect(ids[0]).toBeGreaterThan(0);
      expect(new Set(ids).size).toBe(4);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      await drive.write(`${root}/beside`, Buffer.from("x"));
      expect(await last()).toBe(ids[3]);
    });

    test("setAcl on a missing folder creates it", async () => {
      const { drive, root } = fresh();
      await drive.setAcl(`${root}/team`, [{ principal: "user:u1", write: true }]);
      expect((await drive.stat(`${root}/team`))?.kind).toBe("dir");
    });

    test("setAcl answers with the folder's id, for a folder it makes and for one that is there", async () => {
      const { drive, root } = fresh();
      const made = await drive.setAcl(`${root}/made`, []);
      expect((await drive.stat(`${root}/made`))?.id).toBe(made.id);
      await drive.setAnchor(`${root}/anchored`, "on");
      const anchored = (await drive.stat(`${root}/anchored`))?.id;
      expect(anchored).toEqual(expect.any(String));
      expect(await drive.setAcl(`${root}/anchored`, [])).toEqual({ id: anchored });
      // A folder that is only there because a file is under it has no id until it gets a list.
      await drive.write(`${root}/implied/f`, Buffer.from("x"));
      expect((await drive.stat(`${root}/implied`))?.id).toBeNull();
      const { id } = await drive.setAcl(`${root}/implied`, []);
      expect((await drive.stat(`${root}/implied`))?.id).toBe(id);
    });

    test("setAcl on a link writes on its target, and answers with the target's id", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/target`, []);
      await drive.link(`${root}/l`, `${root}/target`);
      expect((await drive.stat(`${root}/l`))?.id).not.toBe(id);
      expect(await drive.setAcl(`${root}/l`, [])).toEqual({ id });
      expect((await drive.stat(`${root}/l`))?.kind).toBe("link");
    });

    test("removeAcl gives a file its folder's list again, also through a link, and says whether it had its own", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/d/f`, Buffer.from("x"));
      const { id } = await drive.setAcl(`${root}/d/f`, []);
      expect(await drive.removeAcl(`${root}/d/f`)).toBe(true);
      expect(await drive.removeAcl(`${root}/d/f`)).toBe(false);
      expect((await drive.stat(`${root}/d/f`))?.id).toBe(id);
      await drive.setAcl(`${root}/d/f`, []);
      await drive.link(`${root}/l`, `${root}/d/f`);
      expect(await drive.removeAcl(`${root}/l`)).toBe(true);
      expect(await drive.removeAcl(`${root}/d/f`)).toBe(false);
    });

    test("removeAcl at a path where nothing is, or where a file with a list was, removes none and makes nothing", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/d/f`, Buffer.from("x"));
      await drive.setAcl(`${root}/d/f`, []);
      await drive.move(`${root}/d/f`, `${root}/d/g`);
      expect(await drive.removeAcl(`${root}/d/f`)).toBe(false);
      expect(await drive.stat(`${root}/d/f`)).toBeUndefined();
      expect(await drive.removeAcl(`${root}/d/g`)).toBe(true);
    });

    test("removeAcl on a folder ends its id, and an empty one is gone", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/d`, []);
      await drive.write(`${root}/d/f`, Buffer.from("x"));
      expect(await drive.removeAcl(`${root}/d`)).toBe(true);
      expect(await drive.stat(`${root}/d`)).toMatchObject({ kind: "dir", id: null });
      expect(await drive.find([id])).toEqual(new Map());
      await drive.setAcl(`${root}/empty`, []);
      expect(await drive.removeAcl(`${root}/empty`)).toBe(true);
      expect(await drive.stat(`${root}/empty`)).toBeUndefined();
    });

    test("a path through a link leads into what it links to, and an entry has the path asked for", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/t/a`, Buffer.from("a"));
      const { id } = await drive.setAcl(`${root}/t/sub`, []);
      await drive.link(`${root}/l`, `${root}/t`);
      expect(await drive.stat(`${root}/l/sub`)).toMatchObject({ id, path: `${root}/l/sub` });
      expect((await drive.list(`${root}/l`)).map((e) => e.path)).toEqual([
        `${root}/l/a`,
        `${root}/l/sub`,
      ]);
      expect((await drive.read(`${root}/l/a`))?.body.toString()).toBe("a");
      expect(await drive.setAcl(`${root}/l/sub`, [])).toEqual({ id });
      await drive.write(`${root}/l/b`, Buffer.from("b"));
      await drive.setAnchor(`${root}/l/c`, "on");
      await drive.move(`${root}/l/a`, `${root}/l/moved`);
      await drive.remove(`${root}/l/b`);
      await drive.removeFolder(`${root}/l/sub`);
      expect((await drive.list(`${root}/t`)).map((e) => e.name).sort()).toEqual(["c", "moved"]);
      expect((await drive.stat(`${root}/l`))?.kind).toBe("link");
    });

    test("nothing goes below a file", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/f`, Buffer.from("f"));
      for (const call of [
        () => drive.setAcl(`${root}/f/x`, []),
        () => drive.setAnchor(`${root}/f/x`, "on"),
        () => drive.write(`${root}/f/x`, Buffer.from("x")),
        () => drive.list(`${root}/f`),
      ])
        await expect(call()).rejects.toMatchObject({ status: 409, code: "not_a_directory" });
      expect((await drive.read(`${root}/f`))?.body.toString()).toBe("f");
    });

    test("a list on a closed folder inside leaves the folder's id, and it moves and goes with the folder", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/p`, []);
      const guard = await drive.setAcl(`${root}/p/.g`, []);
      expect(await drive.setAcl(`${root}/p/.g`, [])).toEqual(guard);
      expect((await drive.list(`${root}/p`)).map((e) => [e.name, e.kind, e.id])).toEqual([
        [".g", "dir", guard.id],
      ]);
      expect(await drive.list(`${root}/p/.g`)).toEqual([]);
      await drive.move(`${root}/p`, `${root}/q`);
      const at = await drive.find([id, guard.id]);
      expect([at.get(id)?.path, at.get(guard.id)?.path]).toEqual([`${root}/q`, `${root}/q/.g`]);
      await drive.removeFolder(`${root}/q`);
      expect(await drive.find([id, guard.id])).toEqual(new Map());
    });

    test("setAnchor goes to what a link links to, and a file refuses it", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/target`, []);
      await drive.link(`${root}/l`, `${root}/target`);
      await drive.setAnchor(`${root}/l`, "on");
      expect((await drive.stat(`${root}/l`))?.kind).toBe("link");
      expect((await drive.stat(`${root}/target`))?.id).toBe(id);
      await drive.write(`${root}/f`, Buffer.from("x"));
      await expect(drive.setAnchor(`${root}/f`, "on")).rejects.toMatchObject({ status: 400 });
      expect((await drive.stat(`${root}/f`))?.kind).toBe("file");
    });

    test("a file with a list of its own leaves nothing behind when it moves", async () => {
      const { drive, root } = fresh();
      await drive.write(`${root}/f`, Buffer.from("x"));
      const { id } = await drive.setAcl(`${root}/f`, []);
      await drive.move(`${root}/f`, `${root}/g`);
      expect(await drive.stat(`${root}/f`)).toBeUndefined();
      expect((await drive.stat(`${root}/g`))?.id).toBe(id);
    });

    test("list shows an empty subfolder and a hidden file, so a folder without entries holds nothing", async () => {
      const { drive, root } = fresh();
      await drive.setAcl(`${root}/a/sub`, []);
      await drive.write(`${root}/b/.hidden`, Buffer.from("x"));
      await drive.setAcl(`${root}/c`, []);
      const names = async (p: string) => (await drive.list(`${root}/${p}`)).map((e) => e.name);
      expect([await names("a"), await names("b"), await names("c")]).toEqual([
        ["sub"],
        [".hidden"],
        [],
      ]);
    });

    test("find follows a folder to its new place, and a list written on its old path makes another folder", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/a`, []);
      await drive.write(`${root}/a/f`, Buffer.from("x"));
      await drive.move(`${root}/a`, `${root}/b`);
      const found = await drive.find([id]);
      expect(found.get(id)).toMatchObject({ id, path: `${root}/b`, kind: "dir" });
      expect((await drive.setAcl(`${root}/a`, [])).id).not.toBe(id);
      expect((await drive.find([id])).get(id)?.path).toBe(`${root}/b`);
    });

    test("find answers several ids at once and leaves out a deleted folder's and an unknown one", async () => {
      const { drive, root } = fresh();
      const a = await drive.setAcl(`${root}/a`, []);
      const b = await drive.setAcl(`${root}/b`, []);
      const gone = await drive.setAcl(`${root}/gone`, []);
      await drive.removeFolder(`${root}/gone`);
      const found = await drive.find([a.id, gone.id, b.id, randomUUID()]);
      expect([...found].map(([id, e]) => [id, e.path]).sort()).toEqual(
        [
          [a.id, `${root}/a`],
          [b.id, `${root}/b`],
        ].sort(),
      );
      expect((await drive.setAcl(`${root}/gone`, [])).id).not.toBe(gone.id);
      expect(await drive.find([])).toEqual(new Map());
    });

    test("move to a taken place is refused and leaves both, whether a list, an anchor or a file made it", async () => {
      const { drive, root } = fresh();
      const { id } = await drive.setAcl(`${root}/a`, []);
      await drive.setAcl(`${root}/listed`, []);
      await drive.setAnchor(`${root}/anchored`, "on");
      await drive.write(`${root}/implied/f`, Buffer.from("x"));
      await drive.write(`${root}/file`, Buffer.from("x"));
      for (const taken of ["listed", "anchored", "implied", "file"])
        await expect(drive.move(`${root}/a`, `${root}/${taken}`), taken).rejects.toMatchObject({
          status: 409,
          code: "already_exists",
        });
      expect((await drive.find([id])).get(id)?.path).toBe(`${root}/a`);
      expect((await drive.read(`${root}/implied/f`))?.body.toString()).toBe("x");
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

    test("purge removes what a file was before, and everything of a file that is gone, but not what is there", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(root, "on");
      for (const name of ["kept", "gone"]) await drive.write(`${root}/${name}`, Buffer.from("1"));
      const first = await drive.lastChangeId(`${root}/kept`);
      await sleep(50);
      const at = new Date();
      await sleep(50);
      await drive.write(`${root}/kept`, Buffer.from("2"));
      await drive.remove(`${root}/gone`);

      // Up to the first change, which stays.
      await drive.purge(root, { before: first });
      await drive.restore(`${root}/gone`, at);
      await drive.remove(`${root}/gone`);
      await drive.purge(root);

      await expect(drive.restore(`${root}/gone`, at)).rejects.toMatchObject({ status: 404 });
      await expect(drive.restore(`${root}/kept`, at)).rejects.toMatchObject({ status: 404 });
      expect((await drive.read(`${root}/kept`))?.body.toString()).toBe("2");
    });

    test("purge before a change tells versions apart that were made right after each other", async () => {
      const { drive, root } = fresh();
      await drive.setAnchor(root, "on");
      const names = ["a", "b", "c"];
      for (const name of names) await drive.write(`${root}/${name}`, Buffer.from(name));
      const second = await drive.lastChangeId(`${root}/b`);
      await sleep(50);
      const at = new Date();
      await sleep(50);
      for (const name of names) await drive.remove(`${root}/${name}`);

      await drive.purge(root, { before: second });

      await expect(drive.restore(`${root}/a`, at)).rejects.toMatchObject({ status: 404 });
      for (const name of ["b", "c"]) {
        await drive.restore(`${root}/${name}`, at);
        expect((await drive.read(`${root}/${name}`))?.body.toString()).toBe(name);
      }
    });

    test("glob finds the files at any depth and no folders, and none in a missing folder", async () => {
      const { drive, root } = fresh();
      await drive.setAcl(`${root}/empty`, []);
      await drive.write(`${root}/a.md`, Buffer.from("a"));
      await drive.write(`${root}/.hidden/deep/b.md`, Buffer.from("b"));
      const { paths, complete } = await drive.glob(root, "**");
      expect(paths.sort()).toEqual([`${root}/.hidden/deep/b.md`, `${root}/a.md`]);
      expect(complete).toBe(true);
      expect(await drive.glob(`${root}/none`, "**")).toEqual({ paths: [], complete: true });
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
  removeAcl: (d, { at }) => d.removeAcl(at),
  "setAnchor on the folder": (d, { at }) => d.setAnchor(at, "off"),
  "setAnchor on a new folder": (d, { at }) => d.setAnchor(`${at}/new`, "off"),
  restore: (d, { at, then }) => d.restore(`${at}/f`, then),
};
const READS = ["read", "readStream"];
const REFUSED = { status: 403, code: "outside_folder", message: DRIVE_OUTSIDE_FOLDER };

function withinContract<D extends DriveClient>(make: () => D, { settingsOf }: ContractOptions<D>) {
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
      removeAcl: () => a.removeAcl(file),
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
    const real = `${root}/${place === "a/in" ? "a/sub" : place}`;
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

  test("a client for a person's action has the same limit, in either order", async () => {
    const { drive, root } = await setup();
    const folder = `${root}/a`;
    for (const a of [drive.as("p1").within([folder]), drive.within([folder]).as("p1")]) {
      await a.write(`${folder}/f`, Buffer.from("by p1"));
      expect(await text(drive, `${folder}/f`)).toBe("by p1");
      for (const p of [`${root}/b/f`, `${folder}/out/f`])
        await expect(a.write(p, Buffer.from("x"))).rejects.toMatchObject(REFUSED);
    }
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

  test("a write and a copy set the executable flag, and a lookup by id shows it", async () => {
    const { drive, root } = await setup();
    const a = drive.within([`${root}/a`]);
    await a.write(`${root}/a/run.sh`, Buffer.from("x"), { executable: true, ifNoneMatch: "*" });
    await a.copy(`${root}/a/run.sh`, `${root}/a/copy.sh`, { executable: true, ifNoneMatch: "*" });
    for (const name of ["run.sh", "copy.sh"]) {
      const id = (await drive.stat(`${root}/a/${name}`))?.id as string;
      expect((await a.find([id])).get(id)?.executable, name).toBe(true);
    }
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
