import { createPublicKey, verify } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, onTestFinished, test } from "vitest";
import { httpDriveClient } from "./client.ts";
import { checkDriveIssuer, checkDriveVersion, type DriveClaims, driveIssuer } from "./issuer.ts";
import { MINDMOUNT_VERSION } from "./mount-config.ts";

const SECRET = "issuer-test-secret-0123456789abcdef0123456789";
const OTHER = "issuer-test-other-0123456789abcdef0123456789";

const parts = (token: string) => {
  const [head, body, sig] = token.split(".") as [string, string, string];
  const json = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  return { head, body, sig, header: json(head), claims: json(body) };
};
const verifies = (token: string, publicPem: string) => {
  const { head, body, sig } = parts(token);
  return verify(
    null,
    Buffer.from(`${head}.${body}`),
    createPublicKey(publicPem),
    Buffer.from(sig, "base64url"),
  );
};
const claims: DriveClaims = { sub: "p1.g0", scope: "fs:read fs:write", ttlSeconds: 3600 };

test("the public key is the same for one secret and differs for another", () => {
  const a = driveIssuer(SECRET).publicPem;
  expect(a).toMatch(/^-----BEGIN PUBLIC KEY-----\n[\s\S]+\n-----END PUBLIC KEY-----\n$/);
  expect(driveIssuer(SECRET).publicPem).toBe(a);
  expect(driveIssuer(OTHER).publicPem).not.toBe(a);
  expect(createPublicKey(a).asymmetricKeyType).toBe("ed25519");
});

test("a token verifies with the issuer's public key and carries exactly the drive's claims", () => {
  const issuer = driveIssuer(SECRET);
  const before = Math.floor(Date.now() / 1000);
  const token = issuer.sign(claims);
  const after = Math.floor(Date.now() / 1000);
  expect(verifies(token, issuer.publicPem)).toBe(true);
  const { header, claims: c } = parts(token);
  expect(header).toEqual({ typ: "JWT", alg: "EdDSA" });
  expect(c).toEqual({
    iss: "brownie",
    aud: "mindmount",
    tenant: "brownie",
    groups: [],
    scope: "fs:read fs:write",
    sub: "p1.g0",
    iat: expect.any(Number),
    exp: expect.any(Number),
  });
  expect(c.iat).toBeGreaterThanOrEqual(before);
  expect(c.iat).toBeLessThanOrEqual(after);
  expect(c.exp - c.iat).toBe(3600);
});

test("a token signed from another secret doesn't verify with this server's key", () => {
  const token = driveIssuer(OTHER).sign(claims);
  expect(verifies(token, driveIssuer(SECRET).publicPem)).toBe(false);
});

test("a token whose claims were changed after signing doesn't verify", () => {
  const issuer = driveIssuer(SECRET);
  const { head, sig } = parts(issuer.sign(claims));
  const forged = Buffer.from(
    JSON.stringify({ ...parts(issuer.sign(claims)).claims, scope: "fs:admin" }),
  ).toString("base64url");
  expect(verifies(`${head}.${forged}.${sig}`, issuer.publicPem)).toBe(false);
});

test("a token for someone's action names them as its actor", () => {
  const issuer = driveIssuer(SECRET);
  const token = issuer.sign({ ...claims, act: "person-1" });
  expect(verifies(token, issuer.publicPem)).toBe(true);
  expect(parts(token).claims.act).toEqual({ sub: "person-1" });
});

/** The URL of a server that does what `handle` says. */
async function serving(handle: RequestListener) {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test.each<[string, RequestListener]>([
  ["never answers", () => {}],
  ["stops in the middle of its answer", (_req, res) => void res.writeHead(200).write("{")],
])("the issuer check fails on a drive that %s when the time is up", async (_, handle) => {
  const url = await serving(handle);
  const drive = httpDriveClient({ url, token: async () => "t" });
  const err = await checkDriveIssuer(drive, url, 50).catch((e) => e);
  expect(err.message).toBe(`Can't reach the drive at ${url}: The drive didn't answer in time.`);
});

describe("the drive server's version", () => {
  test("a drive whose API has /v1/executable passes, on one GET of its spec", async () => {
    const calls: string[] = [];
    const url = await serving((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      res.end(JSON.stringify({ paths: { "/v1/stat": {}, "/v1/executable": {} } }));
    });
    await expect(checkDriveVersion(url)).resolves.toBeUndefined();
    expect(calls).toEqual(["GET /v1/openapi.json"]);
  });

  test("a drive whose API doesn't have it is too old, and the error names the version to have", async () => {
    const url = await serving((_req, res) =>
      res.end(JSON.stringify({ paths: { "/v1/stat": {} } })),
    );
    const err = await checkDriveVersion(url).catch((e) => e);
    expect(err.message).toBe(
      `The drive server at ${url} is too old. Brownie needs mindmount ${MINDMOUNT_VERSION} or later.`,
    );
  });

  test.each([
    ["a web page", "<html></html>"],
    ["null", "null"],
    ["JSON without paths", '{"ok":true}'],
    ["paths that are a list", '{"paths":[]}'],
    ["paths that are null", '{"paths":null}'],
  ])("an answer that isn't a spec (%s) fails with the reason", async (_, body) => {
    const url = await serving((_req, res) => res.end(body));
    const err = await checkDriveVersion(url).catch((e) => e);
    expect(err.message).toBe(`Can't reach the drive at ${url}: Its answer isn't an API spec.`);
  });

  test("an error status fails with the status", async () => {
    const url = await serving((_req, res) => res.writeHead(503).end("{}"));
    const err = await checkDriveVersion(url).catch((e) => e);
    expect(err.message).toBe(`Can't reach the drive at ${url}: The drive answered 503.`);
  });

  test.each<[string, RequestListener]>([
    ["never answers", () => {}],
    ["stops in the middle of its answer", (_req, res) => void res.writeHead(200).write("{")],
  ])("a drive that %s fails when the time is up", async (_, handle) => {
    const url = await serving(handle);
    const err = await checkDriveVersion(url, 50).catch((e) => e);
    expect(err.message).toBe(`Can't reach the drive at ${url}: The drive didn't answer in time.`);
  });

  test("a drive that refuses the connection fails with the reason", async () => {
    const err = await checkDriveVersion("http://127.0.0.1:1").catch((e) => e);
    expect(err.message).toBe(
      "Can't reach the drive at http://127.0.0.1:1: The connection to the drive failed.",
    );
  });
});
