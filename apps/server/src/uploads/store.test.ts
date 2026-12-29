import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { DRIVE_TOO_LARGE, DriveError } from "../drive/client.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { png } from "./fixtures.ts";
import {
  MAX_UPLOAD_BYTES,
  UploadExistsError,
  UploadStore,
  UploadTooLargeError,
  uploadPath,
} from "./store.ts";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function* chunks(...parts: Buffer[]) {
  for (const p of parts) yield p;
}
const setup = () => {
  const drive = createFakeDrive();
  return { drive, store: new UploadStore(drive) };
};

test("writes the file into the owner's uploads folder on the drive", async () => {
  const { drive, store } = setup();
  const data = png(10, 10);
  const r = await store.write("own1", chunks(data), { storedName: "20261122-a-x.png" });
  if ("status" in r) throw new Error("refused");
  expect(r).toMatchObject({
    path: "/agents/own1/uploads/20261122-a-x.png",
    bytes: data.length,
    sha256: sha(data),
  });
  expect(r.sniffed).toMatchObject({ kind: "image", mime: "image/png" });
  expect((await drive.read(r.path))?.body).toEqual(data);
});

test("an existing file at the name is refused, never replaced", async () => {
  const { drive, store } = setup();
  await store.write("own1", chunks(Buffer.from("first")), { storedName: "a.txt" });
  await expect(
    store.write("own1", chunks(Buffer.from("second")), { storedName: "a.txt" }),
  ).rejects.toBeInstanceOf(UploadExistsError);
  expect((await drive.read(uploadPath("own1", "a.txt")))?.body.toString()).toBe("first");
});

test("a stored name that could leave the folder is refused before anything is written", async () => {
  const { drive, store } = setup();
  for (const name of ["../x.txt", "a/b.txt", ".hidden", "a..b", ""])
    await expect(
      store.write("own1", chunks(Buffer.from("x")), { storedName: name }),
    ).rejects.toThrow("isn't a stored upload name");
  expect(drive.files().size).toBe(0);
});

test("a stream crossing the limit throws and writes nothing", async () => {
  const { drive, store } = setup();
  const err = await store
    .write("own1", chunks(Buffer.alloc(6, 0x61), Buffer.alloc(6, 0x61)), {
      storedName: "big.txt",
      limit: 10,
    })
    .catch((e) => e);
  expect(err).toBeInstanceOf(UploadTooLargeError);
  expect(drive.files().size).toBe(0);
});

test("an aborted stream writes nothing", async () => {
  const { drive, store } = setup();
  async function* aborted() {
    yield Buffer.from("partial");
    throw new Error("aborted");
  }
  await expect(store.write("own1", aborted(), { storedName: "a.txt" })).rejects.toThrow("aborted");
  expect(drive.files().size).toBe(0);
});

test("an empty file returns the refusal and leaves no file", async () => {
  const { drive, store } = setup();
  const r = await store.write("own1", chunks(Buffer.alloc(0)), { storedName: "a.svg" });
  expect(r).toMatchObject({ status: 422 });
  expect(drive.files().size).toBe(0);
});

test("the upload limit is the drive's 72 MiB", () => {
  expect(MAX_UPLOAD_BYTES).toBe(72 * 1024 * 1024);
  expect(DRIVE_TOO_LARGE).toContain("72 MB");
});

test("read checks size and sha256 and refuses a changed or missing file", async () => {
  const { drive, store } = setup();
  const data = Buffer.from("hello world\n");
  const r = await store.write("own1", chunks(data), { storedName: "a.txt" });
  if ("status" in r) throw new Error("refused");
  const expected = { bytes: data.length, sha256: sha(data) };
  expect(await store.read(r.path, expected)).toEqual(data);
  await drive.write(r.path, Buffer.from("HELLO world\n")); // same size, other bytes
  expect(await store.read(r.path, expected)).toBeUndefined();
  await drive.write(r.path, Buffer.from("hello world\nmore"));
  expect(await store.read(r.path, expected)).toBeUndefined();
  await drive.remove(r.path);
  expect(await store.read(r.path, expected)).toBeUndefined();
});

test("remove deletes the file, and a missing one is fine", async () => {
  const { drive, store } = setup();
  const r = await store.write("own1", chunks(Buffer.from("x")), { storedName: "a.txt" });
  if ("status" in r) throw new Error("refused");
  await store.remove(r.path);
  await store.remove(r.path);
  expect(await drive.stat(r.path)).toBeUndefined();
});

test("sweepFiles deletes unreferenced old upload files and leaves referenced, fresh and foreign ones", async () => {
  const { drive, store } = setup();
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const orphan = `20261120-${id(1)}-a.txt`;
  const known = `20261120-${id(2)}-b.txt`;
  for (const f of [orphan, known, "notes.txt"])
    await drive.write(uploadPath("own1", f), Buffer.from("x"));
  await drive.write(uploadPath("other", `20261120-${id(3)}-c.txt`), Buffer.from("x"));
  const sweep = (orphanBefore: Date) =>
    store.sweepFiles("own1", { known: new Set([id(2)]), orphanBefore });
  // Written just now: not old enough yet.
  expect(await sweep(new Date(Date.now() - 3_600_000))).toBe(0);
  expect(await sweep(new Date(Date.now() + 3_600_000))).toBe(1);
  expect([...drive.files().keys()].sort()).toEqual(
    [
      uploadPath("own1", known),
      uploadPath("own1", "notes.txt"),
      uploadPath("other", `20261120-${id(3)}-c.txt`),
    ].sort(),
  );
});

test("an uploads folder that leads out of the agent's folder is not written, read or deleted from", async () => {
  const { drive, store } = setup();
  const data = Buffer.from("x");
  const name = "20261120-00000000-0000-4000-8000-000000000001-a.txt";
  const path = uploadPath("own1", name);
  await drive.write(path, data);
  const elsewhere = `/elsewhere/${name}`;
  await drive.write(elsewhere, data);
  await drive.link("/agents/own1/uploads", "/elsewhere");
  const refused = { code: "outside_folder" };

  await expect(store.write("own1", chunks(data), { storedName: "b.txt" })).rejects.toMatchObject(
    refused,
  );
  expect(await store.read(path, { bytes: data.length, sha256: sha(data) })).toBeUndefined();
  await expect(store.remove(path)).rejects.toMatchObject(refused);
  await expect(
    store.sweepFiles("own1", { known: new Set(), orphanBefore: new Date(Date.now() + 3_600_000) }),
  ).rejects.toMatchObject(refused);
  expect([...drive.files().keys()].sort()).toEqual([path, elsewhere].sort());
});

test("another failure to read an upload is not an unchanged or missing file", async () => {
  const { drive, store } = setup();
  drive.read = async () => {
    throw new DriveError(502, "drive_error", "The drive is down.");
  };
  await expect(store.read(uploadPath("own1", "a.txt"), { bytes: 1, sha256: "0" })).rejects.toThrow(
    "The drive is down.",
  );
});
