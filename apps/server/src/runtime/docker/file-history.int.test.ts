import { randomUUID } from "node:crypto";
import type { DeletedFiles } from "@brownie/shared";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { insertAgent } from "../../agents/testing/rows.ts";
import { type DriveClient, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { projectFolder } from "../../drive/layout.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { driveInFolder } from "../../drive/testing/drive-in-folder.ts";
import { startMount } from "../../drive/testing/drive-mount.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
import { makeTestApp, TEST_ORIGIN } from "../../test/helpers.ts";
import { testRef } from "../../test/principals.ts";
import { dockerodeClient } from "./client.ts";

/**
 * A file's history when a program in an agent's container changes it: against a real mindmount, through a mount in a
 * container of its own on the host's network. Gated: `BROWNIE_DOCKER_TESTS=1` with the drive's own gate
 * (`BROWNIE_DRIVE_TESTS=1`, `BROWNIE_DRIVE_URL`, `BROWNIE_SECRET_KEY`), and a pinned `DATABASE_URL`.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled =
  process.env.BROWNIE_DOCKER_TESTS === "1" &&
  process.env.BROWNIE_DRIVE_TESTS === "1" &&
  !!url &&
  !!secret;

describe.skipIf(!enabled)("history through a mount", () => {
  const base = `/t-${randomUUID().slice(0, 8)}`;
  const agent = randomUUID();
  let tokens: DriveTokens;
  let drive: DriveClient;
  let mount: Awaited<ReturnType<typeof startMount>> | undefined;
  /** A command in the mount's container, with the folder under test as its working folder. */
  const sh = async (command: string) => mount?.sh(`${base}/p`, command);

  // Making a container doesn't pull its image.
  beforeAll(async () => {
    const docker = dockerodeClient();
    if ((await docker.imageId(MOUNT_IMAGE)) === undefined)
      await docker.pull(MOUNT_IMAGE, AbortSignal.timeout(5 * 60_000));
  }, 6 * 60_000);

  beforeAll(async () => {
    tokens = new DriveTokens(driveIssuer(secret as string));
    drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    await drive.setAnchor(base, "on");
    await drive.setAcl(base, [{ principal: `user:${subjectOf(agent, 0)}`, write: true }]);
    await drive.write(`${base}/p/.keep`, Buffer.from(""));
    mount = await startMount({ url: url as string, token: tokens.workload(agent, 0) });
    await vi.waitFor(() => sh("cat .keep"), { timeout: 15_000, interval: 100 });
  }, 60_000);

  afterAll(async () => {
    await mount?.stop();
    await drive?.removeFolder(base);
  }, 60_000);

  /** The mount learns of a file written through the API a moment later. */
  const seen = (name: string) =>
    vi.waitFor(() => sh(`cat ${name}`), { timeout: 15_000, interval: 100 });
  const at = (name: string) => `${base}/p/${name}`;
  const text = async (path: string, id?: number) =>
    (await drive.read(path, { at: id }))?.body.toString();
  const arrives = (path: string, body: string) =>
    expect.poll(() => text(path), { timeout: 15_000 }).toBe(body);

  test.each([
    ["a temporary file renamed over it", "printf new > f.tmp\nmv f.tmp", "f.tmp"],
    ["`sed -i`", "sed -i s/old/new/", undefined],
  ])(
    "a save by %s writes on the file, which keeps its earlier versions",
    async (_, save, tmp) => {
      const name = `${randomUUID().slice(0, 8)}.md`;
      const file = at(name);
      await drive.write(file, Buffer.from("old"));
      const { id } = (await drive.stat(file)) ?? {};
      const mark = (await drive.lastChangeId(base)) as number;

      await seen(name);
      await sh(`${save} ${name}`);
      await arrives(file, "new");

      const rows = async () =>
        (await drive.changes(base, { recursive: true })).changes
          .filter((c) => c.id > mark)
          .reverse();
      await expect.poll(async () => (await rows()).length).toBe(3);
      const [created, written, deleted] = await rows();
      const temporary = created?.path as string;
      if (tmp) expect(temporary).toBe(at(tmp));
      expect(created).toMatchObject({ op: "create" });
      expect(written).toMatchObject({ op: "write", path: file, fileId: id });
      expect(deleted).toMatchObject({ op: "delete", path: temporary, fileId: created?.fileId });
      expect(written?.operation).toBe(deleted?.operation);
      expect(written?.operation).not.toBe(created?.operation);
      expect(written?.hash).toEqual(expect.any(String));
      expect([created?.hash, deleted?.hash]).toEqual([written?.hash, written?.hash]);

      expect((await drive.stat(file))?.id).toBe(id);
      const versions = (await drive.versions(file)) ?? [];
      expect(versions.map((v) => v.kind)).toEqual(["save", "create"]);
      expect(await text(file, versions.at(-1)?.id)).toBe("old");
    },
    60_000,
  );

  test("a rename and a move keep the file's earlier versions", async () => {
    const dir = randomUUID().slice(0, 8);
    await drive.write(at(`${dir}/a.md`), Buffer.from("old"));
    await seen(`${dir}/a.md`);
    await sh(`printf new > ${dir}/a.md`);
    await arrives(at(`${dir}/a.md`), "new");
    await sh(`mv ${dir}/a.md ${dir}/b.md\nmkdir ${dir}/sub\nmv ${dir}/b.md ${dir}/sub/b.md`);
    await sh(`mv ${dir}/sub ${dir}/moved`);
    const file = at(`${dir}/moved/b.md`);
    await arrives(file, "new");
    const versions = (await drive.versions(file)) ?? [];
    expect(versions.map((v) => [v.kind, v.path])).toEqual([
      ["move", file],
      ["move", at(`${dir}/sub/b.md`)],
      ["move", at(`${dir}/b.md`)],
      ["save", at(`${dir}/a.md`)],
      ["create", at(`${dir}/a.md`)],
    ]);
    const oldest = versions.at(-1);
    expect(await text(oldest?.path as string, oldest?.id)).toBe("old");
  }, 60_000);

  describe("in a project", () => {
    const root = `/int-${randomUUID().slice(0, 8)}`;
    const assigned = randomUUID();
    let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;
    let mounted: Awaited<ReturnType<typeof startMount>> | undefined;
    afterAll(async () => {
      await mounted?.stop();
      await app?.close();
      await drive?.removeFolder(root);
    }, 60_000);

    test("a folder of 1,100 files that is removed is one row, and a save by a rename is none", async () => {
      const inRoot = driveInFolder(drive, root);
      app = await makeTestApp({ drive: inRoot });
      const { app: server, sql } = app;
      const { cookie } = await app.signUpUser();
      const headers = { cookie, origin: TEST_ORIGIN };
      await insertAgent(sql, { id: assigned, handle: `pr-${assigned.slice(0, 8)}` });
      await server.acl.syncAgent(assigned);
      const payload = { name: "Mounted", agents: [testRef(assigned)] };
      const made = await server.inject({ method: "POST", url: "/api/projects", headers, payload });
      expect(made.statusCode, made.body).toBe(201);
      const { id, folder } = made.json().project;
      const path = projectFolder(folder);
      const deleted = async () => {
        const url = `/api/projects/${id}/deleted`;
        const res = await server.inject({ method: "GET", url, headers });
        expect(res.statusCode, res.body).toBe(200);
        return res.json<DeletedFiles>();
      };
      const rows = async () => (await deleted()).entries.map((e) => [e.path, e.kind, e.files]);
      const text = async (file: string) => (await inRoot.read(`${path}/${file}`))?.body.toString();
      const here = await startMount({ url: url as string, token: tokens.workload(assigned, 0) });
      mounted = here;
      const run = (command: string) => here.sh(`${root}${path}`, command);
      const shown = (file: string) =>
        vi.waitFor(() => run(`cat ${file}`), { timeout: 15_000, interval: 100 });

      await inRoot.write(`${path}/s.md`, Buffer.from("old"));
      for (let i = 0; i < 1100; i += 25)
        await Promise.all(
          Array.from({ length: 25 }, (_, n) =>
            inRoot.write(`${path}/many/${n % 5}/f${i + n}`, Buffer.from("x")),
          ),
        );
      await shown("s.md");
      await run("printf new > s.tmp\nmv s.tmp s.md");
      await expect.poll(() => text("s.md"), { timeout: 15_000 }).toBe("new");
      await run("sed -i s/new/newer/ s.md");
      await expect.poll(() => text("s.md"), { timeout: 15_000 }).toBe("newer");
      expect(await rows()).toEqual([]);

      await shown("many/4/f1099");
      await run("rm -r many");
      await expect.poll(rows, { timeout: 60_000 }).toEqual([["many", "folder", 1100]]);
      const { entries, next } = await deleted();
      expect(next).toBeUndefined();
      expect(entries[0]?.by).toEqual({ ref: testRef(assigned) });
    }, 240_000);
  });
});
