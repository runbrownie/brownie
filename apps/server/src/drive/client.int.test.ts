import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { prepareCodexWorkspace } from "../harnesses/codex/workspace.ts";
import { httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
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
  const make = () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    return httpDriveClient({ url: url as string, token: () => tokens.admin() });
  };
  driveContract(make);

  test("a token the drive doesn't trust rejects with 401", async () => {
    const drive = httpDriveClient({ url: url as string, token: async () => "x.y.z" });
    await expect(drive.stat("/anything")).rejects.toMatchObject({ status: 401 });
  });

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

      await prepareCodexWorkspace({
        drive,
        agentFolder: `${root}/dev`,
        configFolder: home,
        driveRoot: "/home/agent/brownie",
        cwd: "/home/agent",
        writeGenerated: async (path, text) => {
          await drive.write(path, Buffer.from(text));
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
});
