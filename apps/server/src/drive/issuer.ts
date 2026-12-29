import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { deriveKey } from "../crypto/keys.ts";
import { callFailure, type DriveClient, DriveError, noAnswer } from "./client.ts";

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
export function driveIssuer(secretKey: string, tenant = "brownie"): DriveIssuer {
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
        tenant,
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

/** How long the drive has for its answer to each of the boot checks. */
const BOOT_TIMEOUT_MS = 10_000;

const cantReach = (driveUrl: string, e: unknown) =>
  new Error(`Can't reach the drive at ${driveUrl}: ${e instanceof Error ? e.message : String(e)}`, {
    cause: e,
  });

/**
 * Boot: the drive must accept this server's tokens. A 401 means mindmount trusts another key; a failure that
 * isn't a drive answer (the connection failed, or no answer in time) names the URL, since `fetch failed` alone says
 * nothing.
 */
export async function checkDriveIssuer(
  client: DriveClient,
  driveUrl: string,
  timeoutMs = BOOT_TIMEOUT_MS,
): Promise<void> {
  try {
    await client.stat("/", { timeoutMs });
  } catch (e) {
    if (e instanceof DriveError && e.status === 401) throw new Error(DRIVE_ISSUER_MISMATCH);
    if (e instanceof DriveError && !noAnswer(e)) throw e;
    throw cantReach(driveUrl, e);
  }
}

/** The `paths` of the API spec a drive server serves. The route needs no token. */
async function servedPaths(driveUrl: string, timeoutMs: number): Promise<object> {
  const res = await fetch(`${driveUrl.replace(/\/$/, "")}/v1/openapi.json`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`The drive answered ${res.status}.`);
  let paths: unknown;
  try {
    paths = JSON.parse(body)?.paths;
  } catch {
    // not JSON: not a spec either
  }
  if (typeof paths !== "object" || paths === null || Array.isArray(paths))
    throw new Error("Its answer isn't an API spec.");
  return paths;
}

/**
 * The oldest drive server Brownie works with, which can be older than the mount it runs (`MINDMOUNT_VERSION`). When it's
 * raised, `checkDriveVersion` needs a route or field that is new in that version.
 */
const OLDEST_DRIVE_SERVER = "0.0.2-rc.1";

/**
 * Boot: the drive server must be mindmount `OLDEST_DRIVE_SERVER` or later. It reports no version of its own, so its API
 * tells: `/v1/executable` is new in 0.0.2-rc.1.
 */
export async function checkDriveVersion(
  driveUrl: string,
  timeoutMs = BOOT_TIMEOUT_MS,
): Promise<void> {
  const paths = await servedPaths(driveUrl, timeoutMs).catch((e: unknown) => {
    throw cantReach(driveUrl, callFailure(e));
  });
  if (!Object.hasOwn(paths, "/v1/executable"))
    throw new Error(
      `The drive server at ${driveUrl} is too old. Brownie needs mindmount ${OLDEST_DRIVE_SERVER} or later.`,
    );
}
