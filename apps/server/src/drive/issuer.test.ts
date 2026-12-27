import { createPublicKey, verify } from "node:crypto";
import { expect, test } from "vitest";
import { type DriveClaims, driveIssuer } from "./issuer.ts";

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
