import { expect, test } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { avatarStat, MAX_AVATAR_BYTES, readAvatar } from "./avatar.ts";

const FILE = "/avatars/a1.svg";

test("version from the file's etag and size; null when missing, too large or not a file", async () => {
  const drive = createFakeDrive();
  expect(await avatarStat(drive, FILE)).toEqual({ version: null, tooLarge: false });
  expect(await readAvatar(drive, FILE)).toBeNull();
  await drive.write(FILE, Buffer.from("<svg/>"));
  const { version } = await avatarStat(drive, FILE);
  expect(version).toMatch(/^[0-9a-f]{12}-6$/);
  const read = await readAvatar(drive, FILE);
  expect(read?.version).toBe(version);
  expect(read?.body.toString()).toBe("<svg/>");

  // A rewrite changes the version, so a cached copy is replaced.
  await drive.write(FILE, Buffer.from("<svg>2</svg>"));
  expect((await avatarStat(drive, FILE)).version).not.toBe(version);

  await drive.write(FILE, Buffer.from("x".repeat(MAX_AVATAR_BYTES)));
  expect((await avatarStat(drive, FILE)).version).toMatch(new RegExp(`-${MAX_AVATAR_BYTES}$`));
  await drive.write(FILE, Buffer.from("x".repeat(MAX_AVATAR_BYTES + 1)));
  expect(await avatarStat(drive, FILE)).toEqual({ version: null, tooLarge: true });
  expect(await readAvatar(drive, FILE)).toBeNull();
});

test("a link where the avatar should be is absent, never followed", async () => {
  const drive = createFakeDrive();
  await drive.write("/avatars/real.svg", Buffer.from("<svg/>"));
  await drive.link(FILE, "/avatars/real.svg");
  expect(await avatarStat(drive, FILE)).toEqual({ version: null, tooLarge: false });
  expect(await readAvatar(drive, FILE)).toBeNull();
});

test("a folder named avatar.svg is absent", async () => {
  const drive = createFakeDrive();
  await drive.write("/profiles/p/avatar.svg/inner", Buffer.from("x"));
  expect(await avatarStat(drive, "/profiles/p/avatar.svg")).toEqual({
    version: null,
    tooLarge: false,
  });
  expect(await readAvatar(drive, "/profiles/p/avatar.svg")).toBeNull();
});
