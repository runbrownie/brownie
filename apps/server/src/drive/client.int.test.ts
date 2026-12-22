import { describe, expect, test } from "vitest";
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
});
