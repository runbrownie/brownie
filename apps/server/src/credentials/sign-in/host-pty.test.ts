import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createFakeClaude } from "@brownie/harness/testing";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  bridgeEnv,
  bridgeSpawnArgs,
  PtyUnavailable,
  probePython,
  startDockerPty,
  startHostPty,
  startSetupTokenPty,
  sweepStaleDirs,
} from "./host-pty.ts";
import { PTY_BRIDGE } from "./pty-bridge.ts";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const parent = mkdtempSync(path.join(tmpdir(), "bwn-sign-in-parent-"));
afterAll(() => rm(parent, { recursive: true, force: true }));

/** A stand-in for the bridge process. It never reports a CLI pid, so the transport's group kill
 *  can never reach a real process from these tests. Closing stdin or kill() ends it. */
function fakeChild(
  o: { error?: NodeJS.ErrnoException; stderr?: string; exitOnKill?: boolean } = {},
) {
  const c = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: PassThrough[];
    pid: number | undefined;
    kills: string[];
    kill(sig?: string): boolean;
  };
  c.stdin = new PassThrough();
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  c.stdio = [c.stdin, c.stdout, c.stderr, new PassThrough()];
  c.pid = o.error ? undefined : 999_999;
  c.kills = [];
  let closed = false;
  const close = (code: number | null, signal: string | null) => {
    if (closed) return;
    closed = true;
    for (const s of c.stdio.slice(1)) s.end();
    setImmediate(() => c.emit("close", code, signal));
  };
  c.kill = (sig = "SIGTERM") => {
    c.kills.push(sig);
    if (o.exitOnKill !== false) close(null, sig);
    return true;
  };
  c.stdin.on("finish", () => close(1, null));
  process.nextTick(() => {
    if (o.error) {
      c.emit("error", o.error);
      return;
    }
    c.emit("spawn");
    if (o.stderr) c.stderr.write(o.stderr);
  });
  return c;
}

describe("bridgeSpawnArgs and bridgeEnv", () => {
  it("env leaves out PATH and LANG when the server has none", () => {
    expect(bridgeEnv({ DATABASE_URL: "postgres://x" }, "/t/d")).toEqual({
      TERM: "xterm-256color",
      HOME: "/t/d",
      CLAUDE_CONFIG_DIR: "/t/d",
      BROWSER: "true",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });
});

describe("startHostPty with a spawn spy", () => {
  it("spawns python3 with the exact argv, env allow-list, detached and four pipes", async () => {
    const calls: unknown[][] = [];
    const spawnFn = ((...a: unknown[]) => {
      calls.push(a);
      return fakeChild();
    }) as never;
    const run = await startHostPty({
      bin: "/opt/claude",
      parent,
      serverEnv: {
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
        DATABASE_URL: "postgres://x",
        BROWNIE_SECRET_KEY: "k",
        GH_TOKEN: "g",
        CLAUDE_CODE_OAUTH_TOKEN: "t",
      },
      spawnFn,
    });
    const [cmd, args, opts] = calls[0] as [
      string,
      string[],
      { env: Record<string, string>; detached: boolean; stdio: string[] },
    ];
    expect(cmd).toBe("python3");
    expect(args).toEqual(["-I", "-S", "-c", PTY_BRIDGE, "/opt/claude", "setup-token"]);
    expect(opts.detached).toBe(true);
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe", "pipe"]);
    expect(opts.env).toEqual({
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      HOME: run.dir,
      CLAUDE_CONFIG_DIR: run.dir,
      BROWSER: "true",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
    expect(path.basename(run.dir).startsWith("bwn-sign-in-")).toBe(true);
    expect((await stat(run.dir)).mode & 0o777).toBe(0o700);
    run.kill();
    await run.exit;
    await expect(stat(run.dir)).rejects.toThrow();
  });

  it("ENOENT is PtyUnavailable", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "bwn-test-enoent-"));
    const err = Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" });
    const spawnFn = (() => fakeChild({ error: err })) as never;
    await expect(startHostPty({ bin: "/opt/claude", spawnFn, parent: tmp })).rejects.toBeInstanceOf(
      PtyUnavailable,
    );
    expect(await readdir(tmp)).toEqual([]);
    await rm(tmp, { recursive: true, force: true });
  });

  it("beforeRemove sees the temp dir on close, before it is removed; a throw still settles exit", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "bwn-hostpty-hook-"));
    onTestFinished(() => rm(tmp, { recursive: true, force: true }));
    const seen: { dir: string; present: boolean }[] = [];
    const run = await startHostPty({
      bin: "/opt/claude",
      spawnFn: (() => fakeChild()) as never,
      parent: tmp,
      beforeRemove: (dir) => {
        seen.push({ dir, present: readdirSync(tmp).includes(path.basename(dir)) });
        throw new Error("hook failed");
      },
    });
    writeFileSync(path.join(run.dir, "f"), "x");
    run.kill();
    expect(await run.exit).toEqual({ code: 1 });
    expect(seen).toEqual([{ dir: run.dir, present: true }]);
    await expect(stat(run.dir)).rejects.toThrow();
  });

  it("a synchronous spawn throw removes the temp dir and rethrows", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "bwn-test-throw-"));
    onTestFinished(() => rm(tmp, { recursive: true, force: true }));
    const boom = new TypeError("bad argument");
    const spawnFn = (() => {
      throw boom;
    }) as never;
    await expect(startHostPty({ bin: "/opt/claude", spawnFn, parent: tmp })).rejects.toBe(boom);
    expect(await readdir(tmp)).toEqual([]);
  });

  it("streams UTF-8 split across chunks, buffers until onData, and passes writes to stdin", async () => {
    let child!: ReturnType<typeof fakeChild>;
    const run = await startHostPty({
      bin: "/opt/claude",
      parent,
      spawnFn: (() => (child = fakeChild())) as never,
    });
    const check = Buffer.from("✓ ok");
    child.stdout.write(check.subarray(0, 2));
    await new Promise((r) => setImmediate(r));
    const got: string[] = [];
    run.onData((s) => got.push(s));
    child.stdout.write(check.subarray(2));
    const written: string[] = [];
    child.stdin.on("data", (d: Buffer) => written.push(d.toString()));
    run.write("abc\r");
    await new Promise((r) => setImmediate(r));
    expect(got.join("")).toBe("✓ ok");
    expect(written.join("")).toBe("abc\r");
    run.kill();
    expect(await run.exit).toEqual({ code: 1 });
  });

  it("kill escalates: stdin closed, SIGTERM after 1 s, SIGKILL after 2 more; idempotent", async () => {
    let child!: ReturnType<typeof fakeChild>;
    const run = await startHostPty({
      bin: "/opt/claude",
      parent,
      spawnFn: (() => {
        child = fakeChild({ exitOnKill: false });
        child.stdin.removeAllListeners("finish"); // a bridge that ignores stdin EOF
        return child;
      }) as never,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    run.kill();
    run.kill();
    expect(child.stdin.writableEnded).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(child.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(child.kills).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
    child.stdout.end();
    child.stderr.end();
    child.stdio[3]?.end();
    child.emit("close", null, "SIGKILL");
    expect(await run.exit).toEqual({ code: null });
    run.kill();
    expect(child.kills).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("drains the bridge's stderr and never forwards it", async () => {
    const MARK = "BRIDGE-STDERR-MARKER";
    let child!: ReturnType<typeof fakeChild>;
    const got: string[] = [];
    const run = await startHostPty({
      bin: "/opt/claude",
      parent,
      spawnFn: (() => (child = fakeChild({ stderr: MARK }))) as never,
    });
    run.onData((s) => got.push(s));
    await new Promise((r) => setImmediate(r));
    expect(child.stderr.readableFlowing).toBe(true);
    child.stderr.write(`${MARK}\n`);
    child.stdout.write("screen");
    await new Promise((r) => setImmediate(r));
    run.kill();
    const exit = await run.exit;
    expect(got.join("")).toBe("screen");
    expect(JSON.stringify(exit)).not.toContain(MARK);
  });
});

describe("startDockerPty", () => {
  it("runs setup-token by docker run -it of the base image, hardened, with no drive, and removes it after", async () => {
    const calls: unknown[][] = [];
    const removed: string[] = [];
    const spawnFn = ((...a: unknown[]) => {
      calls.push(a);
      return fakeChild();
    }) as never;
    const run = await startDockerPty({
      dockerBin: "/usr/bin/docker",
      image: "brownie-base:test",
      bin: "/usr/local/bin/claude",
      serverId: "abc12300-0000-4000-8000-000000000001",
      docker: {
        remove: async (name) => {
          removed.push(name);
        },
      },
      parent,
      serverEnv: {
        PATH: "/usr/bin",
        DOCKER_HOST: "tcp://docker.test:2376",
        DOCKER_CERT_PATH: "/etc/docker-certs",
        DOCKER_TLS_VERIFY: "1",
        DOCKER_CONTEXT: "other",
        GH_TOKEN: "g",
      },
      spawnFn,
    });
    const [cmd, args, opts] = calls[0] as [string, string[], { env: Record<string, string> }];
    expect(cmd).toBe("python3");
    expect(args.slice(0, 4)).toEqual(["-I", "-S", "-c", PTY_BRIDGE]);
    const argv = args.slice(4);
    expect(argv.slice(0, 4)).toEqual(["/usr/bin/docker", "run", "-it", "--rm"]);
    expect(argv.slice(-3)).toEqual(["brownie-base:test", "/usr/local/bin/claude", "setup-token"]);
    const name = argv[argv.indexOf("--name") + 1] ?? "";
    expect(name).toMatch(/^brownie-abc123-throwaway-[0-9a-f]{8}$/);
    // The §8.2 hardening, a tmpfs HOME, the throwaway labels, and no drive: no volume, no bind.
    for (const flag of [
      "--user=1000:1000",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--read-only",
      "--network=bridge",
      "--log-driver=none",
      "--label=io.brownie.throwaway=1",
      "--label=io.brownie.server=abc12300-0000-4000-8000-000000000001",
      "--env=HOME=/run/throwaway",
    ])
      expect(argv).toContain(flag);
    expect(argv.some((a) => a.startsWith("--tmpfs=/run/throwaway:"))).toBe(true);
    expect(argv.some((a) => /^(-v|--volume|--mount)/.test(a))).toBe(false);
    // The Docker CLI gets where Docker is, and nothing else of the server's env.
    expect(opts.env.DOCKER_HOST).toBe("tcp://docker.test:2376");
    expect(opts.env.DOCKER_CERT_PATH).toBe("/etc/docker-certs");
    expect(opts.env.DOCKER_TLS_VERIFY).toBe("1");
    expect(opts.env.DOCKER_CONTEXT).toBeUndefined();
    expect(opts.env.GH_TOKEN).toBeUndefined();
    run.kill();
    await run.exit;
    expect(removed).toEqual([name]);
  });
});

describe("startSetupTokenPty", () => {
  const choose = async (o: { ready: boolean; cli: string | undefined }) => {
    const calls: unknown[][] = [];
    const spawnFn = ((...a: unknown[]) => {
      calls.push(a);
      return fakeChild();
    }) as never;
    const run = await startSetupTokenPty({
      dockerReady: () => o.ready,
      findDockerCli: async () => o.cli,
      docker: async () => ({
        image: "brownie-base:test",
        bin: "/usr/local/bin/claude",
        serverId: "abc12300-0000-4000-8000-000000000001",
        docker: { remove: async () => {} },
        parent,
        serverEnv: { PATH: "/usr/bin" },
        spawnFn,
      }),
      host: () => ({ bin: "/opt/claude", parent, serverEnv: { PATH: "/usr/bin" }, spawnFn }),
    });
    run.kill();
    await run.exit;
    const [, args] = calls[0] as [string, string[]];
    return args.slice(4);
  };

  it("runs the Docker CLI by its absolute path when Docker is ready and the CLI is found", async () => {
    expect((await choose({ ready: true, cli: "/usr/local/bin/docker" })).slice(0, 2)).toEqual([
      "/usr/local/bin/docker",
      "run",
    ]);
  });

  it("falls back to the host PTY when this machine has no Docker CLI", async () => {
    expect(await choose({ ready: true, cli: undefined })).toEqual(["/opt/claude", "setup-token"]);
  });

  it("uses the host PTY when Docker isn't ready", async () => {
    expect(await choose({ ready: false, cli: "/usr/bin/docker" })).toEqual([
      "/opt/claude",
      "setup-token",
    ]);
  });
});

describe("probePython", () => {
  const probeChild = (code: number | null, never = false) => {
    const c = new EventEmitter() as EventEmitter & {
      kill(sig?: string): boolean;
      killed: string[];
    };
    c.killed = [];
    c.kill = (sig = "SIGTERM") => {
      c.killed.push(sig);
      setImmediate(() => c.emit("close", null, sig));
      return true;
    };
    if (!never) setImmediate(() => c.emit("close", code, null));
    return c;
  };

  it("runs python3 -I -S -c 'import pty' and a zero exit is available", async () => {
    const calls: unknown[][] = [];
    const ok = await probePython(((...a: unknown[]) => {
      calls.push(a);
      return probeChild(0);
    }) as never);
    expect(ok).toBe(true);
    expect(calls[0]?.[0]).toBe("python3");
    expect(calls[0]?.[1]).toEqual(["-I", "-S", "-c", "import pty"]);
  });

  it("non-zero exit and a 5 s timeout are unavailable", async () => {
    expect(await probePython((() => probeChild(1)) as never)).toBe(false);
    const errChild = new EventEmitter();
    setImmediate(() => errChild.emit("error", Object.assign(new Error("x"), { code: "ENOENT" })));
    expect(await probePython((() => errChild) as never)).toBe(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const slow = probeChild(null, true);
    const result = probePython((() => slow) as never);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(slow.killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(false);
    expect(slow.killed).toEqual(["SIGKILL"]);
  });
});

describe("sweepStaleDirs", () => {
  it("removes only real dirs older than 15 min, never following a symlink", async () => {
    const dirs = await mkdtemp(path.join(tmpdir(), "bwn-sweep-test-"));
    const elsewhere = await mkdtemp(path.join(tmpdir(), "bwn-sweep-target-"));
    onTestFinished(async () => {
      await rm(dirs, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    });
    const now = Date.now();
    const old = new Date(now - 16 * 60_000);
    const mk = async (p: string, t: Date) => {
      await mkdir(p, { recursive: true });
      await utimes(p, t, t);
    };
    const stale = path.join(dirs, "bwn-sign-in-old");
    await mk(path.join(stale, "inner"), old);
    await utimes(stale, old, old);
    const target = path.join(elsewhere, "bwn-sign-in-target");
    await mk(target, old);
    const link = path.join(dirs, "bwn-sign-in-link");
    await symlink(target, link);
    const fresh = path.join(dirs, "bwn-sign-in-fresh");
    await mk(fresh, new Date(now - 5 * 60_000));

    await sweepStaleDirs(dirs, now);
    await expect(lstat(stale)).rejects.toThrow();
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(lstat(target)).resolves.toBeTruthy();
    await expect(lstat(fresh)).resolves.toBeTruthy();
  });

  it("a missing folder is nothing to sweep", async () => {
    await expect(
      sweepStaleDirs(path.join(parent, "never-made"), Date.now()),
    ).resolves.toBeUndefined();
  });
});

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
};
const waitGone = async (pid: number) => {
  for (let i = 0; i < 60 && !gone(pid); i++) await new Promise((r) => setTimeout(r, 50));
  return gone(pid);
};

describe.skipIf(!hasPython && !process.env.CI)("real bridge with the fake CLI", () => {
  const fake = createFakeClaude({ scenario: "reply" });
  // Survives the terminal hanging up, so only a deliberate group kill stops it.
  const stubborn = createFakeClaude({ scenario: "reply", env: { FAKE_CLAUDE_STUBBORN: "1" } });
  const started: number[] = [];

  afterAll(async () => {
    for (const pid of started) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await rm(fake.dir, { recursive: true, force: true });
    await rm(stubborn.dir, { recursive: true, force: true });
  });

  const waitPrompt = (onData: (cb: (s: string) => void) => void) => {
    let screen = "";
    return new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no prompt")), 10_000);
      onData((s) => {
        screen += s;
        if (screen.includes("Paste code here")) {
          clearTimeout(t);
          resolve(screen);
        }
      });
    });
  };
  const cliPidOf = async (f: typeof fake) => {
    const cliPid = Number(await readFile(path.join(f.dir, "setup-token.pid"), "utf8"));
    started.push(cliPid);
    expect(gone(cliPid)).toBe(false);
    return cliPid;
  };

  /** Starts the real bridge on a fake, waits for the prompt, returns the run, bridge and CLI pid. */
  const begin = async (f = fake) => {
    await rm(path.join(f.dir, "setup-token.pid"), { force: true });
    let bridge: ChildProcess | undefined;
    const spawnFn = ((...a: Parameters<typeof spawn>) => {
      bridge = spawn(...a);
      return bridge;
    }) as typeof spawn;
    const run = await startHostPty({
      bin: f.bin,
      parent,
      serverEnv: { PATH: process.env.PATH },
      spawnFn,
    });
    onTestFinished(() => rm(run.dir, { recursive: true, force: true })); // only if a test failed
    const screen = await waitPrompt((cb) => run.onData(cb));
    return { run, bridgePid: bridge?.pid as number, cliPid: await cliPidOf(f), screen };
  };

  it("fails in CI without python3", () => {
    if (process.env.CI) expect(hasPython).toBe(true);
  });

  it("the CLI sees a 200-column window, and a code gets the token through", async () => {
    const { run, screen, cliPid } = await begin();
    // the fake pads the visible link to columns - 1, so a 199-character text proves the window
    // OSC 8 link: ESC ]8;; <url> ESC \ <visible text> ESC ]8;; ESC \
    const shown = screen.split("\x1b]8;;")[1]?.split("\x1b\\")[1];
    expect(shown).toHaveLength(199);
    let out = "";
    run.onData((s) => {
      out += s;
    });
    run.write("SYNTHETIC-CODE-1234");
    await new Promise((r) => setTimeout(r, 150));
    run.write("\r");
    expect(await run.exit).toEqual({ code: 0 });
    expect(out).toContain("sk-ant-oat01-SYNTHETIC");
    expect(await waitGone(cliPid)).toBe(true);
    await expect(stat(run.dir)).rejects.toThrow();
  });

  it("the bridge alone kills the CLI's group on SIGTERM (no transport fallback involved)", async () => {
    await rm(path.join(stubborn.dir, "setup-token.pid"), { force: true });
    const dir = await mkdtemp(path.join(tmpdir(), "bwn-test-bridge-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const bridge = spawn("python3", bridgeSpawnArgs(stubborn.bin), {
      env: bridgeEnv({ PATH: process.env.PATH }, dir),
      stdio: ["pipe", "pipe", "ignore", "pipe"],
    });
    const closed = new Promise((r) => bridge.once("close", r));
    await waitPrompt((cb) => bridge.stdout?.on("data", (b: Buffer) => cb(b.toString())));
    const cliPid = await cliPidOf(stubborn);
    bridge.kill("SIGTERM");
    await closed;
    expect(await waitGone(cliPid)).toBe(true);
  });

  it("stdin EOF, SIGTERM and SIGINT leave no CLI", async () => {
    for (const how of ["eof", "SIGTERM", "SIGINT"] as const) {
      const { run, bridgePid, cliPid } = await begin(stubborn);
      if (how === "eof") run.kill();
      else process.kill(bridgePid, how);
      expect(await run.exit).toEqual({ code: 1 });
      expect(await waitGone(cliPid)).toBe(true);
      await expect(stat(run.dir)).rejects.toThrow();
    }
  });

  it("SIGKILL of the bridge, then the transport fallback, leaves no CLI", async () => {
    const { run, bridgePid, cliPid } = await begin(stubborn);
    process.kill(bridgePid, "SIGKILL");
    run.kill();
    expect(await run.exit).toEqual({ code: null });
    expect(await waitGone(cliPid)).toBe(true);
    expect(await waitGone(bridgePid)).toBe(true);
    await expect(stat(run.dir)).rejects.toThrow();
  });
});
