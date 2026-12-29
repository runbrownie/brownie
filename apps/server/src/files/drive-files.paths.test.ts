import { describe, expect, test } from "vitest";
import type { DriveClient } from "../drive/client.ts";
import { ACCOUNTS, EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive, linkThrough } from "../drive/testing/fake-drive.ts";
import { ApiError } from "../errors.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { DriveFiles, isCredentialPath, parseDrivePath } from "./drive-files.ts";

/** The files of an agent's folder, or of a shared one that is at its place. */
async function filesOf(drive: DriveClient, path: string): Promise<DriveFiles> {
  if (path.startsWith("/agents/")) return new DriveFiles(drive, { kind: "agent", path });
  const { id: folderId } = await drive.setAcl(path, []);
  return new DriveFiles(drive, {
    kind: "shared",
    path,
    folderId,
    blocked: () => false,
    away: async () => {},
  });
}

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
    return { drive, files: await filesOf(drive, root) };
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

describe.each([EVERYONE, "/agents/ada"])(
  "a link whose target goes through another link, in %s",
  (root) => {
    const private_ = Buffer.from("private\n");
    const x = Buffer.from("x");

    async function setup(to: string, below = "plan.md") {
      const drive = createFakeDrive();
      await drive.write(`${root}/a.md`, Buffer.from("a"));
      await drive.setAcl(guardOf(EVERYONE), []);
      await drive.write(`${to}/${below}`, private_);
      await drive.write(`${to}/dir/in.md`, private_);
      await linkThrough(drive, { via: `${root}/via`, to, link: `${root}/file`, below });
      await linkThrough(drive, { via: `${root}/via2`, to, link: `${root}/dir`, below: "dir" });
      return { drive, files: await filesOf(drive, root) };
    }

    describe.each([
      ["a project's folder", projectFolder("p1"), "plan.md", "link_outside"],
      ["the accounts", ACCOUNTS, "plan.md", "credential_protected"],
      ["another agent's folder", "/agents/bo", "plan.md", "link_outside"],
      ["the guard", guardOf(EVERYONE), "plan.md", "link_outside"],
      ["the guard, by way of its folder", EVERYONE, ".brownie/plan.md", "link_outside"],
    ])("to %s", (_, to, below, code) => {
      const refused = { status: 403, code };

      test("is refused for every read, and its row has nothing of the target", async () => {
        const { files } = await setup(to, below);
        for (const read of [
          () => files.list(["file"]),
          () => files.open(["file"]),
          () => files.raw(["file"]),
        ])
          await expect(read()).rejects.toMatchObject(refused);
        expect((await files.list([])).entries.find((e) => e.name === "file")).toEqual({
          name: "file",
          kind: "file",
          isLink: true,
          linkTarget: `${root}/via/${below}`,
        });
      });

      test("is refused for every change, and deleting the link leaves the target", async () => {
        const { drive, files } = await setup(to, below);
        for (const write of [
          () => files.save(["file"], x, fileHash(private_)),
          () => files.upload(["file"], x, { replace: true }),
          () => files.mkdir(["file", "new"]),
          () => files.remove(["file", "in.md"]),
          () => files.undoRemove(["file", "in.md"], new Date()),
        ])
          await expect(write()).rejects.toMatchObject(refused);
        expect(await files.remove(["file"])).toEqual({ undo: null });
        expect(await drive.stat(`${root}/file`)).toBeUndefined();
        expect((await drive.read(`${to}/${below}`))?.body).toEqual(private_);
      });
    });

    test("a folder reached that way is refused too, with everything in it", async () => {
      const { drive, files } = await setup(projectFolder("p1"));
      const refused = { status: 403, code: "link_outside" };
      expect((await files.list([])).entries.find((e) => e.name === "dir")?.kind).toBe("file");
      for (const call of [
        () => files.list(["dir"]),
        () => files.open(["dir", "in.md"]),
        () => files.raw(["dir", "in.md"]),
        () => files.save(["dir", "in.md"], x, fileHash(private_)),
        () => files.save(["dir", "new.md"], x, null),
        () => files.upload(["dir", "new.md"], x),
        () => files.mkdir(["dir", "new"]),
        () => files.remove(["dir", "in.md"]),
        () => files.undoRemove(["dir", "gone.md"], new Date()),
      ])
        await expect(call()).rejects.toMatchObject(refused);
      expect((await drive.list(`${projectFolder("p1")}/dir`)).map((e) => e.name)).toEqual([
        "in.md",
      ]);
      expect((await drive.read(`${projectFolder("p1")}/dir/in.md`))?.body).toEqual(private_);
    });

    test("is followed while it stays inside", async () => {
      const { drive, files } = await setup(`${root}/real`);
      const rows = (await files.list([])).entries;
      expect(rows.find((e) => e.name === "file")).toMatchObject({ kind: "file", size: 8 });
      expect(rows.find((e) => e.name === "dir")).toMatchObject({ kind: "folder", isLink: true });
      expect((await files.list(["dir"])).entries).toMatchObject([{ name: "in.md" }]);
      expect((await files.open(["file"])).view).toMatchObject({ content: "private\n" });
      await files.save(["file"], x, fileHash(private_));
      expect((await drive.read(`${root}/real/plan.md`))?.body).toEqual(x);
      await files.upload(["dir", "new.md"], x);
      expect((await drive.read(`${root}/real/dir/new.md`))?.body).toEqual(x);
      expect((await drive.stat(`${root}/file`))?.kind).toBe("link");
    });

    test("a loop ends with Too many links, and still lists", async () => {
      const { drive, files } = await setup(`${root}/real`);
      await drive.write(`${root}/one`, x);
      await drive.link(`${root}/two`, `${root}/one`);
      await drive.remove(`${root}/one`);
      await drive.link(`${root}/one`, `${root}/two`);
      for (const call of [
        () => files.open(["one"]),
        () => files.list(["one"]),
        () => files.save(["one"], x, null),
      ])
        await expect(call()).rejects.toMatchObject({ code: "fs_error", message: "Too many links" });
      expect((await files.list([])).entries.map((e) => e.name)).toContain("one");
    });

    test("the bound on links is for the whole path, not for each link", async () => {
      const { drive, files } = await setup(`${root}/real`);
      await drive.link(`${root}/real/self`, `${root}/real`);
      const path = (n: number) => ["real", ...Array<string>(n).fill("self"), "plan.md"];
      expect((await files.open(path(16))).view).toMatchObject({ kind: "text" });
      await expect(files.open(path(17))).rejects.toMatchObject({ message: "Too many links" });
      await linkThrough(drive, {
        via: `${root}/hop`,
        to: `${root}/real`,
        link: `${root}/real/twice`,
        below: "dir",
      });
      // Each `twice` is two links, and `up` leads back.
      await drive.link(`${root}/real/dir/up`, `${root}/real`);
      const rounds = (n: number) => ["real", ...Array(n).fill(["twice", "up"]).flat(), "plan.md"];
      expect((await files.open(rounds(5))).view).toMatchObject({ kind: "text" });
      await expect(files.open(rounds(6))).rejects.toMatchObject({ message: "Too many links" });
    });
  },
);

test("an agent's two links into Everyone can be read, never written", async () => {
  const drive = createFakeDrive();
  const root = "/agents/ada";
  await drive.write(`${EVERYONE}/notes/n.md`, Buffer.from("n"));
  await linkThrough(drive, {
    via: `${root}/team`,
    to: EVERYONE,
    link: `${root}/notes`,
    below: "notes",
  });
  const files = await filesOf(drive, root);
  expect((await files.list([])).entries.find((e) => e.name === "notes")?.kind).toBe("folder");
  expect((await files.open(["notes", "n.md"])).view).toMatchObject({ content: "n" });
  const x = Buffer.from("x");
  for (const write of [
    () => files.save(["notes", "n.md"], x, fileHash(Buffer.from("n"))),
    () => files.upload(["notes", "new.md"], x),
    () => files.mkdir(["notes", "new"]),
    () => files.remove(["notes", "n.md"]),
  ])
    await expect(write()).rejects.toMatchObject({ status: 403, code: "link_outside" });
  expect((await drive.list(`${EVERYONE}/notes`)).map((e) => e.name)).toEqual(["n.md"]);
});
