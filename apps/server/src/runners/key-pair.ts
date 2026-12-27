import ssh2 from "ssh2";

const readable = (key: string) => {
  try {
    return !(ssh2.utils.parseKey(key) instanceof Error);
  } catch {
    return false;
  }
};

/**
 * A new Ed25519 pair ssh2 can read back. About one in 300 of those it generates can't be parsed (#480), neither by
 * Brownie nor by the machine given the public key, so such a pair is made again.
 */
export function ed25519KeyPair(comment?: string) {
  for (let tries = 0; tries < 5; tries += 1) {
    const pair = ssh2.utils.generateKeyPairSync("ed25519", { ...(comment ? { comment } : {}) });
    if (readable(pair.private) && readable(pair.public)) return pair;
  }
  throw new Error("No Ed25519 key pair that can be read back was generated.");
}
