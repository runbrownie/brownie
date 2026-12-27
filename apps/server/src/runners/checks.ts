import { HARNESSES, type HarnessId, harnessIdSchema } from "@brownie/shared";
import { NO_SERVER, WRONG_SERVER } from "../agents/start.ts";
import { fuseAllowOther, MINDMOUNT_VERSION } from "../drive/mount-config.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import { sysboxSupport } from "../runtime/docker/sysbox.ts";
import { withTimeout } from "../with-timeout.ts";
import type { LanProbe } from "./isolation/docker/server-probe.ts";
import type { Runner, RunnerCheck, RunnerConnection } from "./types.ts";

// The rows' copy is docs/designs/runners.md C4 (with the CPO's FUSE fix) and runners spec §9.4; the ids are the plan's.

/** The check row's fix, from the runner page's copy (docs/designs/runners.md C4). */
const SERVER_ADDRESS_FIX = "Check the server address below.";
/** Where the firewall rules are (Self-hosting → Hardening) and how to install Sysbox. */
export const HARDENING_DOCS_URL = "https://runbrownie.com/self-hosting/hardening/";
export const SYSBOX_DOCS_URL = "https://runbrownie.com/self-hosting/docker-inside/";
/** How to install mindmount: its section on the Host runners page of the Self-hosting docs. */
export const MINDMOUNT_DOCS_URL =
  "https://runbrownie.com/self-hosting/local-runtime/#install-mindmount";
/** What an SSH Host needs: its section on the SSH runners page of the Self-hosting docs. */
export const SSH_HOST_DOCS_URL =
  "https://runbrownie.com/self-hosting/ssh-runners/#ssh-host-requirements";
const SUPPORTED_SYSTEMS = { text: "Supported systems", url: SSH_HOST_DOCS_URL };

export const LAN_NOT_BLOCKED = "LAN not blocked";
export const LAN_FIX =
  "Agents here can reach your local network and this machine. Add the firewall rules in Self-hosting → Hardening.";
/** macOS (CPO clarification 14): the rules would have to live in Docker's VM, so the row is always this warning. */
export const LAN_FIX_MAC =
  "Agents here can reach your local network and this Mac. Docker on macOS can't block it; use a Linux machine for that.";
export const NO_SYSBOX = "No Sysbox: agents here can't use Docker inside.";
export const FUSE_FIX = "Install fuse3 and load the module:";
export const FUSE_COMMAND = "sudo apt install fuse3 && sudo modprobe fuse";
export const STORAGE_PRIVATE = "Docker storage";

/**
 * The server-address row (runners spec §9.3, run on add and on each runner check): the runner's isolation asks
 * whether this server answers where its agents reach it. A different server or no answer fails the row with the same
 * words as a failed start; a probe that couldn't run counts as no answer.
 */
export async function serverAddressCheck(
  runner: Pick<Runner, "isolation">,
  d: { serverId: string; image: string },
): Promise<RunnerCheck> {
  const id = "server_address";
  let probe: Awaited<ReturnType<Runner["isolation"]["probeServer"]>>;
  try {
    probe = await runner.isolation.probeServer(d);
  } catch {
    probe = "unreachable";
  }
  if (probe === "match")
    return { id, name: "Server address", status: "ok", title: "Server address" };
  return {
    id,
    name: "Server address",
    status: "failed",
    title: `${probe === "different" ? WRONG_SERVER : NO_SERVER}.`,
    fix: SERVER_ADDRESS_FIX,
  };
}

/**
 * The LAN row (runners spec §9.4): every one of the probe's connections (the bridge gateway, the machine's default-route
 * gateway, the metadata address) timing out means the operator's rules drop agent traffic to the host and the LAN,
 * and passes. A refused or accepted connection on any of them warns "LAN not blocked", and so does a probe that gave
 * no reading: nothing showed the rules are in. On macOS the probe isn't run.
 */
export async function lanCheck(
  probe: () => Promise<LanProbe>,
  o: { darwin: boolean },
): Promise<RunnerCheck> {
  const id = "lan";
  const warning = (fix: string, link?: RunnerCheck["link"]): RunnerCheck => ({
    id,
    name: "LAN",
    status: "warning",
    title: LAN_NOT_BLOCKED,
    fix,
    ...(link ? { link } : {}),
  });
  if (o.darwin) return warning(LAN_FIX_MAC);
  const found = await probe().catch((): LanProbe => "unknown");
  if (found === "timeout") return { id, name: "LAN", status: "ok", title: "LAN" };
  return warning(LAN_FIX, { text: "Self-hosting → Hardening", url: HARDENING_DOCS_URL });
}

/** The runner's name inside a sentence: This machine's default name reads "this machine" (CPO clarification 35). */
const inSentence = (machine: string) => (machine === "This machine" ? "this machine" : machine);

/**
 * "Docker storage" (runners spec §13.3, check 5): a storage root others can traverse warns, naming the
 * folder. A probe that couldn't run warns too, naming no folder.
 */
export async function storagePrivateCheck(
  probe: () => Promise<string[]>,
  machine: string,
): Promise<RunnerCheck> {
  const id = "storage_private";
  let open: string[];
  try {
    open = await probe();
  } catch {
    return {
      id,
      name: STORAGE_PRIVATE,
      status: "warning",
      title: `Couldn't check who can open Docker's storage on ${inSentence(machine)}.`,
    };
  }
  const [first] = open;
  if (first === undefined)
    return { id, name: STORAGE_PRIVATE, status: "ok", title: STORAGE_PRIVATE };
  return {
    id,
    name: STORAGE_PRIVATE,
    status: "warning",
    title: `Other users on ${inSentence(machine)} can open Docker's storage: ${open.join(", ")}.`,
    fix: "Remove their access:",
    command: `sudo chmod o-rwx ${open.join(" ")}`,
  };
}

/** The Sysbox row (a warning only: it affects Docker inside); Docker that can't say counts as no Sysbox. */
export async function sysboxCheck(docker: Pick<DockerClient, "info">): Promise<RunnerCheck> {
  const id = "sysbox";
  if ((await sysboxSupport({ docker }, { fresh: true })) === "present")
    return { id, name: "Sysbox", status: "ok", title: "Sysbox" };
  return {
    id,
    name: "Sysbox",
    status: "warning",
    title: NO_SYSBOX,
    link: { text: "How to install Sysbox", url: SYSBOX_DOCS_URL },
  };
}

/** The FUSE row: the machine has `/dev/fuse` (the drive's mount sidecar needs it). */
export async function fuseCheck(
  connection: Pick<RunnerConnection, "run">,
  machine: string,
): Promise<RunnerCheck> {
  const id = "fuse";
  const r = await connection
    .run(["/usr/bin/test", "-c", "/dev/fuse"], { timeoutMs: 5_000 })
    .catch(() => undefined);
  if (r?.code === 0) return { id, name: "FUSE", status: "ok", title: "FUSE" };
  return {
    id,
    name: "FUSE",
    status: "failed",
    title: `${machine} has no /dev/fuse.`,
    fix: FUSE_FIX,
    command: FUSE_COMMAND,
  };
}

/**
 * The shared-root row: the machine's `/` is a shared mount (`findmnt -no PROPAGATION /` says `shared`), so the drive's
 * mount propagates from the sidecar into the agent's container.
 */
export async function sharedRootCheck(
  connection: Pick<RunnerConnection, "run">,
  machine: string,
): Promise<RunnerCheck> {
  const id = "shared_root";
  const r = await connection
    .run(["/usr/bin/findmnt", "-no", "PROPAGATION", "/"], { timeoutMs: 5_000 })
    .catch(() => undefined);
  if (r?.code === 0 && /\bshared\b/.test(r.stdout))
    return { id, name: "Shared mounts", status: "ok", title: "Shared mounts" };
  return {
    id,
    name: "Shared mounts",
    status: "failed",
    title: `The root folder (/) on ${inSentence(machine)} isn't a shared mount, so agents can't see the drive.`,
    fix: "Make it shared:",
    command: "sudo mount --make-rshared /",
    commandNote: "(again after each reboot)",
  };
}

// The Host install rows (runners spec §13.3, design C4's Host table): This machine's and an SSH Host's, each naming
// its machine.

/** The copyable fix for a fuse.conf without `user_allow_other` (design C6). */
const FUSE_MOUNTS = "FUSE mounts";
export const FUSE_CONF_COMMAND = "echo user_allow_other | sudo tee -a /etc/fuse.conf";

/**
 * "FUSE mounts": `fusermount3` is there and /etc/fuse.conf allows `user_allow_other` (mindmount rc.1 always mounts
 * with `allow_other`), or the drive can't be mounted. The fuse.conf line names the machine (design C6).
 */
export async function fuseMountsCheck(
  connection: Pick<RunnerConnection, "run" | "readFile">,
  fusermount: string,
  machine = "This machine",
): Promise<RunnerCheck> {
  const id = "fusermount";
  const present = await connection
    .run(["/usr/bin/test", "-x", fusermount], { timeoutMs: 5_000 })
    .then((r) => r.code === 0)
    .catch(() => false);
  if (!present)
    return {
      id,
      name: FUSE_MOUNTS,
      status: "failed",
      title: `${machine} has no fusermount3.`,
      fix: "Install fuse3:",
      command: "sudo apt install fuse3",
    };
  const conf = await connection.readFile("/etc/fuse.conf").catch(() => "");
  if (/^\s*user_allow_other\s*$/m.test(conf))
    return { id, name: FUSE_MOUNTS, status: "ok", title: FUSE_MOUNTS };
  return {
    id,
    name: FUSE_MOUNTS,
    status: "failed",
    title: fuseAllowOther(inSentence(machine)),
    command: FUSE_CONF_COMMAND,
  };
}

/**
 * "mindmount": the binary the drive mount starts answers `--version` with the pinned release. It prints
 * `mindmount <version> (commit <sha>)`: the second word is the version.
 */
export async function mindmountCheck(
  connection: Pick<RunnerConnection, "run">,
  bin: string,
): Promise<RunnerCheck> {
  const id = "mindmount";
  const r = await connection.run([bin, "--version"], { timeoutMs: 5_000 }).catch(() => undefined);
  if (r?.code === 0 && r.stdout.trim().split(/\s+/)[1] === MINDMOUNT_VERSION)
    return { id, name: "mindmount", status: "ok", title: "mindmount" };
  return {
    id,
    name: "mindmount",
    status: "failed",
    title: `mindmount ${MINDMOUNT_VERSION} isn't installed.`,
    link: { text: "How to install mindmount", url: MINDMOUNT_DOCS_URL },
  };
}

/**
 * The harnesses an SSH Host's install rows probe, each by its adapter's executable name (`agy` for Antigravity, not
 * its id) as found on the SSH user's PATH.
 */
export function harnessInstalls(harnesses: {
  get(id: HarnessId): { binary: { name: string } };
}): { id: HarnessId; bin: string }[] {
  return harnessIdSchema.options.map((id) => ({ id, bin: harnesses.get(id).binary.name }));
}

/**
 * One row per harness: its binary answers `--version` as the user agents run as. A missing one warns while another
 * harness is there, and fails when none is (no agent could start here).
 */
export async function harnessChecks(
  connection: Pick<RunnerConnection, "run">,
  harnesses: readonly { id: HarnessId; bin: string }[],
  user: string,
): Promise<RunnerCheck[]> {
  const found = await Promise.all(
    harnesses.map(async (h) => {
      const r = await connection
        .run([h.bin, "--version"], { timeoutMs: 5_000 })
        .catch(() => undefined);
      return r?.code === 0 && !r.timedOut;
    }),
  );
  const any = found.some(Boolean);
  return harnesses.map((h, i): RunnerCheck => {
    const id = `harness_${h.id}`;
    const name = HARNESSES[h.id].label;
    if (found[i]) return { id, name, status: "ok", title: name };
    return {
      id,
      name,
      status: any ? "warning" : "failed",
      title: `${name} isn't installed for ${user}.`,
      fix: `Agents here can't use ${name}.`,
    };
  });
}

const NODE = "Node.js";
/** The oldest Node.js the CLI bundle runs on (it targets node24). */
const NODE_MIN = 24;

/**
 * "Node.js" (an SSH Host's, D88): the server writes its own `bwn` to the host before each start, and that bundle runs on
 * the `node` on the SSH user's PATH, 24 or later. An older one fails naming the version found; none fails too.
 */
export async function nodeCheck(
  connection: Pick<RunnerConnection, "run">,
  machine: string,
): Promise<RunnerCheck> {
  const id = "node";
  const r = await connection
    .run(["node", "--version"], { timeoutMs: 5_000 })
    .catch(() => undefined);
  const m = r?.code === 0 && !r.timedOut ? /^v?(\d+)\.(\d+)\.(\d+)/.exec(r.stdout.trim()) : null;
  if (m && Number(m[1]) >= NODE_MIN) return { id, name: NODE, status: "ok", title: NODE };
  return {
    id,
    name: NODE,
    status: "failed",
    title: m
      ? `${inSentence(machine)} has Node.js ${m.slice(1, 4).join(".")}; Brownie needs ${NODE_MIN} or later.`
      : `${inSentence(machine)} has no Node.js; Brownie needs Node.js ${NODE_MIN} or later.`,
    link: SUPPORTED_SYSTEMS,
  };
}

const GLIBC = "glibc";
/** The oldest glibc an SSH Host's harness binaries run on. */
const GLIBC_MIN: readonly [number, number] = [2, 35];

/**
 * "glibc" (an SSH Host's): `ldd --version`'s first line ends with the C library's version, 2.35 or later. An older one
 * fails naming the version found; no version (no glibc, or no `ldd`) fails too.
 */
export async function glibcCheck(
  connection: Pick<RunnerConnection, "run">,
  machine: string,
): Promise<RunnerCheck> {
  const id = "glibc";
  const r = await connection
    .run(["/usr/bin/ldd", "--version"], { timeoutMs: 5_000 })
    .catch(() => undefined);
  const m = r?.code === 0 ? /(\d+)\.(\d+)\s*$/.exec(r.stdout.split("\n")[0] ?? "") : null;
  const [min, minor] = GLIBC_MIN;
  if (m) {
    const found: [number, number] = [Number(m[1]), Number(m[2])];
    if (found[0] > min || (found[0] === min && found[1] >= minor))
      return { id, name: GLIBC, status: "ok", title: GLIBC };
    return {
      id,
      name: GLIBC,
      status: "failed",
      title: `${inSentence(machine)} has glibc ${found.join(".")}; it needs ${min}.${minor} or later.`,
      link: SUPPORTED_SYSTEMS,
    };
  }
  return {
    id,
    name: GLIBC,
    status: "failed",
    title: `${inSentence(machine)} has no glibc; it needs ${min}.${minor} or later.`,
    link: SUPPORTED_SYSTEMS,
  };
}

// The SSH rows both SSH isolations share (runners spec §13.3): the connection, then the Linux machine. Row names are
// CPO clarification 52; a failed connection row's title is the connection's own reason.

/** CPO clarification 18: SSH runners are Linux only, in both isolations. */
export const SSH_NEEDS_LINUX = "SSH runners need a Linux machine.";
const CONNECTION = "Connection";
const LINUX = "Linux";

/**
 * The connection row (design C4): ok while the Connection is ready; else failed, titled with the reason it isn't (the
 * connect failure's copy, CPO clarification 49).
 */
export function connectionCheck(connection: Pick<RunnerConnection, "state">): RunnerCheck {
  const s = connection.state;
  if (s.state === "ready")
    return { id: "connection", name: CONNECTION, status: "ok", title: CONNECTION };
  return { id: "connection", name: CONNECTION, status: "failed", title: s.reason };
}

/** The linux row, right after the connection: `uname -s` says `Linux`, or the runner can't be used. */
export async function linuxCheck(connection: Pick<RunnerConnection, "run">): Promise<RunnerCheck> {
  const id = "linux";
  const r = await connection.run(["uname", "-s"], { timeoutMs: 5_000 }).catch(() => undefined);
  if (r?.code === 0 && r.stdout.trim() === "Linux")
    return { id, name: LINUX, status: "ok", title: LINUX };
  return { id, name: LINUX, status: "failed", title: SSH_NEEDS_LINUX };
}

/** An SSH runner's shared rows: the connection, and the Linux machine once it's connected. */
export async function sshChecks(
  connection: Pick<RunnerConnection, "state" | "run">,
): Promise<RunnerCheck[]> {
  const conn = connectionCheck(connection);
  return conn.status === "ok" ? [conn, await linuxCheck(connection)] : [conn];
}

// The SSH Docker rows between Linux and FUSE, and its last row (runners spec §13.3; design C4 as ruled, CPO
// clarifications 10 and 54).

const DOCKER = "Docker";
const SSH_FORWARDING = "SSH forwarding";
const PLAIN_HTTP = "Plain http";
/** The SSH forwarding row's fix (CPO clarification 54). */
export const SSH_FORWARDING_FIX =
  "Set `AllowStreamLocalForwarding yes` in /etc/ssh/sshd_config and reload sshd. " +
  "Brownie needs it for the drive, even with a typed server address.";
/** How long the Docker row waits for the daemon to answer. */
const DOCKER_CHECK_MS = 10_000;

/**
 * The Docker row: the runner's Docker Engine answers as the connection's user (its `docker.sock` access). A daemon that
 * refuses the user, or a socket that can't be reached, fails it with the docker group's fix.
 */
export async function dockerCheck(
  connection: Pick<RunnerConnection, "docker">,
  user: string,
): Promise<RunnerCheck> {
  const id = "docker";
  const docker = connection.docker();
  const answered =
    docker !== undefined &&
    (await withTimeout(docker.info(), DOCKER_CHECK_MS, "Docker didn't answer").then(
      () => true,
      () => false,
    ));
  if (answered) return { id, name: DOCKER, status: "ok", title: DOCKER };
  return {
    id,
    name: DOCKER,
    status: "failed",
    title: `${user} can't use Docker.`,
    fix: `Add ${user} to the docker group:`,
    command: `sudo usermod -aG docker ${user}`,
    commandNote: ", then reconnect.",
  };
}

/**
 * The SSH forwarding row: the reverse tunnel was made at this connect. The drive always goes through it, so a runner
 * whose sshd refuses streamlocal forwarding fails it whatever its server address (CPO clarification 54).
 */
export function sshForwardingCheck(
  connection: { tunnelState(): { ok: boolean } },
  name: string,
): RunnerCheck {
  const id = "ssh_forwarding";
  if (connection.tunnelState().ok)
    return { id, name: SSH_FORWARDING, status: "ok", title: SSH_FORWARDING };
  return {
    id,
    name: SSH_FORWARDING,
    status: "failed",
    title: `${name} doesn't allow socket forwarding.`,
    fix: SSH_FORWARDING_FIX,
  };
}

/** The plain-http row: a typed server address with `http` warns (runners spec §9.3); the tunnel and https pass. */
export function plainHttpCheck(
  address: { mode: "tunnel" } | { mode: "typed"; url: string },
): RunnerCheck {
  const id = "plain_http";
  if (address.mode === "tunnel" || !address.url.startsWith("http:"))
    return { id, name: PLAIN_HTTP, status: "ok", title: PLAIN_HTTP };
  return {
    id,
    name: PLAIN_HTTP,
    status: "warning",
    title: "The server address uses http.",
    fix: "Traffic between agents and Brownie isn't encrypted on the network. Use https, or the tunnel.",
  };
}

/**
 * An SSH Docker runner's rows around the Docker rows (spec §13.3): the connection and Linux, then Docker and SSH
 * forwarding, before them; plain http after. Not connected or not Linux, nothing else runs; with the Docker row failed,
 * only the rows that need no Docker Engine do.
 */
export function sshDockerChecks(
  connection: Pick<RunnerConnection, "state" | "run" | "docker"> & {
    tunnelState(): { ok: boolean };
  },
  runner: {
    name: string;
    user: string;
    serverAddress: { mode: "tunnel" } | { mode: "typed"; url: string };
  },
): {
  before(): Promise<{ rows: RunnerCheck[]; rest: "all" | "no_docker" | "none" }>;
  after(): RunnerCheck[];
} {
  return {
    async before() {
      const shared = await sshChecks(connection);
      if (shared.some((r) => r.status === "failed")) return { rows: shared, rest: "none" };
      const docker = await dockerCheck(connection, runner.user);
      return {
        rows: [...shared, docker, sshForwardingCheck(connection, runner.name)],
        rest: docker.status === "ok" ? "all" : "no_docker",
      };
    },
    after: () => [plainHttpCheck(runner.serverAddress)],
  };
}
