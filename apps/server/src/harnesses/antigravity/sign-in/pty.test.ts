import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { PTY_BRIDGE } from "../../../credentials/sign-in/pty-bridge.ts";
import { AGY_TOKEN_FILE } from "../../../drive/layout.ts";
import { agyBridgeEnv, dockerAgyLoginArgs, startAgyLoginPty } from "./pty.ts";
import { AGY_LOGIN_SCRIPT } from "./script.ts";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const parent = mkdtempSync(path.join(tmpdir(), "bwn-agy-sign-in-parent-"));
afterAll(() => rm(parent, { recursive: true, force: true }));

const FAKE = fileURLToPath(
  new URL("../../../../../../packages/harness/testing/fake-agy-login.mjs", import.meta.url),
);
const SERVER_ID = "abc12300-0000-4000-8000-000000000001";

/** A stand-in for the bridge process: it never reports a CLI pid, and closing stdin or kill() ends it. */
function fakeChild() {
  const c = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: PassThrough[];
    pid: number;
    kill(sig?: string): boolean;
  };
  c.stdin = new PassThrough();
  c.stdout = new PassThrough();
  c.stderr = new PassThrough();
  c.stdio = [c.stdin, c.stdout, c.stderr, new PassThrough()];
  c.pid = 999_999;
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    for (const s of c.stdio.slice(1)) s.end();
    setImmediate(() => c.emit("close", code, null));
  };
  c.kill = () => {
    close(null);
    return true;
  };
  c.stdin.on("finish", () => close(1));
  process.nextTick(() => c.emit("spawn"));
  return c;
}

const SERVER_ENV = {
  PATH: "/usr/bin",
  LANG: "en_US.UTF-8",
  DATABASE_URL: "postgres://x",
  BROWNIE_SECRET_KEY: "k",
  GH_TOKEN: "g",
  GEMINI_API_KEY: "AIza-server-key",
  GOOGLE_API_KEY: "server-google-key",
};

const AGY_ENV = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  GEMINI_API_KEY: "",
};

describe("agyBridgeEnv", () => {
  it("is an allow-list: PATH, LANG, TERM, HOME, BROWSER and agy's own vars, nothing of the server's", () => {
    expect(agyBridgeEnv(SERVER_ENV, "/t/d")).toEqual({
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      HOME: "/t/d",
      BROWSER: "true",
      ...AGY_ENV,
    });
    expect(agyBridgeEnv({}, "/t/d").PATH).toBeUndefined();
  });
});

describe("AGY_LOGIN_SCRIPT", () => {
  const BUILTINS = new Set(["if", "then", "else", "fi", "exit", "exec", "printf", "test"]);
  /** A plain shell assignment (`c=0`, `c=$?`) runs nothing. */
  const ASSIGNMENT = /^[a-z_][a-z0-9_]*=/;

  it("names every command by absolute path, or is a shell builtin (#362)", () => {
    const script = AGY_LOGIN_SCRIPT("/usr/local/bin/agy");
    const words = script
      .split(/\n|;|&&|\|\|/)
      .map((s) => s.trim())
      .filter((s) => s !== "" && !s.startsWith("#"))
      .flatMap((s) => {
        // `if test …; then …` and `then X` / `else X` start a new command after the keyword.
        const [first = "", second] = s.split(/\s+/);
        return /^(if|then|else|exec)$/.test(first) && second ? [first, second] : [first];
      });
    expect(words.length).toBeGreaterThan(5);
    for (const w of words)
      expect(
        BUILTINS.has(w) || ASSIGNMENT.test(w) || w.startsWith("/") || w.startsWith("'/"),
        w,
      ).toBe(true);
    expect(script).toContain("'/usr/local/bin/agy' login --no-browser");
    expect(script).toContain("'/usr/local/bin/agy' login --status");
    expect(script).toContain(`"$HOME/.gemini/${AGY_TOKEN_FILE}"`);
    expect(script).toContain("/usr/bin/sleep 60");
  });

  it("refuses a bin that isn't an absolute path or would need quoting", () => {
    for (const bin of ["agy", "./agy", "/opt/a'gy", "/opt/a\ngy", ""])
      expect(() => AGY_LOGIN_SCRIPT(bin)).toThrow();
  });
});

describe("dockerAgyLoginArgs", () => {
  it("docker args: tmpfs HOME, no --rm, /bin/sh -c with absolute paths", () => {
    const args = dockerAgyLoginArgs({
      image: "brownie-base:test",
      bin: "/usr/local/bin/agy",
      serverId: SERVER_ID,
      name: "brownie-abc123-throwaway-0011aabb",
    });
    expect(args.slice(0, 2)).toEqual(["run", "-it"]);
    expect(args).not.toContain("--rm");
    for (const flag of [
      "--name",
      "brownie-abc123-throwaway-0011aabb",
      "--user=1000:1000",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--read-only",
      "--workdir=/run/throwaway",
      "--network=bridge",
      "--log-driver=none",
      "--label=io.brownie.throwaway=1",
      `--label=io.brownie.server=${SERVER_ID}`,
      "--env=HOME=/run/throwaway",
      // The root fs is read-only: agy's temp files go in the tmpfs HOME, as the status throwaway's do.
      "--env=TMPDIR=/run/throwaway",
      "--env=TERM=xterm-256color",
      "--env=BROWSER=true",
      "--env=AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
      "--env=AGY_ACP_FORCE_FILE_STORAGE=1",
      "--env=AGY_CLI_DISABLE_AUTO_UPDATE=1",
      "--env=GEMINI_API_KEY=",
      "--entrypoint=/bin/sh",
    ])
      expect(args).toContain(flag);
    // The fixed system PATH, never the image's.
    expect(args.find((a) => a.startsWith("--env=PATH="))).toBe(
      "--env=PATH=/usr/local/share/mise/shims:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    );
    expect(args.some((a) => a.startsWith("--tmpfs=/run/throwaway:"))).toBe(true);
    expect(args.some((a) => /^(-v|--volume|--mount)/.test(a))).toBe(false);
    expect(args.slice(-3)).toEqual([
      "brownie-base:test",
      "-c",
      AGY_LOGIN_SCRIPT("/usr/local/bin/agy"),
    ]);
  });
});

/** Opaque token bytes that aren't UTF-8: a string read would corrupt them. */
const TOKEN_BYTES = Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0x7d]);

describe("startAgyLoginPty", () => {
  it("the bridge runs agy login --no-browser with HOME = a fresh 0700 dir and no server env", async () => {
    const calls: unknown[][] = [];
    const spawnFn = ((...a: unknown[]) => {
      calls.push(a);
      return fakeChild();
    }) as never;
    const run = await startAgyLoginPty({
      dockerReady: () => false,
      docker: async () => {
        throw new Error("not used");
      },
      host: () => ({ bin: "/opt/agy", parent, serverEnv: SERVER_ENV, spawnFn }),
    });
    const [cmd, args, opts] = calls[0] as [
      string,
      string[],
      { env: Record<string, string>; detached: boolean },
    ];
    expect(cmd).toBe("python3");
    expect(args).toEqual([
      "-I",
      "-S",
      "-c",
      PTY_BRIDGE,
      "/bin/sh",
      "-c",
      AGY_LOGIN_SCRIPT("/opt/agy"),
    ]);
    expect(opts.detached).toBe(true);
    expect(opts.env).toEqual(agyBridgeEnv(SERVER_ENV, run.dir));
    expect(opts.env.HOME).toBe(run.dir);
    expect(JSON.stringify(opts.env)).not.toMatch(/postgres|AIza|server-google-key|"k"|"g"/);
    expect(path.basename(run.dir).startsWith("bwn-sign-in-")).toBe(true);
    expect((await stat(run.dir)).mode & 0o777).toBe(0o700);
    run.kill();
    await run.exit;
    await expect(stat(run.dir)).rejects.toThrow();
  });

  it("host readToken reads the token file in the PTY's HOME, never through a link", async () => {
    const run = await startAgyLoginPty({
      dockerReady: () => false,
      docker: async () => {
        throw new Error("not used");
      },
      host: () => ({ bin: "/opt/agy", parent, spawnFn: (() => fakeChild()) as never }),
    });
    onTestFinished(async () => {
      run.kill();
      await run.exit;
    });
    expect(await run.readToken()).toBeUndefined();
    const file = path.join(run.dir, ".gemini", AGY_TOKEN_FILE);
    await mkdir(path.dirname(file), { recursive: true });
    const elsewhere = path.join(parent, "elsewhere");
    await writeFile(elsewhere, "not-the-token");
    await symlink(elsewhere, file);
    expect(await run.readToken()).toBeUndefined();
    await rm(file);
    await writeFile(file, "fake-token-bytes");
    expect((await run.readToken())?.toString()).toBe("fake-token-bytes");
  });

  it("with Docker ready: docker run of the login script, the token read by exec, removed after exit", async () => {
    const calls: unknown[][] = [];
    const removed: string[] = [];
    const execs: { id: string; cmd: string[]; user: string }[] = [];
    const run = await startAgyLoginPty({
      dockerReady: () => true,
      findDockerCli: async () => "/usr/bin/docker",
      docker: async () => ({
        image: "brownie-base:test",
        bin: "/usr/local/bin/agy",
        serverId: SERVER_ID,
        docker: {
          remove: async (name) => {
            removed.push(name);
          },
          execRun: async (id, o) => {
            execs.push({ id, cmd: o.cmd, user: o.user });
            // The token's bytes come back base64 on stdout: exact, whatever they are.
            return { code: 0, stdout: `${TOKEN_BYTES.toString("base64")}\n` };
          },
        },
        parent,
        serverEnv: { PATH: "/usr/bin", GH_TOKEN: "g" },
        spawnFn: ((...a: unknown[]) => {
          calls.push(a);
          return fakeChild();
        }) as never,
      }),
      host: () => {
        throw new Error("not used");
      },
    });
    const [, args] = calls[0] as [string, string[]];
    const argv = args.slice(4);
    expect(argv.slice(0, 3)).toEqual(["/usr/bin/docker", "run", "-it"]);
    expect(argv).not.toContain("--rm");
    const name = argv[argv.indexOf("--name") + 1] ?? "";
    expect(name).toMatch(/^brownie-abc123-throwaway-[0-9a-f]{8}$/);
    expect(argv.slice(-2)).toEqual(["-c", AGY_LOGIN_SCRIPT("/usr/local/bin/agy")]);
    expect((await run.readToken())?.equals(TOKEN_BYTES)).toBe(true);
    expect(execs).toEqual([
      {
        id: name,
        cmd: ["/usr/bin/base64", "-w0", `/run/throwaway/.gemini/${AGY_TOKEN_FILE}`],
        user: "1000:1000",
      },
    ]);
    expect(removed).toEqual([]);
    run.kill();
    await run.exit;
    expect(removed).toEqual([name]);
  });
});

describe("the login script with the fake agy on the host PTY", () => {
  it("fails in CI without python3", () => {
    if (process.env.CI) expect(hasPython).toBe(true);
  });

  const begin = async () => {
    const run = await startAgyLoginPty({
      dockerReady: () => false,
      docker: async () => {
        throw new Error("not used");
      },
      host: () => ({ bin: FAKE, parent }),
    });
    onTestFinished(async () => {
      run.kill();
      await run.exit;
    });
    let out = "";
    const waiters: { re: RegExp; resolve: () => void }[] = [];
    run.onData((s) => {
      out += s;
      for (const w of waiters.splice(0)) {
        if (w.re.test(out)) w.resolve();
        else waiters.push(w);
      }
    });
    const until = (re: RegExp) =>
      re.test(out)
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`timed out waiting for ${re}`)), 10_000);
            waiters.push({
              re,
              resolve: () => {
                clearTimeout(t);
                resolve();
              },
            });
          });
    return { run, until, out: () => out };
  };

  it.skipIf(!hasPython)(
    "the script prints BWN-STATUS-EXIT 0 and BWN-TOKEN yes after a good code",
    async () => {
      const { run, until, out } = await begin();
      await until(/Paste the authorization code \(or full callback URL\) and press Enter:/);
      expect(out()).toContain("Open this URL in a browser to sign in with Google:");
      expect(out()).toContain("https://accounts.example.com/o/oauth2/auth?x=1");
      run.write("good-code\n");
      await until(/BWN-TOKEN (yes|no)/);
      const text = out().replace(/\r/g, "");
      expect(text).toMatch(/\nBWN-STATUS\n/);
      expect(text).toContain("Signed in as Person@Example.com (Google OAuth).");
      expect(text).toContain("BWN-STATUS-EXIT 0");
      expect(text).toContain("BWN-TOKEN yes");
      // The container (here the host HOME) stays for the read.
      expect((await run.readToken())?.length).toBeGreaterThan(0);
      run.kill();
      await run.exit;
      await expect(stat(run.dir)).rejects.toThrow();
    },
    20_000,
  );

  it.skipIf(!hasPython)(
    "a full callback URL with the code in it signs in too",
    async () => {
      const { run, until, out } = await begin();
      await until(/press Enter:/);
      run.write("https://antigravity.example.com/oauth-callback?state=s&code=good-code&scope=x\n");
      await until(/BWN-TOKEN (yes|no)/);
      expect(out()).toContain("BWN-STATUS-EXIT 0");
      expect(out()).toContain("BWN-TOKEN yes");
    },
    20_000,
  );

  it.skipIf(!hasPython)(
    "a wrong code ends the script with no status and no token",
    async () => {
      const { run, until, out } = await begin();
      await until(/press Enter:/);
      run.write("bad-code\n");
      const { code } = await run.exit;
      expect(code).not.toBe(0);
      expect(out()).toContain("Invalid code");
      expect(out()).not.toContain("BWN-STATUS");
      expect(out()).not.toContain("BWN-TOKEN");
    },
    20_000,
  );
});
