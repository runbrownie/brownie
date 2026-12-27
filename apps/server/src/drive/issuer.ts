import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { deriveKey } from "../crypto/keys.ts";
import { type DriveClient, DriveError, noAnswer } from "./client.ts";

export type DriveClaims = {
  sub: string;
  scope: "fs:read fs:write" | "fs:admin";
  ttlSeconds: number;
  /** The principal whose action this is (projects spec §4): the drive records it on what the call changes. */
  act?: string;
  /** The folders the token is for. Without them it is for the whole drive. */
  paths?: readonly string[];
};

export interface DriveIssuer {
  /** SPKI PEM: what mindmount's `[[auth.issuers]] public_key_file` reads. */
  publicPem: string;
  sign(claims: DriveClaims): string;
}

export const DRIVE_ISSUER_MISMATCH =
  "The drive doesn't accept this server's tokens. Run `pnpm drive-issuer-key` and add the key it prints to mindmount's issuer config.";

// The PKCS#8 DER header of an Ed25519 private key; the 32-byte seed follows it.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const b64url = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const HEADER = b64url({ typ: "JWT", alg: "EdDSA" });

/**
 * Brownie signs the drive's tokens with an Ed25519 key derived from BROWNIE_SECRET_KEY (HKDF, purpose
 * `drive-issuer`), so there is no key to store and the public key is stable for one secret.
 */
export function driveIssuer(secretKey: string): DriveIssuer {
  const seed = deriveKey(secretKey, "drive-issuer");
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
  return {
    publicPem,
    sign({ sub, scope, ttlSeconds, act, paths }) {
      const iat = Math.floor(Date.now() / 1000);
      const body = b64url({
        iss: "brownie",
        aud: "mindmount",
        tenant: "brownie",
        groups: [],
        scope,
        sub,
        ...(act === undefined ? {} : { act: { sub: act } }),
        iat,
        exp: iat + ttlSeconds,
        ...(paths && { paths }),
      });
      const signature = sign(null, Buffer.from(`${HEADER}.${body}`), privateKey);
      return `${HEADER}.${body}.${signature.toString("base64url")}`;
    },
  };
}

/**
 * Boot: the drive must accept this server's tokens. A 401 means mindmount trusts another key; a failure that
 * isn't a drive answer (the connection failed) names the URL, since `fetch failed` alone says nothing.
 */
export async function checkDriveIssuer(client: DriveClient, driveUrl: string): Promise<void> {
  try {
    await client.stat("/");
  } catch (e) {
    if (e instanceof DriveError && e.status === 401) throw new Error(DRIVE_ISSUER_MISMATCH);
    if (e instanceof DriveError && !noAnswer(e)) throw e;
    const reason = e instanceof Error ? e.message : String(e);
    throw new Error(`Can't reach the drive at ${driveUrl}: ${reason}`, { cause: e });
  }
}
