import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DRIVE_TOO_LARGE, type DriveClient, DriveError } from "../client.ts";
import { driveContract } from "./drive-contract.ts";
import { createFakeDrive } from "./fake-drive.ts";

driveContract(() => createFakeDrive(), {
  settingsOf: async (drive, path) => ({ list: drive.acl(path), history: drive.anchor(path) }),
});

describe("the fake's client for given folders", () => {
  test("it uses the drive's own methods, also one replaced later or in a copy of the drive", async () => {
    const drive = createFakeDrive();
    const a = drive.within(["/t/a"]);
    const calls: string[] = [];
    drive.write = async (p) => {
      calls.push(`write ${p}`);
      return { etag: "replaced" };
    };
    drive.stat = async (p) => {
      calls.push(`stat ${p}`);
      return undefined;
    };
    expect(await a.write("/t/a/f", Buffer.from("x"))).toEqual({ etag: "replaced" });
    await a.stat("/t/b/f");
    await expect(a.write("/t/b/f", Buffer.from("x"))).rejects.toMatchObject({ status: 403 });

    const copy = { ...drive, remove: async (p: string) => void calls.push(`remove ${p}`) };
    await copy.within(["/t/a"]).remove("/t/a/f");
    expect(calls).toEqual(["write /t/a/f", "stat /t/b/f", "remove /t/a/f"]);
  });

  test("a link made through a link in its folder is followed too", async () => {
    const drive = createFakeDrive();
    await drive.write("/t/b/f", Buffer.from("b"));
    await drive.write("/t/a/sub/f", Buffer.from("a"));
    await drive.link("/t/a/in", "/t/a/sub");
    const a = drive.within(["/t/a"]);
    await a.link("/t/a/in/file", "/t/b/f");
    await a.link("/t/a/in/folder", "/t/b");
    for (const p of ["/t/a/in/file", "/t/a/in/folder/f"])
      await expect
        .soft(a.write(p, Buffer.from("x")))
        .rejects.toMatchObject({ code: "outside_folder" });
    expect(drive.files().get("/t/b/f")?.toString()).toBe("b");
  });

  test("a path with a dot segment is refused", async () => {
    const drive = createFakeDrive();
    const a = drive.within(["/t/a"]);
    await expect(a.read("/t/a/../b/f")).rejects.toMatchObject({ code: "name_refused" });
  });
});

describe("the fake's client for given folders and a person", () => {
  test.each<[string, (d: DriveClient) => DriveClient]>([
    ["as, then within", (d) => d.as("person-1").within(["/t/a"])],
    ["within, then as", (d) => d.within(["/t/a"]).as("person-1")],
  ])("%s: its changes are the person's, and other folders are refused", async (_, client) => {
    const drive = createFakeDrive();
    const { id } = await drive.setAcl("/t/b", []);
    await drive.link("/t/a/out", "/t/b");
    const a = client(drive);
    await a.write("/t/a/f", Buffer.from("x"));
    expect(drive.changedBy("/t/a/f")).toBe("person-1");
    for (const p of ["/t/b/f", "/t/a/out/f"])
      await expect(a.write(p, Buffer.from("x"))).rejects.toMatchObject({ code: "outside_folder" });
    expect((await a.find([id])).get(id)?.path).toBe("/t/b");
    expect(await a.setAcl("/t/a", [])).toEqual({ id: (await drive.stat("/t/a"))?.id });
  });

  test("a call that is held fails with the drive's timeout", async () => {
    const drive = createFakeDrive({ timeoutMs: 20 });
    const release = drive.hold("setAcl");
    await expect(drive.within(["/t/a"]).setAcl("/t/a", [])).rejects.toMatchObject({
      code: "timeout",
    });
    release();
  });
});

describe("the fake's size limit", () => {
  test("a body of 72 MiB plus one byte is rejected with the too-large error", async () => {
    const drive = createFakeDrive();
    const err = await drive.write("/t/big", Buffer.alloc(72 * 1024 * 1024 + 1)).catch((e) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 413, code: "too_large", message: DRIVE_TOO_LARGE });
  });

  test("a stream is aborted once it passes the limit", async () => {
    const drive = createFakeDrive();
    let pulled = 0;
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    async function* endless() {
      while (pulled < 100) {
        pulled++;
        yield chunk;
      }
    }
    const err = await drive.write("/t/big", Readable.from(endless())).catch((e) => e);
    expect(err).toMatchObject({ status: 413, message: DRIVE_TOO_LARGE });
    expect(pulled).toBeLessThanOrEqual(11);
  });

  test("a body of exactly 72 MiB is accepted", async () => {
    const drive = createFakeDrive();
    await drive.write("/t/ok", Buffer.alloc(72 * 1024 * 1024));
    expect((await drive.stat("/t/ok"))?.size).toBe(72 * 1024 * 1024);
  });
});

describe("the fake's inspection helpers", () => {
  test("acl, anchor and files report what was set", async () => {
    const drive = createFakeDrive();
    await drive.setAcl("/t/team", [{ principal: "group:g", write: false }]);
    await drive.setAnchor("/t/team", "off");
    await drive.write("/t/team/a", Buffer.from("x"));
    expect(drive.acl("/t/team")).toEqual([{ principal: "group:g", write: false }]);
    expect(drive.anchor("/t/team")).toBe("off");
    expect([...drive.files().keys()]).toEqual(["/t/team/a"]);
  });
});

describe("the fake's saves and the clock", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const file = "/t/p/a.md";
  const setup = async () => {
    const drive = createFakeDrive();
    await drive.setAnchor("/t", "on");
    vi.setSystemTime("2026-01-01T10:00:00.000Z");
    await drive.write(file, Buffer.from("new file"));
    const saveAt = async (time: string, body: string) => {
      vi.setSystemTime(`2026-01-01T${time}Z`);
      await drive.write(file, Buffer.from(body));
    };
    const saves = async () =>
      (await drive.versions(file))?.filter((v) => v.kind === "save").map((v) => v.at);
    return { drive, saveAt, saves };
  };

  test("two saves more than a minute apart make two versions", async () => {
    const { saveAt, saves } = await setup();
    await saveAt("10:00:10", "one");
    await saveAt("10:01:11", "two");
    expect(await saves()).toHaveLength(2);
  });

  test("saves in one clock minute make one version, with the last one's time", async () => {
    const { saveAt, saves } = await setup();
    await saveAt("10:00:00.500", "one");
    await saveAt("10:00:59.500", "two");
    expect(await saves()).toEqual(["2026-01-01T10:00:59.500Z"]);
  });

  test("saves a second apart in two clock minutes make two versions", async () => {
    const { saveAt, saves } = await setup();
    await saveAt("10:00:59.500", "one");
    await saveAt("10:01:00.500", "two");
    expect(await saves()).toHaveLength(2);
  });

  test("a version takes saves for as long as each is in the minute of the one before", async () => {
    const { drive, saveAt, saves } = await setup();
    await saveAt("10:01:11", "one");
    await saveAt("10:01:51", "two");
    drive.saveByRename(file, Buffer.from("three"));
    expect(await saves()).toEqual(["2026-01-01T10:01:51.000Z"]);
  });
});

describe("the fake's save by rename", () => {
  test("writes on the file, which keeps its earlier versions", async () => {
    const drive = createFakeDrive();
    await drive.setAnchor("/t", "on");
    const file = "/t/p/a.md";
    await drive.write(file, Buffer.from("old"));
    const { id } = (await drive.stat(file)) ?? {};
    const mark = (await drive.lastChangeId("/t")) as number;

    drive.saveByRename(file, Buffer.from("new"), { tmp: "f.tmp" });

    const [created, written, deleted, ...more] = (
      await drive.changes("/t", { recursive: true })
    ).changes
      .filter((c) => c.id > mark)
      .reverse();
    expect(more).toEqual([]);
    expect(created).toMatchObject({ op: "create", path: "/t/p/f.tmp" });
    expect(written).toMatchObject({ op: "write", path: file, fileId: id });
    expect(deleted).toMatchObject({ op: "delete", path: "/t/p/f.tmp", fileId: created?.fileId });
    expect(written?.operation).toBe(deleted?.operation);
    expect(written?.operation).not.toBe(created?.operation);
    expect(written?.hash).toEqual(expect.any(String));
    expect([created?.hash, deleted?.hash]).toEqual([written?.hash, written?.hash]);

    expect((await drive.stat(file))?.id).toBe(id);
    expect(await drive.stat("/t/p/f.tmp")).toBeUndefined();
    const versions = (await drive.versions(file)) ?? [];
    expect(versions.map((v) => v.kind)).toEqual(["save", "create"]);
    expect((await drive.read(file))?.body.toString()).toBe("new");
    expect((await drive.read(file, { at: versions.at(-1)?.id }))?.body.toString()).toBe("old");
  });
});

describe("the fake's folders", () => {
  test("removeFolder takes the folder's anchors and ACLs with it, so it no longer exists", async () => {
    const drive = createFakeDrive();
    await drive.setAnchor("/t/cfg", "off");
    await drive.setAcl("/t/cfg/sub", [{ principal: "user:u", write: false }]);
    await drive.write("/t/cfg/a", Buffer.from("x"));
    await drive.removeFolder("/t/cfg");
    expect(await drive.stat("/t/cfg")).toBeUndefined();
    expect(drive.anchor("/t/cfg")).toBeUndefined();
    expect(drive.acl("/t/cfg/sub")).toBeUndefined();
  });
});
