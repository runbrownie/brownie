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
/** Waits for the next clock minute if this one is about to end, so that the saves that follow can merge. */
const withinOneMinute = async () => {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 3000) await sleep(left + 100);
};

/**
 * The behaviours every DriveClient must have. It runs against real mindmount (`client.int.test.ts`) and against
 * the in-memory fake (`fake-drive.test.ts`), so the fake can't drift from the real drive.
 */
export function driveContract<D extends DriveClient>(make: () => D, options: ContractOptions<D>) {
  const fresh = () => ({ drive: make(), root: `/t-${randomUUID().slice(0, 8)}` });
  const { settingsOf } = options;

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
        () => drive.changes(`${root}/f/x`),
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

    /** A shared folder with a list and history, a file in it that is deleted, and the folder made again with a list. */
    async function deletedAndRemade(before: AclEntry[], after: AclEntry[], own?: AclEntry[]) {
      const { drive, root } = fresh();
      const file = `${root}/f.md`;
      await drive.setAcl(root, before);
      await drive.setAnchor(root, "on");
      await drive.write(file, Buffer.from("f"));
      if (own) await drive.setAcl(file, own);
      const at = new Date();
      await sleep(10);
      await drive.remove(file);
      await drive.removeFolder(root);
      await drive.setAcl(root, after);
      await drive.setAnchor(root, "on");
      return { drive, root, file, at };
    }
    const reader = (id: string, write = false): AclEntry => ({ principal: `user:${id}`, write });

    test.each([
      ["the same list", [reader("a", true)], [reader("a", true)], undefined],
      ["a list with less", [reader("a", true), reader("b")], [reader("a")], undefined],
      ["a list with one more", [reader("a")], [reader("a"), reader("b")], [reader("a")]],
      ["a list with more rights", [reader("a")], [reader("a", true)], [reader("a")]],
      ["another list after an empty one", [], [reader("a")], []],
    ])(
      "a deleted file restored into a folder made again with %s",
      async (_, before, after, kept) => {
        const { drive, file, at } = await deletedAndRemade(before, after);
        await drive.restore(file, at);
        expect((await settingsOf(drive, file)).list).toEqual(kept);
      },
    );

    test("a list that a restore gives a file is a row of the log, and can be removed", async () => {
      const { drive, root, file, at } = await deletedAndRemade([reader("a")], [reader("b")]);
      const mark = (await drive.lastChangeId(root)) ?? 0;
      await drive.restore(file, at);
      const id = (await drive.stat(file))?.id;
      const rows = (await drive.changes(root, { recursive: true, op: "acl" })).changes;
      expect(rows.filter((c) => c.id > mark).map((c) => [c.fileId, c.path])).toEqual([[id, file]]);
      expect(await drive.removeAcl(file)).toBe(true);
    });

    test("a deleted file restored to another name takes the list of its folder there", async () => {
      const { drive, root, file, at } = await deletedAndRemade([reader("a")], [reader("b")]);
      await drive.restore(file, at, { to: `${root}/g.md` });
      expect((await settingsOf(drive, `${root}/g.md`)).list).toBeUndefined();
    });

    test("a deleted file that had its own list gets it back, under another name too", async () => {
      const { drive, root, file, at } = await deletedAndRemade(
        [reader("a")],
        [reader("a")],
        [reader("c")],
      );
      await drive.restore(file, at, { to: `${root}/g.md` });
      expect((await settingsOf(drive, `${root}/g.md`)).list).toEqual([reader("c")]);
    });

    test("a deleted file restored into the folder it was in takes the folder's list of now", async () => {
      const { drive, root } = fresh();
      const file = `${root}/f.md`;
      await drive.setAcl(root, [reader("a")]);
      await drive.setAnchor(root, "on");
      await drive.write(file, Buffer.from("f"));
      const at = new Date();
      await sleep(10);
      await drive.remove(file);
      await drive.setAcl(root, [reader("a"), reader("b")]);
      await drive.restore(file, at);
      expect((await settingsOf(drive, file)).list).toBeUndefined();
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

  describe("history", () => historyContract(make));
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
  "restore to it": (d, { at, root, then }) => d.restore(`${root}/a/f`, then, { to: `${at}/new` }),
  "read at a change": async (d, { at, root }) =>
    d.read(`${at}/f`, { at: (await d.lastChangeId(root)) as number }),
};
const READS = ["read", "readStream", "read at a change"];
const REFUSED = { status: 403, code: "outside_folder", message: DRIVE_OUTSIDE_FOLDER };

/** What a project's history rests on. Every folder here keeps history. */
function historyContract<D extends DriveClient>(make: () => D) {
  const setup = async () => {
    const drive = make();
    const base = `/t-${randomUUID().slice(0, 8)}`;
    await drive.setAnchor(base, "on");
    const root = `${base}/proj`;
    const write = (path: string, body: string, by: DriveClient = drive) =>
      by.write(path, Buffer.from(body));
    const text = async (path: string, at?: number) =>
      (await drive.read(path, { at }))?.body.toString();
    const versions = async (path: string) => {
      const found = await drive.versions(path);
      if (!found) throw new Error(`no file at ${path}`);
      return found;
    };
    const last = async () => (await drive.lastChangeId(base)) as number;
    /** The rows of the log after `id`, oldest first, with paths below `base`. */
    const rows = async (id: number, folder = base) => {
      const { changes } = await drive.changes(folder, { recursive: true });
      const short = (p: string | null) => p?.slice(base.length) ?? null;
      return changes
        .filter((c) => c.id > id)
        .reverse()
        .map((c) => ({ ...c, path: short(c.path), oldPath: short(c.oldPath) }));
    };
    const deletes = async () =>
      (await drive.changes(base, { recursive: true, op: "delete" })).changes;
    return { drive, base, root, write, text, versions, last, rows, deletes };
  };

  test("a file's versions are newest first, each with where it was, who saved it and its size", async () => {
    const { drive, root, write, versions } = await setup();
    await write(`${root}/a.md`, "one", drive.as("person-1"));
    await write(`${root}/a.md`, "three", drive.as("person-2"));
    const [second, first] = await versions(`${root}/a.md`);
    expect(second).toMatchObject({ kind: "save", actor: "person-2", size: 5, hasContent: true });
    expect(first).toMatchObject({ kind: "create", actor: "person-1", size: 3, hasContent: true });
    expect(first?.path).toBe(`${root}/a.md`);
    expect(second?.id).toBeGreaterThan(first?.id as number);
    expect(second?.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(await drive.versions(`${root}/nope`)).toBeUndefined();
    expect(await drive.versions(root)).toBeUndefined();
  });

  test("saves merged into one version read and restore as its last content", async () => {
    const { drive, root, write, text, versions } = await setup();
    const file = `${root}/a.md`;
    await withinOneMinute();
    for (const body of ["one", "two", "three"]) await write(file, body);
    const found = await versions(file);
    expect(found.map((v) => v.kind)).toEqual(["save", "create"]);
    const [merged, first] = found.map((v) => v.id) as [number, number];
    expect(await text(file, merged)).toBe("three");
    expect(await text(file, first)).toBe("one");
    await write(file, "other", drive.as("person-1"));
    await drive.restore(file, merged, { to: file, overwrite: true });
    expect(await text(file)).toBe("three");
  }, 15_000);

  test("a merged version answers its last content at each of its saves, and from its first save on", async () => {
    const { drive, root, write, text, versions, last } = await setup();
    const file = `${root}/a.md`;
    await withinOneMinute();
    await write(file, "zero");
    await write(file, "one");
    await sleep(50);
    const between = new Date();
    await sleep(50);
    await write(file, "two");
    const second = await last();
    const [merged, first] = await versions(file);
    expect(merged?.id).toBeLessThan(second);
    expect(Date.parse(merged?.at as string)).toBeGreaterThan(between.getTime());
    expect(await versions(file)).toHaveLength(2);
    expect(await text(file, second)).toBe("two");
    expect(await text(file, first?.id)).toBe("zero");
    await write(file, "other", drive.as("person-1"));
    expect(await text(file, second)).toBe("two");
    // The file had `one` then.
    await drive.restore(file, between, { overwrite: true });
    expect(await text(file)).toBe("two");
  }, 15_000);

  test("a restore of the content the file has adds a `restore` row and no version", async () => {
    const { drive, root, write, versions, last, rows } = await setup();
    const file = `${root}/a.md`;
    await write(file, "one");
    const [first] = await versions(file);
    const mark = await last();
    await drive.restore(file, first?.id as number, { overwrite: true });
    expect(await rows(mark)).toMatchObject([
      { op: "restore", path: "/proj/a.md", restoredFrom: first?.id },
    ]);
    expect(await versions(file)).toEqual([first]);
  });

  test("a client for the folder reads a version at its path and restores it", async () => {
    const { drive, root, write, versions, text } = await setup();
    const file = `${root}/a.md`;
    await write(file, "one");
    await write(file, "two", drive.as("person-1"));
    await drive.move(file, `${root}/b.md`);
    const limited = drive.within([root]);
    const oldest = (await versions(`${root}/b.md`)).at(-1);
    const [path, at] = [oldest?.path as string, oldest?.id as number];
    expect((await limited.read(path, { at }))?.body.toString()).toBe("one");
    await limited.restore(path, at, { to: `${root}/b.md`, overwrite: true });
    expect(await text(`${root}/b.md`)).toBe("one");
  });

  test("a restore to just before a delete brings back the file as it was, with its versions", async () => {
    const { drive, root, write, text, versions, last, rows, deletes } = await setup();
    const file = `${root}/b.md`;
    await write(file, "b1");
    await write(`${root}/keep.md`, "k");
    const { id } = (await drive.stat(file)) ?? {};
    const mark = await last();
    await drive.remove(file);
    expect(await drive.versions(file)).toBeUndefined();
    const [deleted] = await deletes();
    await write(`${root}/keep.md`, "changed", drive.as("person-1"));

    await drive.restore(file, (deleted?.id as number) - 1);

    expect(await text(file)).toBe("b1");
    expect(await text(`${root}/keep.md`)).toBe("changed");
    expect((await drive.stat(file))?.id).toBe(id);
    const found = await versions(file);
    expect(found.map((v) => v.kind)).toEqual(["restore", "delete", "create"]);
    expect(found[1]).toMatchObject({ size: null, hasContent: false });
    const [gone, , back] = await rows(mark);
    expect(gone).toMatchObject({ op: "delete", path: "/proj/b.md", fileId: id });
    expect(back).toMatchObject({ op: "restore", fileId: id, restoredFrom: found[2]?.id });
    expect(back?.hash).toBe(gone?.hash);
  });

  test("a folder's delete is a delete of each file in one operation, and each comes back by its own", async () => {
    const { drive, root, write, text, last, rows, deletes } = await setup();
    await write(`${root}/d/x.md`, "x1");
    await write(`${root}/d/x.md`, "x2", drive.as("person-1"));
    await write(`${root}/d/sub/y.md`, "y");
    await write(`${root}/d/earlier.md`, "e");
    await drive.remove(`${root}/d/earlier.md`);
    const mark = await last();
    await drive.removeFolder(`${root}/d`);
    const gone = await rows(mark);
    expect(gone.map((c) => [c.op, c.path]).sort()).toEqual([
      ["delete", "/proj/d/sub/y.md"],
      ["delete", "/proj/d/x.md"],
    ]);
    expect(new Set(gone.map((c) => c.operation)).size).toBe(1);

    // The folders are gone: a restore makes them.
    for (const c of await deletes())
      if (c.id > mark) await drive.restore(c.path as string, c.id - 1);

    expect(await text(`${root}/d/x.md`)).toBe("x2");
    expect(await text(`${root}/d/sub/y.md`)).toBe("y");
    expect(await drive.stat(`${root}/d/earlier.md`)).toBeUndefined();
  });

  test("a restore of a folder also deletes what was made in it since, and takes no target", async () => {
    const { drive, root, write, last } = await setup();
    await write(`${root}/e/1.md`, "1");
    const then = await last();
    await drive.remove(`${root}/e/1.md`);
    await write(`${root}/e/new.md`, "n");
    for (const o of [{ overwrite: true }, { to: `${root}/f` }])
      await expect(drive.restore(`${root}/e`, then, o)).rejects.toMatchObject({ status: 400 });
    await drive.restore(`${root}/e`, then);
    expect((await drive.list(`${root}/e`)).map((e) => e.name)).toEqual(["1.md"]);
  });

  test("a folder restore moves a file renamed in the folder back, and it stays the same file", async () => {
    const { drive, root, write, text, versions, last, rows } = await setup();
    await write(`${root}/e/x.md`, "x1");
    await write(`${root}/e/same.md`, "s");
    const { id } = (await drive.stat(`${root}/e/x.md`)) ?? {};
    const then = await last();
    await drive.move(`${root}/e/x.md`, `${root}/e/x2.md`);
    const mark = await last();

    await drive.restore(`${root}/e`, then);

    expect((await drive.list(`${root}/e`)).map((e) => e.name)).toEqual(["same.md", "x.md"]);
    expect((await drive.stat(`${root}/e/x.md`))?.id).toBe(id);
    expect(await text(`${root}/e/x.md`)).toBe("x1");
    const restored = await rows(mark);
    expect(restored).toMatchObject([
      { op: "delete", path: "/proj/e/x2.md", fileId: id },
      { op: "restore", path: "/proj/e/x.md", fileId: id },
    ]);
    expect(restored[0]?.operation).toBe(restored[1]?.operation);
    expect((await versions(`${root}/e/x.md`)).map((v) => v.kind)).toEqual([
      "restore",
      "delete",
      "move",
      "create",
    ]);
  });

  test("a folder restore leaves a file that is in another folder now, and makes a new one at its old path", async () => {
    const { drive, base, root, write, text, versions, last, rows } = await setup();
    const away = `${base}/other/x.md`;
    await write(`${root}/d/x.md`, "x1");
    await write(`${root}/d/y.md`, "y");
    const { id } = (await drive.stat(`${root}/d/x.md`)) ?? {};
    const then = await last();
    await drive.move(`${root}/d/x.md`, away);
    const mark = await last();

    await drive.restore(`${root}/d`, then);

    expect(await text(away)).toBe("x1");
    expect((await drive.stat(away))?.id).toBe(id);
    expect(await text(`${root}/d/x.md`)).toBe("x1");
    expect((await drive.stat(`${root}/d/x.md`))?.id).not.toBe(id);
    expect(await rows(mark)).toMatchObject([{ op: "restore", path: "/proj/d/x.md" }]);
    expect((await versions(`${root}/d/x.md`)).map((v) => v.kind)).toEqual(["restore"]);
    expect((await versions(away)).map((v) => v.kind)).toEqual(["move", "create"]);
  });

  test("a folder restore writes over the file at a path, and deletes one renamed from it", async () => {
    const { drive, root, write, text, last } = await setup();
    await write(`${root}/a/x.md`, "x1");
    const then = await last();
    await drive.move(`${root}/a/x.md`, `${root}/a/x2.md`);
    await write(`${root}/a/x.md`, "new");
    const { id } = (await drive.stat(`${root}/a/x.md`)) ?? {};

    await drive.restore(`${root}/a`, then);

    expect((await drive.list(`${root}/a`)).map((e) => e.name)).toEqual(["x.md"]);
    expect((await drive.stat(`${root}/a/x.md`))?.id).toBe(id);
    expect(await text(`${root}/a/x.md`)).toBe("x1");
  });

  test("a restore onto the file's present path adds a version and keeps the file", async () => {
    const { drive, root, write, text, versions, last, rows } = await setup();
    const file = `${root}/f.md`;
    await write(file, "v1", drive.as("person-1"));
    await write(file, "v2", drive.as("person-2"));
    const { id } = (await drive.stat(file)) ?? {};
    const [second, first] = (await versions(file)).map((v) => v.id) as [number, number];
    const mark = await last();

    await drive.as("person-3").restore(file, first, { to: file, overwrite: true });

    expect(await text(file)).toBe("v1");
    expect((await drive.stat(file))?.id).toBe(id);
    const found = await versions(file);
    expect(found.map((v) => v.kind)).toEqual(["restore", "save", "create"]);
    expect(found[0]?.actor).toBe("person-3");
    expect(await rows(mark)).toMatchObject([
      { op: "restore", id: found[0]?.id, restoredFrom: first },
    ]);
    // The file's own place is not a taken one.
    await drive.restore(file, second);
    expect(await text(file)).toBe("v2");
    expect((await drive.stat(file))?.id).toBe(id);
  });

  test("a restore onto a place another file has is refused without `overwrite`", async () => {
    const { drive, root, write, text, deletes, versions } = await setup();
    const file = `${root}/b.md`;
    await write(file, "old");
    await drive.remove(file);
    const at = ((await deletes())[0]?.id as number) - 1;
    await write(file, "new");
    const { id } = (await drive.stat(file)) ?? {};
    for (const o of [{}, { to: file }])
      await expect(drive.restore(file, at, o)).rejects.toMatchObject({
        status: 409,
        code: "already_exists",
      });
    expect(await text(file)).toBe("new");

    await drive.restore(file, at, { to: `${root}/b2.md` });
    expect(await text(`${root}/b2.md`)).toBe("old");
    expect((await versions(`${root}/b2.md`)).map((v) => v.kind)).toEqual([
      "restore",
      "delete",
      "create",
    ]);

    await drive.restore(file, at, { overwrite: true });
    expect(await text(file)).toBe("old");
    expect((await drive.stat(file))?.id).toBe(id);
  });

  test("a restore with `ifMatch` is refused once the file at the destination has changed or is gone", async () => {
    const { drive, root, write, text, versions } = await setup();
    const file = `${root}/f.md`;
    await write(file, "v1", drive.as("person-1"));
    await write(file, "v2", drive.as("person-2"));
    const first = (await versions(file)).at(-1)?.id as number;
    const etag = async (path = file) => (await drive.stat(path))?.etag as string;
    const old = await etag();
    const refused = { status: 412, code: "stale" };
    const restore = (ifMatch: string, to = file) =>
      drive.restore(file, first, { to, overwrite: true, ifMatch });

    // By the same person: it can be merged into the version that `old` was read from.
    await write(file, "v3", drive.as("person-2"));
    await expect(restore(old)).rejects.toMatchObject(refused);
    await expect(restore(await etag(), `${root}/free.md`)).rejects.toMatchObject(refused);
    expect(await text(file)).toBe("v3");
    expect(await drive.stat(`${root}/free.md`)).toBeUndefined();

    await restore(await etag());
    expect(await text(file)).toBe("v1");
    // The present content once more: still only for the right one.
    await expect(restore(old)).rejects.toMatchObject(refused);
    const last = await etag();
    await drive.remove(file);
    await expect(restore(last)).rejects.toMatchObject(refused);
    expect(await drive.stat(file)).toBeUndefined();
  });

  test("a restore with `ifUnchangedSince` a delete works once, and is refused after any change there", async () => {
    const { drive, root, write, text, last } = await setup();
    const file = `${root}/f.md`;
    const refused = { status: 412, code: "stale" };
    const deleted = async () => {
      await write(file, "old");
      await drive.remove(file);
      return last();
    };
    const restore = (id: number, o: { to?: string; overwrite?: boolean } = {}) =>
      drive.restore(file, id - 1, { ...o, ifUnchangedSince: id });

    const first = await deleted();
    await write(`${root}/beside.md`, "b");
    await restore(first);
    expect(await text(file)).toBe("old");
    await expect(restore(first)).rejects.toMatchObject(refused);
    await write(file, "edited", drive.as("person-1"));
    for (const o of [{}, { overwrite: true }])
      await expect(restore(first, o)).rejects.toMatchObject(refused);
    expect(await text(file)).toBe("edited");

    await drive.remove(file);
    const second = await deleted();
    await write(file, "made and deleted since");
    await drive.remove(file);
    await expect(restore(second)).rejects.toMatchObject(refused);
    expect(await drive.stat(file)).toBeUndefined();

    const third = await deleted();
    await write(`${root}/m.md`, "m");
    await drive.move(`${root}/m.md`, file);
    await drive.move(file, `${root}/m.md`);
    await expect(restore(third)).rejects.toMatchObject(refused);
  });

  test("`ifUnchangedSince` is about the destination: another name, free, taken before and taken since", async () => {
    const { drive, root, write, text, last } = await setup();
    const file = `${root}/f.md`;
    await write(`${root}/before.md`, "before");
    await write(file, "old");
    await drive.remove(file);
    const id = await last();
    const restore = (name: string, o: { overwrite?: boolean } = {}) =>
      drive.restore(file, id - 1, { to: `${root}/${name}`, ifUnchangedSince: id, ...o });
    await write(`${root}/since.md`, "since");
    // The place it was deleted from isn't the destination.
    await write(file, "another");

    for (const o of [{}, { overwrite: true }])
      await expect(restore("since.md", o)).rejects.toMatchObject({ status: 412, code: "stale" });
    await expect(restore("before.md")).rejects.toMatchObject({
      status: 409,
      code: "already_exists",
    });
    expect(await text(`${root}/since.md`)).toBe("since");
    expect(await text(`${root}/before.md`)).toBe("before");

    await restore("free.md");
    expect(await text(`${root}/free.md`)).toBe("old");
    await expect(restore("free.md")).rejects.toMatchObject({ status: 412, code: "stale" });
    expect(await text(file)).toBe("another");
  });

  test.each<[string, (d: DriveClient, path: string, root: string) => Promise<unknown>]>([
    [
      "a folder",
      async (d, path) => {
        await d.setAcl(path, []);
        await d.removeFolder(path);
      },
    ],
    [
      "a folder with its own list and history",
      async (d, path) => {
        await d.setAcl(path, []);
        await d.setAnchor(path, "on");
        await d.removeFolder(path);
      },
    ],
    [
      "a link",
      async (d, path, root) => {
        await d.link(path, `${root}/other.md`);
        await d.unlink(path);
      },
    ],
    [
      "another file",
      async (d, path, root) => {
        await d.move(`${root}/other.md`, path);
        await d.move(path, `${root}/other.md`);
      },
    ],
  ])(
    "`ifUnchangedSince` the path's newest row of any kind works after %s was there, and is refused once one was there since",
    async (_, thereAndGone) => {
      const { drive, root, write, text } = await setup();
      const file = `${root}/f.md`;
      await write(`${root}/other.md`, "other");
      await write(file, "old");
      await drive.remove(file);
      await thereAndGone(drive, file, root);
      const look = async () => {
        const { changes } = await drive.changes(file);
        const deleted = changes.find((c) => c.op === "delete" && c.hash !== null);
        return { newest: changes[0]?.id as number, deleted: deleted?.id as number };
      };
      const restore = (deleted: number, ifUnchangedSince: number) =>
        drive.restore(file, deleted - 1, { ifUnchangedSince });
      const refused = { status: 412, code: "stale" };

      const first = await look();
      expect(first.newest).toBeGreaterThan(first.deleted);
      await expect(restore(first.deleted, first.deleted)).rejects.toMatchObject(refused);
      await restore(first.deleted, first.newest);
      expect(await text(file)).toBe("old");

      await drive.remove(file);
      const second = await look();
      await thereAndGone(drive, file, root);
      await expect(restore(second.deleted, second.newest)).rejects.toMatchObject(refused);
      expect(await drive.stat(file)).toBeUndefined();
    },
  );

  test("`ifUnchangedSince` doesn't see a folder that only a file in it makes: a restore is a 409 while it is there", async () => {
    const { drive, root, write, text, last } = await setup();
    const file = `${root}/f.md`;
    await write(file, "old");
    await drive.remove(file);
    const id = await last();
    const restore = () => drive.restore(file, id - 1, { ifUnchangedSince: id });
    await write(`${file}/in.md`, "in");
    await expect(restore()).rejects.toMatchObject({ status: 409, code: "is_a_directory" });
    expect(await text(`${file}/in.md`)).toBe("in");
    await drive.removeFolder(file);
    await restore();
    expect(await text(file)).toBe("old");
  });

  test("of several restores at once on the same check, one works", async () => {
    const { drive, root, write, last, versions } = await setup();
    const file = `${root}/f.md`;
    const outcomes = async (restore: () => Promise<void>) =>
      (await Promise.allSettled([restore(), restore(), restore()])).map((r) => r.status).sort();
    const one = ["fulfilled", "rejected", "rejected"];
    await write(file, "old");
    await drive.remove(file);
    const id = await last();
    expect(await outcomes(() => drive.restore(file, id - 1, { ifUnchangedSince: id }))).toEqual(
      one,
    );
    await write(file, "new");
    const ifMatch = (await drive.stat(file))?.etag;
    const oldest = (await versions(file)).at(-1)?.id as number;
    expect(await outcomes(() => drive.restore(file, oldest, { overwrite: true, ifMatch }))).toEqual(
      one,
    );
  });

  test("a restore takes one of the two checks, not both", async () => {
    const { drive, root, write, last } = await setup();
    await write(`${root}/f.md`, "v1");
    const ifMatch = (await drive.stat(`${root}/f.md`))?.etag;
    const id = await last();
    await expect(
      drive.restore(`${root}/f.md`, id, { ifMatch, ifUnchangedSince: id }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test("a version has the hash of its content, a `move` that of the version before it", async () => {
    const { drive, root, write, versions } = await setup();
    await write(`${root}/h.md`, "one");
    await write(`${root}/h.md`, "two", drive.as("person-1"));
    await drive.move(`${root}/h.md`, `${root}/h2.md`);
    const [moved, second, first] = (await versions(`${root}/h2.md`)).map((v) => v.hash);
    expect(moved).toEqual(expect.any(String));
    expect(moved).toBe(second);
    expect(first).not.toBe(second);
  });

  test("a version read at its path says which content it has, as the version's hash does", async () => {
    const { drive, root, write, versions } = await setup();
    const file = `${root}/h.md`;
    for (const [i, body] of ["one", "two", ""].entries())
      await write(file, body, drive.as(`person-${i}`));
    await drive.move(file, `${root}/h2.md`);
    const found = await versions(`${root}/h2.md`);
    for (const v of found) {
      const read = await drive.readStream(v.path, { at: v.id });
      read?.body.resume();
      expect(read?.hashStart).toMatch(/^[0-9a-f]{8}$/);
      expect(v.hash?.startsWith(read?.hashStart as string)).toBe(true);
    }
    const now = await drive.stat(`${root}/h2.md`);
    expect(now?.hash).toBe(found[0]?.hash);
    expect((await drive.stat(root))?.hash).toBeNull();
  });

  test("what is read or restored at an old path is compared with the version's hash", async () => {
    const { drive, root, write, text, versions } = await setup();
    await write(`${root}/other.md`, "other");
    await write(`${root}/e/x.md`, "other");
    for (const path of ["l.md", "d/x.md"]) await write(`${root}/${path}`, "one");
    await drive.move(`${root}/l.md`, `${root}/m.md`);
    await drive.link(`${root}/l.md`, `${root}/other.md`);
    await drive.move(`${root}/d`, `${root}/d2`);
    await drive.link(`${root}/d`, `${root}/e`);
    for (const path of ["m.md", "d2/x.md"]) {
      const file = `${root}/${path}`;
      const oldest = (await versions(file)).at(-1);
      const [old, at] = [oldest?.path as string, oldest?.id as number];
      expect(await text(old, at)).toBe("other");
      const read = await drive.readStream(old, { at });
      read?.body.resume();
      expect(oldest?.hash?.startsWith(read?.hashStart as string)).toBe(false);
      await drive.restore(old, at, { to: file, overwrite: true });
      expect(await text(file)).toBe("other");
    }
  });

  test("a version is read and restored with a folder at its old path, and not with a file above it", async () => {
    const { drive, root, write, text, versions } = await setup();
    await write(`${root}/n`, "one");
    await write(`${root}/n`, "two", drive.as("person-1"));
    await drive.move(`${root}/n`, `${root}/n2`);
    await write(`${root}/n/in.md`, "in");
    const n = (await versions(`${root}/n2`)).at(-1)?.id as number;
    expect(await text(`${root}/n`, n)).toBe("one");
    await drive.restore(`${root}/n`, n, { to: `${root}/n2`, overwrite: true });
    expect(await text(`${root}/n2`)).toBe("one");

    await write(`${root}/d/x.md`, "x");
    await drive.move(`${root}/d`, `${root}/d2`);
    await write(`${root}/d`, "a file");
    const x = (await versions(`${root}/d2/x.md`)).at(-1)?.id as number;
    const refused = { status: 409, code: "not_a_directory" };
    await expect(drive.read(`${root}/d/x.md`, { at: x })).rejects.toMatchObject(refused);
    await expect(
      drive.restore(`${root}/d/x.md`, x, { to: `${root}/d2/x.md`, overwrite: true }),
    ).rejects.toMatchObject(refused);
  });

  test("a file has what it was when its folder's history was turned on, as a `baseline`", async () => {
    const { drive, root, write, text, versions } = await setup();
    const file = `${root}/off/f.md`;
    await drive.setAnchor(`${root}/off`, "off");
    await write(file, "one", drive.as("person-1"));
    await write(file, "two", drive.as("person-2"));
    const made = await drive.lastChangeId(file);
    expect(await versions(file)).toEqual([]);
    await drive.setAnchor(`${root}/off`, "on");
    expect((await versions(file)).map((v) => v.kind)).toEqual(["baseline"]);
    await write(file, "three", drive.as("person-3"));
    const found = await versions(file);
    expect(found).toMatchObject([
      { kind: "save", actor: "person-3" },
      { kind: "baseline", id: made, path: file, actor: "person-2", size: 3, hasContent: true },
    ]);
    expect(await text(file, made)).toBe("two");
  });

  test("the newest version is where the file is, with its size, also after a folder without history", async () => {
    const { drive, base, root, write, versions } = await setup();
    await drive.setAnchor(`${base}/no`, "off");
    await write(`${root}/a.md`, "in");
    await drive.move(`${root}/a.md`, `${base}/no/a.md`);
    await write(`${base}/no/a.md`, "changed", drive.as("person-1"));
    await drive.move(`${base}/no/a.md`, `${base}/no/b.md`);
    await drive.move(`${base}/no/b.md`, `${root}/a.md`);
    const found = await versions(`${root}/a.md`);
    expect(found.map((v) => [v.kind, v.path.slice(base.length), v.size])).toEqual([
      ["move", "/proj/a.md", 7],
      ["move", "/no/a.md", 2],
      ["create", "/proj/a.md", 2],
    ]);
    await write(`${base}/no/n.md`, "new");
    await drive.move(`${base}/no/n.md`, `${root}/n.md`);
    expect((await versions(`${root}/n.md`)).map((v) => v.kind)).toEqual(["move"]);
  });

  test("a version that isn't found at its old path is neither read nor restored", async () => {
    const { drive, root, write, last } = await setup();
    await write(`${root}/l.md`, "one");
    await write(`${root}/d/x.md`, "one");
    const at = await last();
    await drive.move(`${root}/l.md`, `${root}/m.md`);
    await drive.link(`${root}/l.md`, `${root}/m.md`);
    await drive.move(`${root}/d`, `${root}/e`);
    await drive.link(`${root}/d`, `${root}/e`);
    for (const [path, to] of [
      ["l.md", "m.md"],
      ["d/x.md", "e/x.md"],
    ]) {
      expect(await drive.read(`${root}/${path}`, { at })).toBeUndefined();
      await expect(
        drive.restore(`${root}/${path}`, at, { to: `${root}/${to}`, overwrite: true }),
      ).rejects.toMatchObject({ status: 404 });
    }
  });

  test("a purge removes only the versions made at or below its path", async () => {
    const { drive, base, root, write, versions } = await setup();
    await write(`${root}/a.md`, "in");
    await drive.move(`${root}/a.md`, `${base}/other/a.md`);
    await write(`${base}/other/a.md`, "changed", drive.as("person-1"));
    await drive.move(`${base}/other/a.md`, `${root}/a.md`);
    await drive.purge(`${base}/other`);
    const found = await versions(`${root}/a.md`);
    expect(found.map((v) => [v.kind, v.path.slice(base.length)])).toEqual([
      ["move", "/proj/a.md"],
      ["create", "/proj/a.md"],
    ]);
    expect(found[0]?.hash).not.toBe(found[1]?.hash);
  });

  test("a rename and a move keep every version, each read at the path it had", async () => {
    const { drive, root, write, text, versions, last, rows } = await setup();
    await write(`${root}/r.md`, "r1", drive.as("person-1"));
    await write(`${root}/r.md`, "r2", drive.as("person-2"));
    const mark = await last();
    await drive.move(`${root}/r.md`, `${root}/r2.md`);
    await drive.move(`${root}/r2.md`, `${root}/sub/r2.md`);
    await drive.move(`${root}/sub`, `${root}/sub2`);
    const file = `${root}/sub2/r2.md`;

    const found = await versions(file);
    expect(found.map((v) => [v.kind, v.path.slice(root.length)])).toEqual([
      ["move", "/sub2/r2.md"],
      ["move", "/sub/r2.md"],
      ["move", "/r2.md"],
      ["save", "/r.md"],
      ["create", "/r.md"],
    ]);
    const bodies = await Promise.all(found.map((v) => text(v.path, v.id)));
    expect(bodies).toEqual(["r2", "r2", "r2", "r2", "r1"]);
    const oldest = found.at(-1)?.id as number;
    // At the present path there was no file then.
    expect(await drive.read(file, { at: oldest })).toBeUndefined();
    expect(await drive.readStream(file, { at: oldest })).toBeUndefined();
    expect(await rows(mark)).toMatchObject([
      { op: "move", oldPath: "/proj/r.md", path: "/proj/r2.md", hash: null },
      { op: "move", oldPath: "/proj/r2.md", path: "/proj/sub/r2.md", hash: null },
      { op: "move", oldPath: "/proj/sub/r2.md", path: "/proj/sub2/r2.md", hash: null },
    ]);

    await write(`${root}/r.md`, "another file");
    await drive.restore(`${root}/r.md`, oldest, { to: file, overwrite: true });
    expect(await text(file)).toBe("r1");
    expect(await versions(file)).toHaveLength(6);
  });

  test("each version says where the file was then, a `move` its new path", async () => {
    const { drive, base, root, write, versions } = await setup();
    await write(`${base}/other/m.md`, "one");
    await write(`${base}/other/m.md`, "two", drive.as("person-1"));
    await write(`${base}/other/dir/n.md`, "n");
    await write(`${root}/keep.md`, "k");
    await drive.move(`${base}/other/m.md`, `${root}/m.md`);
    await drive.move(`${base}/other/dir`, `${root}/dir`);
    const shape = async (path: string) =>
      (await versions(path)).map((v) => [v.kind, v.path.slice(base.length)]);
    expect(await shape(`${root}/m.md`)).toEqual([
      ["move", "/proj/m.md"],
      ["save", "/other/m.md"],
      ["create", "/other/m.md"],
    ]);
    expect(await shape(`${root}/dir/n.md`)).toEqual([
      ["move", "/proj/dir/n.md"],
      ["create", "/other/dir/n.md"],
    ]);
  });

  test("the log is newest first, and can be asked from a time, for one operation and below a cursor", async () => {
    const { drive, base, root, write, last } = await setup();
    await write(`${root}/a.md`, "a");
    await sleep(50);
    const since = new Date();
    await sleep(50);
    await write(`${root}/b.md`, "b", drive.as("person-1"));
    await drive.remove(`${root}/a.md`);
    const newest = await last();
    const paths = async (o: Parameters<DriveClient["changes"]>[1]) =>
      (await drive.changes(root, { recursive: true, ...o })).changes.map(
        (c) => `${c.op} ${c.path?.slice(base.length)}`,
      );
    expect(await paths({ since })).toEqual(["delete /proj/a.md", "create /proj/b.md"]);
    expect(await paths({ op: "create" })).toEqual(["create /proj/b.md", "create /proj/a.md"]);
    expect(await paths({ cursor: newest })).toEqual(["create /proj/b.md", "create /proj/a.md"]);
    const [, created] = (await drive.changes(root, { recursive: true })).changes;
    expect(created).toMatchObject({ actor: "person-1", oldPath: null, restoredFrom: null });
    expect(created?.hash).toEqual(expect.any(String));
    expect(await drive.changes(`${base}/nothing`, { recursive: true })).toEqual({ changes: [] });
  });

  test("without `recursive`, the log of a folder has no row of what is in it", async () => {
    const { drive, root, write } = await setup();
    await write(`${root}/a.md`, "a");
    await write(`${root}/sub/b.md`, "b");
    for (const folder of [root, `${root}/sub`])
      expect(await drive.changes(folder)).toEqual({ changes: [] });
    expect((await drive.changes(`${root}/a.md`)).changes.map((c) => c.op)).toEqual(["create"]);
  });

  test("the log of a path is that of what is there now", async () => {
    const { drive, base, root, write } = await setup();
    await write(`${root}/n/old.md`, "old");
    await drive.removeFolder(`${root}/n`);
    await write(`${root}/to/b.md`, "b");
    await drive.link(`${root}/n`, `${root}/to`);
    await write(`${root}/a.md`, "a");
    await drive.link(`${root}/l.md`, `${root}/a.md`);
    const paths = async (path: string, recursive: boolean) =>
      (await drive.changes(path, { recursive })).changes
        .filter((c) => c.hash !== null)
        .map((c) => `${c.op} ${c.path?.slice(base.length)}`);
    expect(await paths(`${root}/n`, true)).toEqual(["create /proj/to/b.md"]);
    expect(await paths(`${root}/l.md`, false)).toEqual(["create /proj/a.md"]);
  });

  test("a folder's delete has a row for each file with its hash, and one without for each folder with a list or history", async () => {
    const { drive, base, root, write, last } = await setup();
    await write(`${root}/d/a.md`, "a");
    await write(`${root}/d/plain/empty.md`, "");
    await drive.setAnchor(`${root}/d/made`, "on");
    await drive.setAcl(`${root}/d`, []);
    const mark = await last();
    await drive.removeFolder(`${root}/d`);
    const found = (await drive.changes(root, { recursive: true })).changes.filter(
      (c) => c.id > mark,
    );
    expect(found.map((c) => [c.op, c.path?.slice(base.length), c.hash !== null]).sort()).toEqual([
      ["delete", "/proj/d", false],
      ["delete", "/proj/d/a.md", true],
      ["delete", "/proj/d/made", false],
      ["delete", "/proj/d/plain/empty.md", true],
    ]);
    expect(new Set(found.map((c) => c.operation)).size).toBe(1);
  });

  test("every row about a file's content has its hash: made, saved, copied, deleted and restored", async () => {
    const { drive, root, write, last, rows } = await setup();
    const mark = await last();
    const file = `${root}/a.md`;
    const shape = async (id: number) =>
      (await rows(id)).map((r) => [r.op, r.path, r.hash !== null] as const);
    await write(file, "a");
    await write(file, "");
    await drive.setAcl(file, []);
    await drive.copy(file, `${root}/b.md`);
    await drive.remove(file);
    const id = await last();
    await drive.restore(file, id - 1);
    await drive.restore(file, id - 1);
    await drive.restore(file, id - 1, { to: `${root}/c.md` });
    expect(await shape(mark)).toEqual([
      ["create", "/proj/a.md", true],
      ["write", "/proj/a.md", true],
      ["acl", "/proj/a.md", false],
      ["create", "/proj/b.md", true],
      ["delete", "/proj/a.md", true],
      ["restore", "/proj/a.md", true],
      // The deleted file gets its own list back.
      ["acl", "/proj/a.md", false],
      ["restore", "/proj/a.md", true],
      ["restore", "/proj/c.md", true],
    ]);
    await drive.setAnchor(`${root}/off`, "off");
    const off = await last();
    await write(`${root}/off/a.md`, "a");
    await drive.remove(`${root}/off/a.md`);
    expect(await shape(off)).toEqual([
      ["create", "/proj/off/a.md", true],
      ["delete", "/proj/off/a.md", true],
    ]);
  });

  test("no row about a folder, a list, history or a link has a hash", async () => {
    const { drive, root, write, last, rows } = await setup();
    await write(`${root}/f/a.md`, "a");
    const since = async (change: () => Promise<unknown>) => {
      const mark = await last();
      await change();
      const found = await rows(mark);
      expect(found.filter((r) => r.hash !== null)).toEqual([]);
      return found.map((r) => `${r.op} ${r.oldPath ? `${r.oldPath} ` : ""}${r.path}`);
    };
    const n = `${root}/n`;
    // A folder that is made for its list has a row for itself, and one more when it goes with the list.
    expect(await since(() => drive.setAcl(n, []))).toEqual(["policy /proj/n", "acl /proj/n"]);
    expect(await since(() => drive.removeAcl(n))).toEqual(["acl /proj/n", "policy /proj/n"]);
    expect(await since(() => drive.removeAcl(n))).toEqual([]);
    expect(await since(() => drive.setAnchor(n, "on"))).toEqual(["policy /proj/n"]);
    expect(await since(() => drive.setAnchor(n, "off"))).toEqual(["policy /proj/n"]);
    expect(await since(() => drive.setAcl(n, []))).toEqual(["acl /proj/n"]);
    expect(await since(() => drive.removeAcl(n))).toEqual(["acl /proj/n"]);
    expect(await since(() => drive.move(n, `${root}/n2`))).toEqual(["move /proj/n /proj/n2"]);
    expect(await since(() => drive.removeFolder(`${root}/n2`))).toEqual(["delete /proj/n2"]);
    // The first link to a folder also has a row for the folder.
    expect(await since(() => drive.link(n, `${root}/f`))).toEqual([
      "policy /proj/f",
      "link /proj/n",
    ]);
    expect(await since(() => drive.unlink(n))).toEqual(["unlink /proj/n"]);
    expect(await since(() => drive.link(n, `${root}/f`))).toEqual(["link /proj/n"]);
    expect(await since(() => drive.move(n, `${root}/l`))).toEqual(["move /proj/n /proj/l"]);
    expect(await since(() => drive.unlink(`${root}/l`))).toEqual(["unlink /proj/l"]);
  });

  test("a folder's move and delete have a row for each file, link and folder with a list in it", async () => {
    const { drive, root, write, last, rows } = await setup();
    await write(`${root}/m/f`, "f");
    await write(`${root}/m/s/f`, "sf");
    await drive.setAcl(`${root}/m/s`, []);
    await drive.link(`${root}/m/l`, `${root}/m/f`);
    const mark = await last();
    await drive.move(`${root}/m`, `${root}/m2`);
    const moved = await last();
    await drive.removeFolder(`${root}/m2`);
    const found = await rows(mark);
    const shape = (list: typeof found) => list.map((r) => [r.op, r.path, r.hash !== null]).sort();
    expect(shape(found.filter((r) => r.id <= moved))).toEqual([
      ["move", "/proj/m2/f", false],
      ["move", "/proj/m2/l", false],
      ["move", "/proj/m2/s", false],
      ["move", "/proj/m2/s/f", false],
    ]);
    expect(shape(found.filter((r) => r.id > moved))).toEqual([
      ["delete", "/proj/m2/f", true],
      ["delete", "/proj/m2/s", false],
      ["delete", "/proj/m2/s/f", true],
      ["unlink", "/proj/m2/l", false],
    ]);
    expect(new Set(found.map((r) => r.operation)).size).toBe(2);
  });

  test("a purge leaves a `purge` row on the path it was asked for, and removes versions, not rows", async () => {
    const { drive, root, write, versions, last, rows } = await setup();
    await write(`${root}/a.md`, "1");
    await write(`${root}/a.md`, "2", drive.as("person-1"));
    await write(`${root}/gone.md`, "g");
    await drive.remove(`${root}/gone.md`);
    const mark = await last();
    await drive.purge(root);
    await drive.purge(root);
    expect(await rows(mark)).toMatchObject([
      { op: "purge", path: "/proj", oldPath: null, hash: null },
      { op: "purge", path: "/proj" },
    ]);
    // Without `recursive`: the folder's own rows only.
    const own = (await drive.changes(root, { op: "purge" })).changes;
    expect(own.map((c) => c.path)).toEqual([root, root]);
    expect(await versions(`${root}/a.md`)).toHaveLength(1);
    expect((await rows(0, root)).map((c) => c.op)).toContain("delete");
  });
}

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
