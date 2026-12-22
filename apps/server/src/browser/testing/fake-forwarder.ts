import type { FakeContainer, FakeDockerClient } from "../../runtime/docker/testing/fake-docker.ts";
import { PROVISION_CMD, READ_BACK_CMD } from "../forwarder-secrets.ts";
import type { TestCert } from "./forwarder-cert.ts";

/** One provisioning exec as the fake Docker saw it: what the browser container got, and how. */
export type Provision = {
  containerId: string;
  user: string;
  cmd: string[];
  env: string[] | undefined;
  /** The token, the stdin's first line. */
  token: string;
  /** The rest of the stdin: proxy.conf, "" with no proxy. */
  proxyConf: string;
};

const same = (a: string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Makes a fake Docker's browser containers act as the image does for their secrets (runners spec §11): the provisioning
 * exec keeps the token and proxy.conf of the container (until it is provisioned again) and prints `cert`; the read-back
 * exec prints them back. `onToken` runs at each provisioning (a test points its fake forwarder's token at it).
 */
export function fakeForwarderExec(
  docker: FakeDockerClient,
  o: { cert: TestCert; onToken?: (c: FakeContainer, token: string) => void },
) {
  const provisions: Provision[] = [];
  /** Each container's tmpfs as last provisioned, by id. */
  const secrets = new Map<string, { token: string; proxyConf: string }>();
  docker.execHook = (c, x) => {
    if (same(x.cmd, PROVISION_CMD)) {
      const stdin = x.stdin ?? "";
      const nl = stdin.indexOf("\n");
      const token = nl < 0 ? stdin : stdin.slice(0, nl);
      const proxyConf = nl < 0 ? "" : stdin.slice(nl + 1);
      provisions.push({
        containerId: c.id,
        user: x.user,
        cmd: x.cmd,
        env: x.env,
        token,
        proxyConf,
      });
      secrets.set(c.id, { token, proxyConf });
      o.onToken?.(c, token);
      return { code: 0, stdout: o.cert.cert };
    }
    if (same(x.cmd, READ_BACK_CMD)) {
      const s = secrets.get(c.id);
      return s ? { code: 0, stdout: `${s.token}\n${o.cert.cert}` } : { code: 1, stdout: "" };
    }
    return undefined;
  };
  return {
    provisions,
    secrets,
    /** A container that already runs with `token` in its tmpfs (a previous run's). */
    seed: (containerId: string, token: string, proxyConf = "") =>
      void secrets.set(containerId, { token, proxyConf }),
  };
}
