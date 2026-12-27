import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { DRIVE_NAME_REFUSED, DRIVE_TOO_LARGE, type DriveClient, DriveError } from "../client.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The behaviours every DriveClient must have. It runs against real mindmount (`client.int.test.ts`) and against
 * the in-memory fake (`fake-drive.test.ts`), so the fake can't drift from the real drive.
 */
export function driveContract(make: () => DriveClient) {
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
}
