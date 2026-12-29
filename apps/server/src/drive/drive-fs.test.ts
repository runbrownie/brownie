import { expect, test } from "vitest";
import { UnsafePathError } from "../workspace/errors.ts";
import { DriveFs } from "./drive-fs.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";

const ROOT = "/agents/a1";
const setup = () => {
  const drive = createFakeDrive();
  return { drive, fs: new DriveFs(drive, ROOT) };
};
const text = async (drive: ReturnType<typeof createFakeDrive>, p: string) =>
  (await drive.read(p))?.body.toString("utf8");

test("a write then a read goes through the drive under the root", async () => {
  const { drive, fs } = setup();
  await fs.writeText("cfg/projects/p/s.jsonl", "line\n");
  expect(await text(drive, `${ROOT}/cfg/projects/p/s.jsonl`)).toBe("line\n");
  expect(await fs.readText("cfg/projects/p/s.jsonl")).toBe("line\n");
  expect(await fs.readText("cfg/projects/p/missing.jsonl")).toBeUndefined();
});

test("a path that leaves the root is refused", async () => {
  const { fs } = setup();
  await expect(fs.writeText("../a2/x", "x")).rejects.toThrow("isn't a path inside");
  await expect(fs.readText("")).rejects.toThrow("isn't a path inside");
});

test("a link the agent made on the way is never followed, for a read, a write or a list", async () => {
  const { drive, fs } = setup();
  await drive.write("/agents/other/.claude-config/projects/p/s.jsonl", Buffer.from("theirs"));
  await drive.link(`${ROOT}/cfg/projects`, "/agents/other/.claude-config/projects");
  await expect(fs.readText("cfg/projects/p/s.jsonl")).rejects.toBeInstanceOf(UnsafePathError);
  await expect(fs.writeText("cfg/projects/p/s.jsonl", "mine")).rejects.toBeInstanceOf(
    UnsafePathError,
  );
  expect(await fs.list("cfg/projects")).toEqual([]);
  expect(await text(drive, "/agents/other/.claude-config/projects/p/s.jsonl")).toBe("theirs");
});

test("a link at the file itself isn't read, and a write replaces it instead of writing through", async () => {
  const { drive, fs } = setup();
  await drive.write("/accounts/x/auth.json", Buffer.from("secret"));
  await drive.link(`${ROOT}/cfg/s.jsonl`, "/accounts/x/auth.json");
  expect(await fs.readText("cfg/s.jsonl")).toBeUndefined();
  await fs.writeText("cfg/s.jsonl", "copy");
  expect(await text(drive, `${ROOT}/cfg/s.jsonl`)).toBe("copy");
  expect((await drive.stat(`${ROOT}/cfg/s.jsonl`))?.kind).toBe("file");
  expect(await text(drive, "/accounts/x/auth.json")).toBe("secret");
});

test("move moves a file or a whole folder atomically, and is false when there is nothing to move", async () => {
  const { drive, fs } = setup();
  await fs.writeText("a/s.jsonl", "s");
  await fs.writeText("a/s/subagents/x.jsonl", "x");
  expect(await fs.move("a/s.jsonl", "b/s.jsonl")).toBe(true);
  expect(await fs.move("a/s", "b/s")).toBe(true);
  expect(await fs.move("a/none", "b/none")).toBe(false);
  expect([...drive.files().keys()].sort()).toEqual([
    `${ROOT}/b/s.jsonl`,
    `${ROOT}/b/s/subagents/x.jsonl`,
  ]);
});

test("a link is never moved", async () => {
  const { drive, fs } = setup();
  await drive.write("/shared/t", Buffer.from("t"));
  await drive.link(`${ROOT}/a/l`, "/shared/t");
  await expect(fs.move("a/l", "b/l")).rejects.toThrow("is a link; not moved.");
});

test("copyTree copies each file server-side and skips links", async () => {
  const { drive, fs } = setup();
  await fs.writeText("from/a.jsonl", "a");
  await fs.writeText("from/sub/b.jsonl", "b");
  await drive.write("/shared/t", Buffer.from("t"));
  await drive.link(`${ROOT}/from/l`, "/shared/t");
  await fs.copyTree("from", "to");
  expect(await fs.readText("to/a.jsonl")).toBe("a");
  expect(await fs.readText("to/sub/b.jsonl")).toBe("b");
  expect(await drive.stat(`${ROOT}/to/l`)).toBeUndefined();
  expect(await fs.readText("from/a.jsonl")).toBe("a");
  await fs.copyTree("none", "to2");
  expect(await drive.stat(`${ROOT}/to2`)).toBeUndefined();
});

test("copyTree keeps a script executable", async () => {
  const { fs, drive } = setup();
  await drive.write(`${ROOT}/from/run.sh`, Buffer.from("#!/bin/sh"), { executable: true });
  await fs.copyTree("from", "to");
  expect((await drive.stat(`${ROOT}/to/run.sh`))?.executable).toBe(true);
});

test("link points at an existing drive path; the same link is kept, another replaced, a file there refused", async () => {
  const { drive, fs } = setup();
  await fs.mkdirOff("cfg/memory");
  await fs.mkdirOff("cfg/other");
  await fs.link("s/memory", `${ROOT}/cfg/memory`);
  expect((await drive.stat(`${ROOT}/s/memory`))?.linkTarget).toBe(`${ROOT}/cfg/memory`);
  await fs.link("s/memory", `${ROOT}/cfg/memory`);
  await fs.link("s/memory", `${ROOT}/cfg/other`);
  expect((await drive.stat(`${ROOT}/s/memory`))?.linkTarget).toBe(`${ROOT}/cfg/other`);
  await fs.writeText("s/file", "x");
  await expect(fs.link("s/file", `${ROOT}/cfg/memory`)).rejects.toThrow("isn't a link");
  await expect(fs.link("s/dangling", `${ROOT}/cfg/none`)).rejects.toMatchObject({ status: 404 });
});

test("mkdirOff makes a missing folder with history off and leaves an existing one", async () => {
  const { drive, fs } = setup();
  await fs.mkdirOff("cfg/memory");
  expect((await drive.stat(`${ROOT}/cfg/memory`))?.kind).toBe("dir");
  expect(drive.anchor(`${ROOT}/cfg/memory`)).toBe("off");
  await fs.writeText("cfg/kept/a", "a");
  await fs.mkdirOff("cfg/kept");
  expect(drive.anchor(`${ROOT}/cfg/kept`)).toBeUndefined();
});

test("removeTree removes a folder with its contents and a link as a link; remove refuses a folder", async () => {
  const { drive, fs } = setup();
  await fs.writeText("main/memory/kept.md", "kept");
  await fs.writeText("s/projects/p/x.jsonl", "x");
  await fs.link("s/projects/p/memory", `${ROOT}/main/memory`);
  await expect(fs.remove("s")).rejects.toThrow("is a folder");
  await fs.removeTree("s");
  expect(await drive.stat(`${ROOT}/s`)).toBeUndefined();
  expect(await fs.readText("main/memory/kept.md")).toBe("kept");
  await fs.remove("main/memory/kept.md");
  expect(await fs.readText("main/memory/kept.md")).toBeUndefined();
  await fs.removeTree("none");
});

function arrange(drive: ReturnType<typeof createFakeDrive>, path: string, folder: string) {
  const stat = drive.stat;
  drive.stat = async (p) => {
    const found = await stat(p);
    if (p === path) {
      drive.stat = stat;
      await drive.removeFolder(folder);
      await drive.link(folder, "/elsewhere");
    }
    return found;
  };
}

test.each([
  ["writeText", "cfg/d/x", (fs: DriveFs) => fs.writeText("cfg/d/x", "new")],
  ["move", "cfg", (fs: DriveFs) => fs.move("a/x", "cfg/x")],
  ["removeTree", "cfg/d", (fs: DriveFs) => fs.removeTree("cfg/d")],
])("%s uses a token for the agent's folder", async (_, path, act) => {
  const { drive, fs } = setup();
  await drive.write("/elsewhere/x", Buffer.from("x"));
  await drive.write("/elsewhere/d/x", Buffer.from("x"));
  await fs.writeText("a/x", "a");
  await fs.writeText("cfg/d/x", "old");
  arrange(drive, `${ROOT}/${path}`, `${ROOT}/cfg`);
  await expect(act(fs)).rejects.toMatchObject({ code: "outside_folder" });
  expect([...drive.files().keys()].filter((p) => p.startsWith(`${ROOT}/cfg/`))).toEqual([]);
  expect(await text(drive, `${ROOT}/a/x`)).toBe("a");
});
