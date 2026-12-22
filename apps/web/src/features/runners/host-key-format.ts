/** A host key as the person reads it everywhere: "SHA256:abc… (ssh-ed25519)". */
export const fingerprintText = (sha256: string, type: string): string => `${sha256} (${type})`;

/**
 * The server's "<type> SHA256:<base64>" (a pin, or the key a host offered) in that reading; anything else is shown as
 * it came.
 */
export function hostKeyText(stored: string): string {
  const m = /^(\S+) (SHA256:\S+)$/.exec(stored.trim());
  return m?.[1] && m[2] ? fingerprintText(m[2], m[1]) : stored;
}
