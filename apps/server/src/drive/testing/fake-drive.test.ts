import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { DRIVE_TOO_LARGE, DriveError } from "../client.ts";
import { driveContract } from "./drive-contract.ts";
import { createFakeDrive } from "./fake-drive.ts";

driveContract(() => createFakeDrive());

describe("the fake's size limit", () => {
  test("a body of 72 MiB plus one byte is rejected with the too-large error", async () => {
    const drive = createFakeDrive();
    const err = await drive.write("/t/big", Buffer.alloc(72 * 1024 * 1024 + 1)).catch((e) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 413, code: "too_large", message: DRIVE_TOO_LARGE });
  });

  test("a stream is aborted once it passes the limit", async () => {
    const drive = createFakeDrive();
    let pulled = 0;
    const chunk = Buffer.alloc(8 * 1024 * 1024);
    async function* endless() {
      while (pulled < 100) {
        pulled++;
        yield chunk;
      }
    }
    const err = await drive.write("/t/big", Readable.from(endless())).catch((e) => e);
    expect(err).toMatchObject({ status: 413, message: DRIVE_TOO_LARGE });
    expect(pulled).toBeLessThanOrEqual(11);
  });

  test("a body of exactly 72 MiB is accepted", async () => {
    const drive = createFakeDrive();
    await drive.write("/t/ok", Buffer.alloc(72 * 1024 * 1024));
    expect((await drive.stat("/t/ok"))?.size).toBe(72 * 1024 * 1024);
  });
});

describe("the fake's inspection helpers", () => {
  test("acl, anchor and files report what was set", async () => {
    const drive = createFakeDrive();
    await drive.setAcl("/t/team", [{ principal: "group:g", write: false }]);
    await drive.setAnchor("/t/team", "off");
    await drive.write("/t/team/a", Buffer.from("x"));
    expect(drive.acl("/t/team")).toEqual([{ principal: "group:g", write: false }]);
    expect(drive.anchor("/t/team")).toBe("off");
    expect([...drive.files().keys()]).toEqual(["/t/team/a"]);
  });
});

describe("the fake's folders", () => {
  test("removeFolder takes the folder's anchors and ACLs with it, so it no longer exists", async () => {
    const drive = createFakeDrive();
    await drive.setAnchor("/t/cfg", "off");
    await drive.setAcl("/t/cfg/sub", [{ principal: "user:u", write: false }]);
    await drive.write("/t/cfg/a", Buffer.from("x"));
    await drive.removeFolder("/t/cfg");
    expect(await drive.stat("/t/cfg")).toBeUndefined();
    expect(drive.anchor("/t/cfg")).toBeUndefined();
    expect(drive.acl("/t/cfg/sub")).toBeUndefined();
  });
});
