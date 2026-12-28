import { beforeEach, describe, expect, test } from "vitest";
import type { DriveClient, DriveEntry } from "../drive/client.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { isSvg } from "../uploads/sniff.ts";
import {
  listSkillFolder,
  openSkillFile,
  rawSkillFile,
  readSkillMdText,
  TEXT_CAP,
  TOTAL_COUNT_CAP,
  walkSkill,
} from "./skill-files.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const SKILL_MD = "---\nname: skill\n---\n# Skill\n";

const root = "/library/src/skill";
let drive: ReturnType<typeof createFakeDrive>;
const put = (rel: string, body: Buffer | string) =>
  drive.write(`${root}/${rel}`, Buffer.from(body));

beforeEach(async () => {
  drive = createFakeDrive();
  await put("SKILL.md", SKILL_MD);
  await put("scripts/run.sh", "#!/bin/sh\n");
  await put("references/a.md", "# a\n");
  await put("pic.png", PNG);
  await put("logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await put("bin.dat", Buffer.from([1, 2, 0, 3]));
  await put("big.txt", "a".repeat(TEXT_CAP + 1));
  await put(".git/config", "[remote]\n");
  await drive.write("/library/src/outside.txt", Buffer.from("secret"));
  await drive.write("/library/src/outside-dir/run.sh", Buffer.from("secret"));
  await drive.link(`${root}/link-out`, "/library/src/outside-dir");
  await drive.link(`${root}/references/link-file`, "/library/src/outside.txt");
});

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { status: number; code: string }) => ({ status: e.status, code: e.code }),
  );

const NOT_FOUND = { status: 404, code: "path_not_found" };
const INVALID = { status: 400, code: "invalid_path" };

describe("listSkillFolder", () => {
  test("lists the root folders first, then files by name", async () => {
    const l = await listSkillFolder(drive, root, "", await walkSkill(drive, root));
    expect(l.entries.map((e) => e.name)).toEqual([
      "references",
      "scripts",
      "SKILL.md",
      "big.txt",
      "bin.dat",
      "logo.svg",
      "pic.png",
    ]);
    expect(l.total).toBe(7);
  });
  test.each([".git", "link-out"])("hides %s", async (name) => {
    const l = await listSkillFolder(drive, root, "", await walkSkill(drive, root));
    expect(l.entries.map((e) => e.name)).not.toContain(name);
  });
  test("a link inside a folder is left out and isLink is always false", async () => {
    const l = await listSkillFolder(drive, root, "references", await walkSkill(drive, root));
    expect(l.entries.map((e) => e.name)).toEqual(["a.md"]);
    expect(l.entries.every((e) => e.isLink === false)).toBe(true);
  });
  test("never marks executables: the skill browser doesn't show them", async () => {
    const scripts = await listSkillFolder(drive, root, "scripts", await walkSkill(drive, root));
    expect(scripts.entries[0]).toMatchObject({ name: "run.sh", executable: false });
  });
});

describe("paths", () => {
  test.each(["../x", "a/../../x", "/etc/passwd", "a//b", "./x", "a\u0000b"])(
    "open of %j is invalid_path",
    async (p) => {
      expect(await refusal(openSkillFile(drive, root, p))).toEqual(INVALID);
    },
  );
  test.each(["../x", "a/../../x", "/etc/passwd", "a//b", "./x", "a\u0000b"])(
    "raw of %j is invalid_path",
    async (p) => {
      expect(await refusal(rawSkillFile(drive, root, p))).toEqual(INVALID);
    },
  );
  const missing = [
    ".git/config",
    ".GIT/config",
    "scripts/.Git/x",
    "link-out",
    "link-out/run.sh",
    "references/link-file",
    "nope.md",
    "a\\b",
  ];
  test.each(missing)("open of %j is path_not_found", async (p) => {
    expect(await refusal(openSkillFile(drive, root, p))).toEqual(NOT_FOUND);
  });
  test.each(missing)("raw of %j is path_not_found", async (p) => {
    expect(await refusal(rawSkillFile(drive, root, p))).toEqual(NOT_FOUND);
  });
});

describe("openSkillFile", () => {
  test("text with exact content and hash", async () => {
    const f = await openSkillFile(drive, root, "SKILL.md");
    expect(f.view).toEqual({
      kind: "text",
      content: SKILL_MD,
      hash: fileHash(Buffer.from(SKILL_MD)),
    });
    expect(f.executable).toBe(false);
  });
  test.each([
    ["pic.png", { kind: "image", mime: "image/png", width: 1, height: 1 }],
    ["logo.svg", { kind: "svg" }],
    ["big.txt", { kind: "file", tooLarge: true }],
    ["bin.dat", { kind: "file", tooLarge: false }],
    ["scripts", { kind: "folder" }],
  ])("%s opens as its view", async (p, view) => {
    expect((await openSkillFile(drive, root, p)).view).toEqual(view);
  });
  test("a file replaced by a link after the walk is not followed", async () => {
    await walkSkill(drive, root);
    await drive.remove(`${root}/scripts/run.sh`);
    await drive.link(`${root}/scripts/run.sh`, "/library/src/outside.txt");
    expect(await refusal(openSkillFile(drive, root, "scripts/run.sh"))).toEqual(NOT_FOUND);
    expect(await refusal(rawSkillFile(drive, root, "scripts/run.sh"))).toEqual(NOT_FOUND);
  });
  test("a folder in the middle replaced by a link is not followed", async () => {
    await drive.removeFolder(`${root}/scripts`);
    await drive.link(`${root}/scripts`, "/library/src/outside-dir");
    expect(await refusal(openSkillFile(drive, root, "scripts/run.sh"))).toEqual(NOT_FOUND);
  });
});

describe("rawSkillFile", () => {
  test("flags an image and streams its bytes", async () => {
    const png = await rawSkillFile(drive, root, "pic.png");
    const chunks: Buffer[] = [];
    for await (const c of png.stream as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
    expect(png).toMatchObject({
      size: PNG.length,
      name: "pic.png",
      image: "image/png",
      svg: false,
    });
  });
  test("flags an svg", async () => {
    expect((await rawSkillFile(drive, root, "logo.svg")).svg).toBe(true);
  });
  test("a folder is not_a_file", async () => {
    expect(await refusal(rawSkillFile(drive, root, "scripts"))).toEqual({
      status: 422,
      code: "not_a_file",
    });
  });
  test("a zero-byte file has no stream", async () => {
    await put("empty", "");
    const r = await rawSkillFile(drive, root, "empty");
    expect(r).toMatchObject({ size: 0, name: "empty", svg: false });
    expect(r.stream).toBeUndefined();
  });
});

describe("isSvg", () => {
  test.each([
    ['<svg xmlns="x"/>', true],
    ['<?xml version="1.0"?><svg/>', true],
    ["<!DOCTYPE svg PUBLIC>", true],
    ["<html></html>", false],
    ["plain text", false],
  ])("%j is %s", (text, expected) => {
    expect(isSvg(Buffer.from(text))).toBe(expected);
  });
});

describe("the cap", () => {
  const big = "/library/src/big-skill";
  beforeEach(async () => {
    for (let i = 0; i < 2050; i++)
      await drive.write(`${big}/many/f${String(i).padStart(4, "0")}`, Buffer.from("x"));
  });
  test("counts every file", async () => {
    expect((await walkSkill(drive, big)).total).toBe(2050);
  });
  test("lists only the 2,000 shown", async () => {
    const many = await listSkillFolder(drive, big, "many", await walkSkill(drive, big));
    expect(many.entries).toHaveLength(2000);
    expect(many.entries.at(-1)?.name).toBe("f1999");
  });
  test("the root lists the folder", async () => {
    const top = await listSkillFolder(drive, big, "", await walkSkill(drive, big));
    expect(top.entries.map((e) => e.name)).toContain("many");
  });
});

describe("the walk's cost bounds", () => {
  const entry = (name: string, kind: DriveEntry["kind"]): DriveEntry => ({
    id: null,
    path: `${root}/${name}`,
    name,
    kind,
    size: 0,
    etag: "",
    modifiedAt: "",
    canWrite: false,
    linkTarget: null,
    executable: false,
    hash: null,
  });
  const names = (n: number, kind: DriveEntry["kind"]) =>
    Array.from({ length: n }, (_, i) => entry(`e${String(i).padStart(6, "0")}`, kind));
  /** A drive whose `list` is stubbed: the walk's reads are counted, nothing is stored. */
  const stub = (list: (p: string) => DriveEntry[]) => {
    const calls = { n: 0 };
    const d = {
      list: async (p: string) => {
        calls.n++;
        return list(p);
      },
    } as unknown as DriveClient;
    return { d, calls };
  };

  test("stops at the cap on entries that are only folders (the visited counter)", async () => {
    // Only the root holds entries, all of them folders that are empty.
    const { d, calls } = stub((p) => (p === root ? names(TOTAL_COUNT_CAP + 50, "dir") : []));
    const walk = await walkSkill(d, root);
    // One list for the root and one per folder visited: without the visited cap there would be 100,051.
    expect(calls.n).toBe(TOTAL_COUNT_CAP + 1);
    expect(walk.total).toBe(0);
  });
  test("stops counting files at the cap and shows only 2,000", async () => {
    const { d } = stub((p) => (p === root ? names(TOTAL_COUNT_CAP + 50, "file") : []));
    const walk = await walkSkill(d, root);
    expect(walk.total).toBe(TOTAL_COUNT_CAP);
    expect(walk.shown.size).toBe(2000);
  });
});

describe("readSkillMdText", () => {
  test("cuts invalid bytes in one pass, within the cap", async () => {
    await put("SKILL.md", Buffer.alloc(250 * 1024, 0xff));
    const t0 = Date.now();
    const { text, cut } = await readSkillMdText(drive, root);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TEXT_CAP);
    expect(cut).toBe(false);
  });
  test("reads SKILL.md", async () => {
    expect(await readSkillMdText(drive, root)).toEqual({ text: SKILL_MD, cut: false });
  });
  test("cuts a large SKILL.md to 256 KB on a character boundary", async () => {
    await put("SKILL.md", "é".repeat(TEXT_CAP));
    const { text, cut } = await readSkillMdText(drive, root);
    expect(cut).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TEXT_CAP);
    expect(Buffer.byteLength(text)).toBeGreaterThan(TEXT_CAP - 4);
  });
  test("a SKILL.md that is a link reads as empty", async () => {
    await drive.remove(`${root}/SKILL.md`);
    await drive.link(`${root}/SKILL.md`, "/library/src/outside.txt");
    expect(await readSkillMdText(drive, root)).toEqual({ text: "", cut: false });
  });
});
