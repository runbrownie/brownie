import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DriveError } from "./client.ts";
import { checkDriveIssuer, DRIVE_ISSUER_MISMATCH, driveIssuer } from "./issuer.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { DriveTokens } from "./tokens.ts";

const SECRET = "tokens-test-secret-0123456789abcdef0123456789";
const claimsOf = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString("utf8"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

test("the admin token is fs:admin for the server, valid 10 minutes", async () => {
  const c = claimsOf(await new DriveTokens(driveIssuer(SECRET)).admin());
  expect(c).toMatchObject({ sub: "brownie", scope: "fs:admin" });
  expect(c.exp - c.iat).toBe(600);
});

test("the admin token is reused until 60 s before it expires, then a fresh one is minted", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const first = await tokens.admin();
  vi.advanceTimersByTime(9 * 60_000 - 1_000);
  expect(await tokens.admin()).toBe(first);
  vi.advanceTimersByTime(1_000);
  const next = await tokens.admin();
  expect(next).not.toBe(first);
  expect(claimsOf(next).iat).toBe(claimsOf(first).iat + 540);
  vi.advanceTimersByTime(60_000);
  expect(await tokens.admin()).toBe(next);
});

test("a token for a person's action is still the server's admin token, and names them", async () => {
  const c = claimsOf(await new DriveTokens(driveIssuer(SECRET)).admin("person-1"));
  expect(c).toMatchObject({ sub: "brownie", scope: "fs:admin", act: { sub: "person-1" } });
});

test("each person has their own cached token, apart from the server's, renewed like it", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const server = await tokens.admin();
  const a = await tokens.admin("a");
  const b = await tokens.admin("b");
  expect(claimsOf(a).act).toEqual({ sub: "a" });
  expect(claimsOf(b).act).toEqual({ sub: "b" });
  expect(claimsOf(server).act).toBeUndefined();
  vi.advanceTimersByTime(60_000);
  expect([await tokens.admin(), await tokens.admin("a"), await tokens.admin("b")]).toEqual([
    server,
    a,
    b,
  ]);
  vi.advanceTimersByTime(8 * 60_000);
  const next = await tokens.admin("a");
  expect(next).not.toBe(a);
  expect(claimsOf(next).act).toEqual({ sub: "a" });
});

test("a workload token names the principal's generation, can read and write, and lasts an hour", () => {
  const c = claimsOf(new DriveTokens(driveIssuer(SECRET)).workload("p-123", 4));
  expect(c).toMatchObject({ sub: "p-123.g4", scope: "fs:read fs:write" });
  expect(c.exp - c.iat).toBe(3600);
});

test("a drive that refuses the server's token fails the issuer check with the setup message", async () => {
  const drive = {
    ...createFakeDrive(),
    stat: async () => {
      throw new DriveError(401, "unauthorized", "bad token");
    },
  };
  await expect(checkDriveIssuer(drive, "http://drive.test")).rejects.toThrow(DRIVE_ISSUER_MISMATCH);
});

test("the issuer check passes a drive that accepts the token and rethrows other failures as they are", async () => {
  await expect(checkDriveIssuer(createFakeDrive(), "http://drive.test")).resolves.toBeUndefined();
  const down = {
    ...createFakeDrive(),
    stat: async () => {
      throw new DriveError(503, "unavailable", "The drive answered 503.");
    },
  };
  await expect(checkDriveIssuer(down, "http://drive.test")).rejects.toMatchObject({ status: 503 });
});

test("an unreachable drive fails the issuer check naming its URL and keeping the cause", async () => {
  const lost = new DriveError(502, "connection_lost", "The connection to the drive failed.");
  const unreachable = {
    ...createFakeDrive(),
    stat: async () => {
      throw lost;
    },
  };
  const err = await checkDriveIssuer(unreachable, "http://drive.test:9").catch((e) => e);
  expect(err.message).toBe(
    "Can't reach the drive at http://drive.test:9: The connection to the drive failed.",
  );
  expect(err.cause).toBe(lost);
});
