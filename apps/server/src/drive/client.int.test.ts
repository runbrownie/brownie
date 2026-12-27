import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { syncAgyTokenLink } from "../harnesses/antigravity/credential.ts";
import { prepareCodexWorkspace } from "../harnesses/codex/workspace.ts";
import type { components } from "./api-types.ts";
import { DRIVE_OUTSIDE_FOLDER, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import {
  AGY_TOKEN_ACCOUNT_FILE,
  AGY_TOKEN_FILE,
  agyAccountFolder,
  agyAccountTokenFile,
} from "./layout.ts";
import { driveContract } from "./testing/drive-contract.ts";
import { DriveTokens } from "./tokens.ts";

/**
 * Against a real mindmount (compose service `mindmount-server`) that trusts the public key `pnpm drive-issuer-key`
 * prints for BROWNIE_SECRET_KEY as issuer "brownie". Run with BROWNIE_DRIVE_TESTS=1
 * BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("httpDriveClient against mindmount", () => {
  const tokens = new DriveTokens(driveIssuer(secret as string));
  const make = () => httpDriveClient({ url: url as string, token: (paths) => tokens.admin(paths) });
  const get = async (route: string, path: string) => {
    const res = await fetch(`${url}${route}?${new URLSearchParams({ path })}`, {
      headers: { authorization: `Bearer ${await tokens.admin()}` },
    });
    if (!res.ok) throw new Error(`${route} ${path}: ${res.status}`);
    return res.json();
  };
  driveContract(make, {
    followsFolderLinks: true,
    settingsOf: async (_, path) => {
      const acl = (await get("/v1/acl", path)) as components["schemas"]["AclResponse"];
      const { anchors } = (await get(
        "/v1/anchors",
        path,
      )) as components["schemas"]["AnchorsResponse"];
      return {
        list: acl.explicit
          ? acl.entries.map((e) => ({
              principal: `${e.principal_type as "user" | "group"}:${e.principal_id}` as const,
              write: e.can_write,
            }))
          : undefined,
        history: anchors.find((a) => a.path === path)?.history ?? undefined,
      };
    },
  });

  test("a token the drive doesn't trust rejects with 401", async () => {
    const drive = httpDriveClient({ url: url as string, token: async () => "x.y.z" });
    await expect(drive.stat("/anything")).rejects.toMatchObject({ status: 401 });
  });

  const MB = 1024 * 1024;
  test.each<[string, () => Buffer | Readable]>([
    ["stream", () => Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(MB / 8, 1)))],
    ["buffer", () => Buffer.alloc(8 * MB, 1)],
  ])(
    "a large %s outside the folder is refused as such, and nothing is written",
    async (_, body) => {
      const drive = make();
      const root = `/int-large-${randomUUID().slice(0, 8)}`;
      const elsewhere = `${root}/elsewhere`;
      try {
        await drive.write(`${elsewhere}/f`, Buffer.from("before"));
        await drive.link(`${root}/a/out`, elsewhere);
        const a = drive.within([`${root}/a`]);
        for (const name of ["f", "new"])
          await expect(a.write(`${root}/a/out/${name}`, body())).rejects.toMatchObject({
            status: 403,
            code: "outside_folder",
            message: DRIVE_OUTSIDE_FOLDER,
            folders: [`${root}/a`],
          });
        expect((await drive.list(elsewhere)).map((e) => e.name)).toEqual(["f"]);
        expect((await drive.read(`${elsewhere}/f`))?.body.toString()).toBe("before");
      } finally {
        await drive.removeFolder(root);
      }
    },
  );

  test("a start never writes through a link in the agent's folder", async () => {
    const drive = make();
    const root = `/int-start-${randomUUID().slice(0, 8)}`;
    const [theirs, skill, home] = [`${root}/theirs`, `${root}/review`, `${root}/dev/.codex-home`];
    const files = { "brownie.rules": "theirs", "notes.md": "notes" };
    try {
      for (const [name, body] of Object.entries(files))
        await drive.write(`${theirs}/${name}`, Buffer.from(body));
      await drive.write(`${skill}/SKILL.md`, Buffer.from("review"));
      for (const name of ["skills", "rules"]) await drive.link(`${home}/${name}`, theirs);

      const limited = drive.within([`${root}/dev`]);
      await prepareCodexWorkspace({
        drive: limited,
        agentFolder: `${root}/dev`,
        configFolder: home,
        driveRoot: "/home/agent/brownie",
        cwd: "/home/agent",
        writeGenerated: async (path, text) => {
          await limited.write(path, Buffer.from(text));
        },
        skills: [{ name: "review", dir: skill, own: false }],
        credential: { kind: "api_key" },
        log: { info() {} },
        handle: "dev",
        mcpUrl: "http://host/mcp",
        bwnPath: "/usr/local/bin/bwn",
        home: "/home/agent",
        effective: {
          doc: { settings: {}, mcp: {} },
          config: { harness: "codex" },
          capabilities: { mcpServers: [], env: [] },
        } as unknown as Effective,
      });

      expect((await drive.list(theirs)).map((e) => e.name).sort()).toEqual(Object.keys(files));
      for (const [name, body] of Object.entries(files))
        expect((await drive.read(`${theirs}/${name}`))?.body.toString()).toBe(body);
      for (const name of ["skills", "rules"])
        expect((await drive.stat(`${home}/${name}`))?.kind).toBe("dir");
      expect(await drive.stat(`${home}/skills/review`)).toMatchObject({
        kind: "link",
        linkTarget: skill,
      });
    } finally {
      await drive.removeFolder(root);
    }
  });

  test("a start's sign-in uses a token for the agent's folder and one for the account's", async () => {
    const drive = make();
    const key = `int-${randomUUID().slice(0, 8)}`;
    const [folder, account] = [`/int-sign-in-${key}`, agyAccountTokenFile(key)];
    try {
      await drive.write(account, Buffer.from("old"));
      await drive.write(`${folder}/${AGY_TOKEN_ACCOUNT_FILE}`, Buffer.from(key));
      await drive.write(`${folder}/${AGY_TOKEN_FILE}`, Buffer.from("new"));

      const synced = await syncAgyTokenLink(
        drive.within([folder]),
        drive.within([agyAccountFolder(key)]),
        folder,
        key,
        { info() {} },
      );

      expect(synced.link).toBe("restored");
      expect((await drive.read(account))?.body.toString()).toBe("new");
      expect(await drive.stat(`${folder}/${AGY_TOKEN_FILE}`)).toMatchObject({
        kind: "link",
        linkTarget: account,
      });
    } finally {
      await drive.removeFolder(folder);
      await drive.removeFolder(agyAccountFolder(key));
    }
  });
});
