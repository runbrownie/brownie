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
  const c = claimsOf(await new DriveTokens(driveIssuer(SECRET)).admin({ act: "person-1" }));
  expect(c).toMatchObject({ sub: "brownie", scope: "fs:admin", act: { sub: "person-1" } });
});

test("each person has their own cached token, apart from the server's, renewed like it", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const server = await tokens.admin();
  const a = await tokens.admin({ act: "a" });
  const b = await tokens.admin({ act: "b" });
  expect(claimsOf(a).act).toEqual({ sub: "a" });
  expect(claimsOf(b).act).toEqual({ sub: "b" });
  expect(claimsOf(server).act).toBeUndefined();
  vi.advanceTimersByTime(60_000);
  expect([
    await tokens.admin(),
    await tokens.admin({ act: "a" }),
    await tokens.admin({ act: "b" }),
  ]).toEqual([server, a, b]);
  vi.advanceTimersByTime(8 * 60_000);
  const next = await tokens.admin({ act: "a" });
  expect(next).not.toBe(a);
  expect(claimsOf(next).act).toEqual({ sub: "a" });
});

test("an admin token for folders names them, and one without folders names none", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  expect(claimsOf(await tokens.admin({ paths: ["/a"] }))).toMatchObject({
    scope: "fs:admin",
    paths: ["/a"],
  });
  expect(claimsOf(await tokens.admin())).not.toHaveProperty("paths");
});

test("the same folders in another order reuse the token, and other folders get their own", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const both = await tokens.admin({ paths: ["/b", "/a"] });
  vi.advanceTimersByTime(1_000);
  expect(await tokens.admin({ paths: ["/a", "/b"] })).toBe(both);
  expect(claimsOf(await tokens.admin({ paths: ["/a"] })).paths).toEqual(["/a"]);
  expect(claimsOf(await tokens.admin({ paths: ["/a,/b"] })).paths).toEqual(["/a,/b"]);
  vi.advanceTimersByTime(9 * 60_000);
  expect(await tokens.admin({ paths: ["/a", "/b"] })).not.toBe(both);
});

test("a token is cached by the person and the folders together", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const asked = [
    {},
    { act: "a" },
    { paths: ["/a"] },
    { act: "a", paths: ["/a"] },
    { act: "b", paths: ["/a"] },
    { act: "a", paths: ["/b"] },
  ];
  const minted: string[] = [];
  for (const o of asked) minted.push(await tokens.admin(o));
  expect(new Set(minted).size).toBe(asked.length);
  for (const [i, o] of asked.entries()) {
    const c = claimsOf(minted[i] as string);
    expect({ act: c.act, paths: c.paths }).toEqual({
      act: o.act && { sub: o.act },
      paths: o.paths,
    });
    expect(await tokens.admin(o)).toBe(minted[i]);
  }
});

test("an expired token is dropped when another one is minted", async () => {
  const tokens = new DriveTokens(driveIssuer(SECRET));
  const start = Date.now();
  const first = await tokens.admin({ paths: ["/a"] });
  vi.advanceTimersByTime(9 * 60_000);
  await tokens.admin({ paths: ["/b"] });
  vi.setSystemTime(start + 1_000);
  expect(await tokens.admin({ paths: ["/a"] })).not.toBe(first);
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
