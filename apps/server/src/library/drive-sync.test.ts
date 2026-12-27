import { chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { DRIVE_TOO_LARGE, DriveError } from "../drive/client.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { mirrorFolder, writeLocalFolder } from "./drive-sync.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "bwn-sync-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A skill folder `name` with a SKILL.md and `files` (relative path to content, or a size for a sparse file). */
function skill(name: string, files: Record<string, string | number> = {}): string {
  const dir = path.join(tmp, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `# ${name}\n`);
  for (const [rel, v] of Object.entries(files)) {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, typeof v === "string" ? v : "");
    if (typeof v === "number") truncateSync(p, v);
  }
  return dir;
}

const OVER = 72 * 1024 * 1024 + 1;

test.each([
  [
    "writeLocalFolder",
    (d: ReturnType<typeof createFakeDrive>, dir: string) =>
      writeLocalFolder(d, dir, "/library/s/tdd"),
  ],
  [
    "mirrorFolder",
    (d: ReturnType<typeof createFakeDrive>, dir: string) => mirrorFolder(d, dir, "/library/s/tdd"),
  ],
])(
  "%s refuses a file over the drive's limit, naming it, before writing anything",
  async (_, run) => {
    const dir = skill("tdd", { "a.txt": "a", "data/big.bin": OVER });
    const drive = createFakeDrive();
    await expect(run(drive, dir)).rejects.toMatchObject({
      status: 400,
      code: "file_too_large",
      message: "tdd/data/big.bin is over 72 MB, the drive's limit.",
    });
    expect(drive.files().size).toBe(0);
  },
);

test("an executable script is written executable, and stops being once the source's is", async () => {
  const drive = createFakeDrive();
  const dir = skill("tdd", { "run.sh": "#!/bin/sh\n" });
  chmodSync(path.join(dir, "run.sh"), 0o755);
  const bit = async () => (await drive.stat("/library/s/tdd/run.sh"))?.executable;
  await mirrorFolder(drive, dir, "/library/s/tdd");
  expect(await bit()).toBe(true);
  expect((await drive.stat("/library/s/tdd/SKILL.md"))?.executable).toBe(false);
  chmodSync(path.join(dir, "run.sh"), 0o644);
  await mirrorFolder(drive, dir, "/library/s/tdd");
  expect(await bit()).toBe(false);
});

test("a file of exactly the drive's limit is written", async () => {
  const dir = skill("tdd", { "edge.bin": OVER - 1 });
  const drive = createFakeDrive();
  await writeLocalFolder(drive, dir, "/library/s/tdd");
  expect(drive.files().get("/library/s/tdd/edge.bin")?.length).toBe(OVER - 1);
});

test("a file the drive itself refuses as too large fails the write, naming it", async () => {
  const dir = skill("tdd", { "small.txt": "x" });
  const drive = createFakeDrive();
  const write = drive.write.bind(drive);
  drive.write = async (p, body, o) => {
    if (p.endsWith("/small.txt")) throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    return write(p, body, o);
  };
  await expect(writeLocalFolder(drive, dir, "/library/s/tdd")).rejects.toMatchObject({
    code: "file_too_large",
    message: "tdd/small.txt is over 72 MB, the drive's limit.",
  });
});

test("a name the drive rejects is still left out silently, whatever its size", async () => {
  const dir = skill("tdd", { "x.swp": OVER, "__pycache__/m.pyc": "c", "ok.txt": "ok" });
  const drive = createFakeDrive();
  await writeLocalFolder(drive, dir, "/library/s/tdd");
  expect([...drive.files().keys()].sort()).toEqual([
    "/library/s/tdd/SKILL.md",
    "/library/s/tdd/ok.txt",
  ]);
});
