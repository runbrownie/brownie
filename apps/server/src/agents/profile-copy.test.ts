import { expect, test, vi } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import type { ProfileIndex } from "../profiles/profile-index.ts";
import { copyFiles, copyProfileTrees, readProfileCopy } from "./profile-copy.ts";

const text = async (drive: ReturnType<typeof createFakeDrive>, p: string) =>
  (await drive.read(p))?.body.toString();

test("creating from a profile copies its files and skills into the agent's drive folder", async () => {
  const drive = createFakeDrive();
  await drive.write("/profiles/dev/files/docs/guide.md", Buffer.from("guide"));
  await drive.write("/profiles/dev/files/notes.txt", Buffer.from("notes"));
  await drive.write("/profiles/dev/skills/review/SKILL.md", Buffer.from("review skill"));
  await drive.write("/profiles/dev/skills/review/scripts/run.sh", Buffer.from("#!/bin/sh"));
  await drive.write("/profiles/dev/avatar.svg", Buffer.from("<svg/>"));
  await drive.write("/profiles/dev/profile-only.txt", Buffer.from("not a tree"));

  await copyProfileTrees(drive, "dev", "agent01");

  expect(await text(drive, "/agents/agent01/docs/guide.md")).toBe("guide");
  expect(await text(drive, "/agents/agent01/notes.txt")).toBe("notes");
  expect(await text(drive, "/agents/agent01/skills/review/SKILL.md")).toBe("review skill");
  expect(await text(drive, "/agents/agent01/skills/review/scripts/run.sh")).toBe("#!/bin/sh");
  expect(await text(drive, "/avatars/agent01.svg")).toBe("<svg/>");
  // Only the trees move: the profile's own files stay where they are, and the source is untouched.
  expect(await drive.stat("/agents/agent01/profile-only.txt")).toBeUndefined();
  expect(await text(drive, "/profiles/dev/files/notes.txt")).toBe("notes");
});

test("a profile's executable scripts are executable in the agent's folder", async () => {
  const drive = createFakeDrive();
  const run = Buffer.from("#!/bin/sh");
  await drive.write("/profiles/dev/files/tool.sh", run, { executable: true });
  await drive.write("/profiles/dev/skills/review/scripts/run.sh", run, { executable: true });
  await drive.write("/profiles/dev/files/notes.txt", Buffer.from("notes"));

  await copyProfileTrees(drive, "dev", "agent09");

  const bit = async (p: string) => (await drive.stat(`/agents/agent09/${p}`))?.executable;
  expect(await bit("tool.sh")).toBe(true);
  expect(await bit("skills/review/scripts/run.sh")).toBe(true);
  expect(await bit("notes.txt")).toBe(false);
});

test("copying a profile's trees uses a token for the profile's folder and the agent's", async () => {
  const drive = createFakeDrive();
  await drive.write("/profiles/dev/files/a.txt", Buffer.from("a"));
  await drive.write("/profiles/dev/skills/review/SKILL.md", Buffer.from("review skill"));
  await drive.write("/profiles/dev/avatar.svg", Buffer.from("<svg/>"));
  await drive.write("/elsewhere/f", Buffer.from("f"));
  const within = vi.spyOn(drive, "within");

  await copyProfileTrees(drive, "dev", "agent06");
  for (const [folders] of within.mock.calls)
    expect(folders).toEqual(["/profiles/dev", "/agents/agent06"]);
  expect(within).toHaveBeenCalled();
  expect(await text(drive, "/agents/agent06/a.txt")).toBe("a");
  expect(await text(drive, "/agents/agent06/skills/review/SKILL.md")).toBe("review skill");
  expect(await text(drive, "/avatars/agent06.svg")).toBe("<svg/>");

  await drive.link("/agents/agent07/skills", "/elsewhere");
  await expect(copyProfileTrees(drive, "dev", "agent07")).rejects.toMatchObject({
    code: "outside_folder",
  });
  const skills = [...drive.files().keys()].filter((p) => p.startsWith("/agents/agent07/skills/"));
  expect(skills).toEqual([]);
});

test("a profile with no trees copies nothing, and a second agent gets its own copy", async () => {
  const drive = createFakeDrive();
  await copyProfileTrees(drive, "empty", "agent02");
  expect(await drive.stat("/agents/agent02")).toBeUndefined();
  expect(await drive.stat("/avatars/agent02.svg")).toBeUndefined();

  await drive.write("/profiles/dev/files/a.txt", Buffer.from("a"));
  await copyProfileTrees(drive, "dev", "agent03");
  await drive.write("/agents/agent03/a.txt", Buffer.from("edited by agent03"));
  await copyProfileTrees(drive, "dev", "agent04");
  expect(await text(drive, "/agents/agent04/a.txt")).toBe("a");
  expect(await text(drive, "/profiles/dev/files/a.txt")).toBe("a");
});

test("an oversized avatar is not copied", async () => {
  const drive = createFakeDrive();
  await drive.write("/profiles/dev/avatar.svg", Buffer.alloc(256 * 1024 + 1, "x"));
  await copyProfileTrees(drive, "dev", "agent05");
  expect(await drive.stat("/avatars/agent05.svg")).toBeUndefined();
});

test("a copy carries an Antigravity profile's antigravity.json (its deny rules) to the agent", () => {
  const profile = {
    texts: {
      "profile.yaml": "harness: antigravity\ndescription: The agy profile.\n",
      "antigravity.json": '{ "deny": ["command(rm -rf)"] }\n',
    },
  } as unknown as Awaited<ReturnType<ProfileIndex["loadValid"]>>;
  const files = copyFiles(readProfileCopy(profile, "agy"), "harness: antigravity\n");
  expect(files["antigravity.json"]).toBe('{ "deny": ["command(rm -rf)"] }\n');
  expect(files["settings.json"]).toBeNull();
});
