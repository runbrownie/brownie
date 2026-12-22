import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type TestCert = { key: string; cert: string };

/**
 * A self-signed key and certificate made now with `openssl`, as the browser image's forwarder makes its own at each
 * start (EC P-256). Nothing is kept on disk.
 */
export function makeTestCert(): TestCert {
  const dir = mkdtempSync(path.join(os.tmpdir(), "forwarder-cert-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=brownie-browser",
        "-addext",
        "subjectAltName=DNS:brownie-browser",
        "-keyout",
        path.join(dir, "key.pem"),
        "-out",
        path.join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(path.join(dir, "key.pem"), "utf8"),
      cert: readFileSync(path.join(dir, "cert.pem"), "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let shared: TestCert | undefined;
/** One certificate for a test file's fake forwarders, made at its first use. */
export const testForwarderCert = (): TestCert => {
  shared ??= makeTestCert();
  return shared;
};
