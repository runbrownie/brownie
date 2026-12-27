import { describe, expect, test } from "vitest";
import { EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { ApiError } from "../errors.ts";
import { DriveFiles, isCredentialPath, parseDrivePath } from "./drive-files.ts";

describe("parseDrivePath", () => {
  test.each(["/etc", "a/../b", "..", "./a", "a//b", "a/", "a\0b"])(
    "%j is refused as invalid_path",
    (raw) => {
      let caught: unknown;
      try {
        parseDrivePath(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect(caught).toMatchObject({ status: 400, code: "invalid_path" });
    },
  );

  test.each([
    ["", []],
    ["projects/brownie/a b#1%.md", ["projects", "brownie", "a b#1%.md"]],
    [".claude-config", [".claude-config"]],
  ])("%j parses to its segments", (raw, segments) => {
    expect(parseDrivePath(raw)).toEqual(segments);
  });
});

describe("isCredentialPath", () => {
  test.each([
    "/agents/abc/.codex-home/auth.json",
    "/agents/abc/.codex-home-s1/auth.json",
    "/accounts/chatgpt/acme/auth.json",
    "/accounts",
  ])("%s is a credential", (p) => expect(isCredentialPath(p)).toBe(true));

  test.each([
    "/agents/abc/auth.json",
    "/agents/abc/.codex-home/config.toml",
    "/agents/abc/notes/.codex-home/other/auth.json",
    "/shared/everyone/accounts/x",
  ])("%s is not", (p) => expect(isCredentialPath(p)).toBe(false));
});

describe("the Antigravity token link (spec §16 M7)", () => {
  test("Files lists the token link as a credential file", () => {
    for (const p of [
      "/agents/abc/.agy-home/antigravity-cli/antigravity-oauth-token-unified",
      "/agents/abc/.agy-home-s1/antigravity-cli/antigravity-oauth-token-unified",
      "/accounts/antigravity/0123456789abcdef/.gemini/antigravity-cli/antigravity-oauth-token-unified",
    ])
      expect(isCredentialPath(p), p).toBe(true);
    for (const p of [
      "/agents/abc/.agy-home/antigravity-cli/settings.json",
      "/agents/abc/antigravity-cli/antigravity-oauth-token-unified",
      "/agents/abc/notes/.agy-home/x/antigravity-cli/antigravity-oauth-token-unified",
    ])
      expect(isCredentialPath(p), p).toBe(false);
  });
});

describe.each([EVERYONE, projectFolder("p")])("the guard of %s", (root) => {
  async function setup() {
    const drive = createFakeDrive();
    await drive.setAcl(guardOf(root), []);
    await drive.setAcl(root, []);
    await drive.setAnchor(root, "on");
    await drive.write(`${root}/a.md`, Buffer.from("a"));
    return { drive, files: new DriveFiles(drive, root) };
  }

  test("isn't listed or counted", async () => {
    const { files } = await setup();
    expect(await files.list([])).toMatchObject({ entries: [{ name: "a.md" }], total: 1 });
  });

  test("is not there to open, and nothing can be made, changed or deleted at its name", async () => {
    const { drive, files } = await setup();
    const x = Buffer.from("x");
    for (const at of [[".brownie"], [".brownie", "x"]]) {
      for (const read of [files.list(at), files.open(at), files.raw(at)])
        await expect(read).rejects.toMatchObject({ status: 404, code: "path_not_found" });
      for (const write of [
        files.save(at, x, null),
        files.upload(at, x),
        files.upload(at, x, { replace: true }),
        files.mkdir(at),
        files.remove(at),
        files.undoRemove(at, new Date()),
      ])
        await expect(write).rejects.toMatchObject({ status: 422, code: "name_refused" });
    }
    expect(await drive.list(root)).toMatchObject([
      { name: ".brownie", kind: "dir" },
      { name: "a.md" },
    ]);
    expect(await drive.list(guardOf(root))).toEqual([]);
    expect(drive.acl(guardOf(root))).toEqual([]);
  });

  test("a link to it shows nothing of it and leads nowhere; the same name deeper is an ordinary one", async () => {
    const { drive, files } = await setup();
    await drive.link(`${root}/l`, guardOf(root));
    expect((await files.list([])).entries).toContainEqual({
      name: "l",
      kind: "file",
      isLink: true,
      linkTarget: guardOf(root),
    });
    await expect(files.list(["l"])).rejects.toMatchObject({ code: "link_outside" });
    await files.mkdir(["sub"]);
    await files.mkdir(["sub", ".brownie"]);
    expect((await files.list(["sub"])).entries).toMatchObject([{ name: ".brownie" }]);
  });
});
