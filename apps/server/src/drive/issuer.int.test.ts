import { describe, expect, test } from "vitest";
import { httpDriveClient } from "./client.ts";
import {
  checkDriveIssuer,
  checkDriveVersion,
  DRIVE_ISSUER_MISMATCH,
  driveIssuer,
} from "./issuer.ts";
import { DriveTokens } from "./tokens.ts";

/**
 * Against a real mindmount that trusts the public key `pnpm drive-issuer-key` prints for BROWNIE_SECRET_KEY as issuer
 * "brownie". Run with BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("Brownie's tokens against mindmount", () => {
  test("the drive accepts the server's admin token", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    expect(await drive.stat("/")).toMatchObject({ kind: "dir" });
    await expect(checkDriveIssuer(drive, "http://drive.test")).resolves.toBeUndefined();
  });

  test("the drive server is new enough", async () => {
    await expect(checkDriveVersion(url as string)).resolves.toBeUndefined();
  });

  test("a token from another secret is refused, and the issuer check says how to fix it", async () => {
    const other = new DriveTokens(driveIssuer(`${secret}-another`));
    const drive = httpDriveClient({ url: url as string, token: (o) => other.admin(o) });
    await expect(drive.stat("/")).rejects.toMatchObject({ status: 401 });
    await expect(checkDriveIssuer(drive, "http://drive.test")).rejects.toThrow(
      DRIVE_ISSUER_MISMATCH,
    );
  });
});
