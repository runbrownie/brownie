import { hkdfSync } from "node:crypto";

export type KeyPurpose =
  | "better-auth"
  | "drive-issuer"
  | "secret-encryption"
  | "signed-link"
  | "web-push"
  | `web-push/${number}`;
// A cryptographic constant, deliberately brand-free so a rename never touches it. Changing it changes every subkey:
// stored secrets and credentials no longer decrypt, sessions end and push subscriptions need renewing.
const SALT = "keys/v1";

/** The one place subkeys are derived from BROWNIE_SECRET_KEY (HKDF-SHA256, 32 bytes). */
export function deriveKey(root: string, purpose: KeyPurpose): Buffer {
  return Buffer.from(hkdfSync("sha256", root, SALT, purpose, 32));
}

export function authSecret(root: string): string {
  return deriveKey(root, "better-auth").toString("base64url");
}
