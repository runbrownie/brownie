import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import ssh2 from "ssh2";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { fetchHostKey, formatHostKey, SshConnection } from "./ssh.ts";

/**
 * SshConnection against the stand-in remote (runners plan, Stack 2): a Sysbox container running sshd and its own
 * dockerd, user `ubuntu`, never a real host. Gated: `BROWNIE_SSH_TESTS=1`, with `BROWNIE_SSH_HOST` and
 * `BROWNIE_SSH_PORT` (its sshd) and `BROWNIE_SSH_CONTAINER` (its name: the test authorizes its key with `docker exec`,
 * and takes it out again at the end). The hijacked exec runs in a container of `BROWNIE_SSH_TEST_IMAGE` (default
 * `public.ecr.aws/docker/library/busybox:latest`), which must already be on the stand-in's Docker: nothing is pulled.
 */
const enabled = process.env.BROWNIE_SSH_TESTS === "1";
const host = process.env.BROWNIE_SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.BROWNIE_SSH_PORT ?? 22);
const container = process.env.BROWNIE_SSH_CONTAINER ?? "";
const image = process.env.BROWNIE_SSH_TEST_IMAGE ?? "public.ecr.aws/docker/library/busybox:latest";
const AUTHORIZED_KEYS = "/home/ubuntu/.ssh/authorized_keys";

describe.skipIf(!enabled)("SshConnection on the stand-in", () => {
  const marker = `brownie-ssh-int-${randomUUID()}`;
  // A key made for this run only, never written to disk; its public half is authorized under a unique comment.
  const key = ssh2.utils.generateKeyPairSync("ed25519", { comment: marker });
  let conn: SshConnection;
  const made: string[] = [];

  beforeAll(async () => {
    if (!container) throw new Error("BROWNIE_SSH_CONTAINER names the stand-in's container.");
    execFileSync("docker", ["exec", "-i", container, "sh", "-c", `cat >> ${AUTHORIZED_KEYS}`], {
      input: `${key.public}\n`,
    });
    const offered = await fetchHostKey({ name: "int-box", host, port, timeoutMs: 15_000 });
    conn = new SshConnection({
      runner: { id: randomUUID(), name: "stand-in", host, port, user: "ubuntu" },
      privateKey: () => key.private,
      hostKey: formatHostKey(offered),
    });
    expect(await conn.connect()).toEqual({ state: "ready" });
  });

  afterAll(async () => {
    const docker = conn?.docker();
    for (const id of made) await docker?.remove(id, { force: true }).catch(() => {});
    await conn?.close();
    if (container)
      execFileSync("docker", [
        "exec",
        container,
        "sh",
        "-c",
        `t=$(mktemp) && { grep -v -F "$1" ${AUTHORIZED_KEYS} || true; } > "$t" && cat "$t" > ${AUTHORIZED_KEYS}; rm -f "$t"`,
        "sh",
        marker,
      ]);
  });

  test("the fingerprint is the one ssh-keygen prints on the host, for the type it offered", async () => {
    const offered = await fetchHostKey({ name: "int-box", host, port, timeoutMs: 15_000 });
    const file = `/etc/ssh/ssh_host_${offered.type === "ssh-ed25519" ? "ed25519" : offered.type.startsWith("ecdsa") ? "ecdsa" : "rsa"}_key.pub`;
    const printed = execFileSync("docker", ["exec", container, "ssh-keygen", "-lf", file], {
      encoding: "utf8",
    });
    expect(printed.split(" ")[1]).toBe(offered.sha256);
  });

  test("the machine is Linux, and readFile reads its files", async () => {
    expect(await conn.run(["uname", "-s"])).toEqual({ code: 0, stdout: "Linux\n", stderr: "" });
    expect((await conn.readFile("/etc/os-release")).length).toBeGreaterThan(0);
    await expect(conn.readFile("/no/such/file")).rejects.toThrow();
  });

  test("docker lists containers through the streamlocal agent, and a hijacked exec carries stdin and stdout", async () => {
    const docker = conn.docker();
    if (!docker) throw new Error("no Docker over the connection");
    if (!(await docker.imageId(image)))
      throw new Error(`${image} isn't on the stand-in's Docker (nothing is pulled).`);
    const label = `io.brownie.ssh-int=${marker}`;
    const id = await docker.create({
      name: `ssh-int-${marker.slice(-8)}`,
      Image: image,
      Cmd: ["sleep", "300"],
      Labels: { "io.brownie.ssh-int": marker },
    });
    made.push(id);
    await docker.start(id);

    expect((await docker.listByLabel(label)).map((c) => [c.id, c.running])).toEqual([[id, true]]);
    expect(
      await docker.execRun(id, { cmd: ["cat"], user: "root", stdin: "through the tunnel" }),
    ).toEqual({
      code: 0,
      stdout: "through the tunnel",
    });

    const exec = await docker.execStream(id, { cmd: ["cat"], user: "root", workdir: "/", env: [] });
    const echoed = new Promise<string>((r) =>
      exec.stdout.once("data", (d: Buffer) => r(d.toString())),
    );
    exec.stdin.write("line\n");
    expect(await echoed).toBe("line\n");
    exec.closeStdin();
    expect(await exec.exit).toBe(0);
  });

  test("a spawned process runs in its own session from its pid file, and terminate ends it", async () => {
    const proc = conn.spawn(
      [
        "/bin/sh",
        "-c",
        'echo "$$ $(cat "$1")"; echo "$X"; exec cat',
        "sh",
        "/home/ubuntu/.brownie/run/int-1.pid",
      ],
      { env: { PATH: "/usr/bin:/bin", X: "it's $x" }, cwd: "/home/ubuntu", ref: "int-1" },
    );
    const out = proc.stdout[Symbol.asyncIterator]();
    const [shellPid, filePid] = String((await out.next()).value).split(" ");
    expect(shellPid).toBe(filePid);
    expect((await out.next()).value).toBe("it's $x");
    await proc.write("echoed");
    expect((await out.next()).value).toBe("echoed");
    expect(await proc.terminate()).toBe(true);
    expect((await proc.exit).code).not.toBe(0);
    expect((await conn.run(["test", "-e", "/home/ubuntu/.brownie/run/int-1.pid"])).code).toBe(1);
  });

  test("a spawned process gets a 0 and a quote- and backslash-heavy argument verbatim, and its env is on no command line", async () => {
    const tricky = `it's "q" \\ \\\\n \`id\` $HOME ; '\\'' end`;
    const secret = `int-secret-${randomUUID()}`;
    const proc = conn.spawn(
      ["/bin/sh", "-c", 'printf "%s\\n" "$1" "$2" "$X"; exec cat', "sh", "0", tricky],
      { env: { PATH: "/usr/bin:/bin", X: secret }, cwd: "/home/ubuntu", ref: "int-2" },
    );
    const out = proc.stdout[Symbol.asyncIterator]();
    expect([(await out.next()).value, (await out.next()).value, (await out.next()).value]).toEqual([
      "0",
      tricky,
      secret,
    ]);
    // While it runs, no process on the host shows the env value, and the env file is gone.
    const ps = execFileSync("docker", ["exec", container, "ps", "-eo", "args"], {
      encoding: "utf8",
    });
    expect(ps).not.toContain(secret);
    expect((await conn.run(["test", "-e", "/home/ubuntu/.brownie/run/int-2.env"])).code).toBe(1);
    proc.endInput();
    expect((await proc.exit).code).toBe(0);
  });

  test("a run past its timeout ends with timedOut, and its process is killed", async () => {
    const marker = `int-sleep-${randomUUID().slice(0, 8)}`;
    expect(
      await conn.run(["/bin/sh", "-c", "sleep 30; true", marker], { timeoutMs: 500 }),
    ).toMatchObject({ code: null, timedOut: true });
    await expect
      .poll(async () => (await conn.run(["pgrep", "-f", marker])).code, { timeout: 5_000 })
      .toBe(1);
  });
});
