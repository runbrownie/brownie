import { randomBytes, X509Certificate } from "node:crypto";
import { ROOT_EXEC_ENV } from "../runners/isolation/docker/container-spec.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import { withTimeout } from "../with-timeout.ts";

/**
 * The browser container's secrets folder: a tmpfs (runners spec §11), so the forwarder token, the proxy config and the
 * TLS key are never on a disk of the runner or the server, and are gone when the container stops.
 */
export const BROWSER_SECRETS_DIR = "/run/browser";

/**
 * Fills the secrets folder after the container's start, as the browser's own user, from the exec's stdin: the first
 * line is the token, the rest proxy.conf (empty: no proxy). The forwarder's key and certificate are made here, in the
 * container, at each start, so the private key never leaves it; the certificate (public) is printed for the server to
 * pin. The token is moved in last: `launch.sh` waits for it, so it finds every other file in place. Nothing secret is
 * on the command line or in the env, and every program is named by its absolute path.
 */
export const PROVISION_SCRIPT = [
  "set -eu",
  "umask 077",
  `cd ${BROWSER_SECRETS_DIR}`,
  "/usr/bin/openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj /CN=brownie-browser -addext subjectAltName=DNS:brownie-browser -keyout key.pem -out cert.pem 2>/dev/null",
  "IFS= read -r t",
  "printf '%s' \"$t\" > token.tmp",
  "unset t",
  "/bin/cat > proxy.conf.tmp",
  "if [ -s proxy.conf.tmp ]; then /bin/mv proxy.conf.tmp proxy.conf; else /bin/rm -f proxy.conf.tmp; fi",
  "/bin/mv token.tmp token",
  "/bin/cat cert.pem",
].join("\n");
export const PROVISION_CMD = ["/bin/sh", "-c", PROVISION_SCRIPT];

/** A running browser's token and certificate, read back after a server restart: the token's line, then the PEM. */
export const READ_BACK_SCRIPT = `/bin/cat ${BROWSER_SECRETS_DIR}/token && printf '\\n' && /bin/cat ${BROWSER_SECRETS_DIR}/cert.pem`;
export const READ_BACK_CMD = ["/bin/sh", "-c", READ_BACK_SCRIPT];

const EXEC_BOUND_MS = 15_000;

/** A new forwarder token for each start: 32 random bytes, base64url. Never log it. */
export const newForwarderToken = (): string => randomBytes(32).toString("base64url");

/** What the server pins: the SHA-256 fingerprint of the forwarder's certificate, as `getPeerCertificate()` gives it. */
export type ForwarderPin = { fingerprint256: string };

/** The one certificate in `pem`'s pin; throws unless `pem` is exactly one certificate. */
export function pinOf(pem: string): ForwarderPin {
  const text = pem.trim();
  const begins = text.match(/-----BEGIN CERTIFICATE-----/g)?.length ?? 0;
  if (begins !== 1 || !text.startsWith("-----BEGIN CERTIFICATE-----"))
    throw new Error("The browser's forwarder gave no certificate.");
  return { fingerprint256: new X509Certificate(text).fingerprint256 };
}

/**
 * Writes a started browser's token and proxy config into its tmpfs through an exec with stdin (runners spec §11), and
 * returns the pin of the certificate the forwarder will serve. `user` is the container's own `uid:gid`. Throws when the
 * exec fails or gives no certificate.
 */
export async function provisionForwarder(
  docker: Pick<DockerClient, "execRun">,
  containerId: string,
  i: { user: string; token: string; proxyConf?: string },
): Promise<ForwarderPin> {
  if (/[\r\n]/.test(i.token)) throw new Error("A forwarder token is one line.");
  const r = await withTimeout(
    docker.execRun(containerId, {
      cmd: PROVISION_CMD,
      user: i.user,
      env: ROOT_EXEC_ENV,
      stdin: `${i.token}\n${i.proxyConf ?? ""}`,
    }),
    EXEC_BOUND_MS,
    "Writing the browser's token timed out.",
  );
  if (r.code !== 0) throw new Error("Writing the browser's token failed.");
  return pinOf(r.stdout);
}

/**
 * A running browser's token and pin, read from its tmpfs (a browser kept running across a server restart); undefined
 * when it has none (it never got them, or isn't running).
 */
export async function readForwarder(
  docker: Pick<DockerClient, "execRun">,
  containerId: string,
  user: string,
): Promise<{ token: string; pin: ForwarderPin } | undefined> {
  try {
    const r = await withTimeout(
      docker.execRun(containerId, { cmd: READ_BACK_CMD, user, env: ROOT_EXEC_ENV }),
      EXEC_BOUND_MS,
      "Reading the browser's token timed out.",
    );
    if (r.code !== 0) return undefined;
    const nl = r.stdout.indexOf("\n");
    const token = r.stdout.slice(0, nl);
    if (nl < 1 || !token) return undefined;
    return { token, pin: pinOf(r.stdout.slice(nl + 1)) };
  } catch {
    return undefined;
  }
}
