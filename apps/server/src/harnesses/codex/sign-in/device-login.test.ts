import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeCodex, type FakeCodex, type FakeCodexScenario } from "@brownie/harness/testing";
import { MSG } from "@brownie/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../errors.ts";
import type { ContainerCreateOptions } from "../../../runtime/docker/client.ts";
import { FakeDockerClient } from "../../../runtime/docker/testing/fake-docker.ts";
import { LABEL_THROWAWAY, THROWAWAY_HOME } from "../../throwaway.ts";
import { CODEX_LOGIN_SCRIPT, CODEX_LOGIN_TTL_MS, CodexDeviceLogin } from "./device-login.ts";

// Synthetic values only; the fake Codex needs no network and no key.
const CODE = "ABCD-EFGH5";
const URL_ = "https://auth.openai.com/codex/device";
const BYTES = Buffer.from("SYNTHETIC-AUTH-JSON");

let root: string;
let loginDir: string;
const fakes: FakeCodex[] = [];
let logins: CodexDeviceLogin[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bwn-codex-login-"));
  loginDir = path.join(root, "state", "codex-login");
});
afterEach(async () => {
  await Promise.all(logins.map((l) => l.close()));
  logins = [];
  for (const f of fakes.splice(0)) rmSync(f.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** A manual clock: timers fire only when the test advances it. */
function clock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const setTimer = ((fn: () => void, ms: number) => {
    const id = ++next;
    timers.set(id, { at: now + ms, fn });
    return id;
  }) as unknown as typeof setTimeout;
  const clearTimer = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout;
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { setTimer, clearTimer, advance };
}

function make(
  scenario: string | FakeCodexScenario,
  o: { ids?: string[]; store?: Parameters<typeof build>[1] } = {},
) {
  const fake = createFakeCodex({ scenario });
  fakes.push(fake);
  return { fake, ...build(fake, o.store, o.ids) };
}

function build(
  fake: FakeCodex,
  store?: (r: {
    name?: string;
    replace?: string;
  }) => Promise<{ outcome: "added" | "updated"; name: string }>,
  ids?: string[],
) {
  const clk = clock();
  const info = vi.fn();
  let n = 0;
  const readAuthFile = vi.fn(async (_file: string, _owner: { uid: number }) => ({
    ok: true as const,
    accountId: "acct-1",
    bytes: BYTES,
  }));
  const save = vi.fn(
    store ?? (async (r) => ({ outcome: "added" as const, name: r.name ?? "chatgpt" })),
  );
  const login = new CodexDeviceLogin({
    bin: fake.bin,
    loginDir,
    readAuthFile,
    store: save,
    setTimer: clk.setTimer,
    clearTimer: clk.clearTimer,
    newId: () => ids?.[n++] ?? `attempt-${++n}`,
    log: { info },
  });
  logins.push(login);
  return { login, clk, info, readAuthFile, save };
}

const sentCancel = (fake: FakeCodex) =>
  fake.log().some((e) => e.kind === "rpc" && e.method === "account/login/cancel");

describe("CodexDeviceLogin", () => {
  it("starting a sign-in shows the verification URL and the code", async () => {
    const { login } = make("codex-login-silent");
    const v = await login.start("u1", { name: "Work" });
    expect(v).toMatchObject({
      state: "awaiting_approval",
      verificationUrl: URL_,
      userCode: CODE,
      purpose: "create",
      name: "Work",
    });
    expect(login.view("u1")).toEqual(v);
  });

  it("the throwaway home holds only the file-store config, and app-server gets a minimal env", async () => {
    const { login, fake } = make("codex-login-silent");
    const v = await login.start("u1", {});
    const home = path.join(loginDir, v.attemptId);
    expect(readFileSync(path.join(home, "config.toml"), "utf8")).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(statSync(home).mode & 0o777).toBe(0o700);
    const start = fake.log().find((e) => e.kind === "start");
    expect(start).toMatchObject({
      argv: [
        "app-server",
        "--disable",
        "plugins",
        "--disable",
        "remote_plugin",
        "--disable",
        "apps",
      ],
    });
    // The wrapper adds FAKE_CODEX_* and the shell adds PWD; nothing else from Brownie's env gets through.
    const env = (start as { env: Record<string, string> }).env;
    expect(
      Object.keys(env)
        .filter((k) => !/^(FAKE_CODEX_|PWD$|SHLVL$|_$)/.test(k))
        .sort(),
    ).toEqual(["CODEX_HOME", "HOME", "PATH"]);
    expect((start as { env: Record<string, string> }).env.CODEX_HOME).toBe(home);
  });

  it("login/completed with success moves to storing and settles via the store", async () => {
    const { login, readAuthFile, save } = make("codex-login-ok");
    const v = await login.start("u1", { name: "Work" });
    const done = await login.wait("u1", v.attemptId);
    expect(done).toMatchObject({ state: "settled", outcome: "added", name: "Work" });
    expect(done.userCode).toBeUndefined();
    expect(readAuthFile).toHaveBeenCalledWith(path.join(loginDir, v.attemptId, "auth.json"), {
      uid: process.getuid?.(),
    });
    expect(save).toHaveBeenCalledWith({
      userId: "u1",
      accountId: "acct-1",
      bytes: BYTES,
      name: "Work",
    });
    await vi.waitFor(() => expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false));
  });

  it("login/completed with success:false fails with no detail", async () => {
    const { login, save, info } = make("codex-login-fail");
    const v = await login.start("u1", {});
    const done = await login.wait("u1", v.attemptId);
    expect(done).toEqual({ attemptId: v.attemptId, state: "failed", purpose: "create" });
    expect(save).not.toHaveBeenCalled();
    expect(JSON.stringify(info.mock.calls)).not.toContain(CODE);
    expect(info).toHaveBeenLastCalledWith(
      { userId: "u1", attemptId: v.attemptId, reason: "login_failed" },
      "sign-in ended",
    );
    await vi.waitFor(() => expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false));
  });

  it("an unusable auth file fails the attempt and stores nothing", async () => {
    const { login, readAuthFile, save } = make("codex-login-ok");
    readAuthFile.mockResolvedValueOnce({ ok: false } as never);
    const v = await login.start("u1", {});
    expect((await login.wait("u1", v.attemptId)).state).toBe("failed");
    expect(save).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false));
  });

  it.each([
    ["credential_exists", "name_taken"],
    ["credential_account_mismatch", "account_mismatch"],
  ])("the service's %s refusal fails the attempt with the fixed code %s", async (code, failure) => {
    const { login } = make("codex-login-ok", {
      store: async () => {
        throw new ApiError(409, code, "free text that must never reach the view");
      },
    });
    const v = await login.start("u1", {});
    const done = await login.wait("u1", v.attemptId);
    expect(done).toEqual({ attemptId: v.attemptId, state: "failed", purpose: "create", failure });
  });

  it("any other store error is the generic failure", async () => {
    const { login } = make("codex-login-ok", {
      store: async () => {
        throw new Error("boom");
      },
    });
    const v = await login.start("u1", {});
    expect(await login.wait("u1", v.attemptId)).toEqual({
      attemptId: v.attemptId,
      state: "failed",
      purpose: "create",
    });
  });

  it("five minutes without completion expires the attempt, cancels the login and deletes the home", async () => {
    const { login, clk, fake } = make("codex-login-silent");
    const v = await login.start("u1", {});
    const home = path.join(loginDir, v.attemptId);
    const waiting = login.wait("u1", v.attemptId);
    clk.advance(CODEX_LOGIN_TTL_MS);
    expect((await waiting).state).toBe("expired");
    await vi.waitFor(() => expect(existsSync(home)).toBe(false));
    expect(
      fake
        .log()
        .some(
          (e) =>
            e.kind === "rpc" &&
            e.method === "account/login/cancel" &&
            (e.params as { loginId: string }).loginId === "login-1",
        ),
    ).toBe(true);
    expect(login.view("u1")).toEqual({
      attemptId: v.attemptId,
      state: "expired",
      purpose: "create",
    });
  });

  it("cancel kills app-server and deletes the home", async () => {
    const { login, fake } = make("codex-login-silent");
    const v = await login.start("u1", {});
    await login.cancel("u1", v.attemptId);
    expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false);
    expect(login.view("u1")).toBeNull();
    expect(fake.log().some((e) => e.kind === "exit")).toBe(true);
    expect(sentCancel(fake)).toBe(true);
    await login.cancel("u1", v.attemptId); // idempotent
  });

  it("cancelling an id that was never this user's attempt is a 404", async () => {
    const { login } = make("codex-login-silent");
    await expect(login.cancel("u1", "nope")).rejects.toMatchObject({ code: "sign_in_not_found" });
    const v = await login.start("u2", {});
    await expect(login.cancel("u1", v.attemptId)).rejects.toMatchObject({
      code: "sign_in_not_found",
    });
  });

  it("close() ends every live attempt", async () => {
    const { login, fake } = make("codex-login-silent");
    const a = await login.start("u1", {});
    const b = await login.start("u2", {});
    await login.close();
    for (const v of [a, b]) expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false);
    expect(fake.log().filter((e) => e.kind === "exit")).toHaveLength(2);
    expect(login.view("u1")).toBeNull();
    expect(sentCancel(fake)).toBe(true);
  });

  it("cancel during starting leaves no home behind", async () => {
    const { login } = make("codex-login-silent", { ids: ["att-x"] });
    const home = path.join(loginDir, "att-x");
    const starting = login.start("u1", {}).catch((e) => e);
    await login.cancel("u1", "att-x");
    expect(await starting).toMatchObject({ code: "sign_in_not_found" });
    expect(existsSync(home)).toBe(false);
  });

  it("close during starting leaves no home behind", async () => {
    const { login } = make("codex-login-silent", { ids: ["att-y"] });
    const starting = login.start("u1", {}).catch((e) => e);
    await login.close();
    await starting;
    expect(existsSync(path.join(loginDir, "att-y"))).toBe(false);
  });

  it("a pending wait ends promptly on cancel and on close", async () => {
    const { login } = make("codex-login-silent");
    const a = await login.start("u1", {});
    const w1 = login.wait("u1", a.attemptId).catch((e) => e);
    await login.cancel("u1", a.attemptId);
    expect(await w1).toMatchObject({ code: "sign_in_not_found" });
    const b = await login.start("u1", {});
    const w2 = login.wait("u1", b.attemptId).catch((e) => e);
    await login.close();
    expect(await w2).toMatchObject({ code: "sign_in_not_found" });
  });

  it("no Codex binary on this machine is a clear refusal, with no home and no spawn", async () => {
    const none = new CodexDeviceLogin({
      bin: "/nonexistent/codex-bin",
      loginDir,
      readAuthFile: async () => ({ ok: false }),
      store: async () => ({ outcome: "added", name: "x" }),
      transport: () => {
        throw new Error("not reached");
      },
      newId: () => "att-none",
      log: { info: () => {} },
    });
    logins.push(none);
    await expect(none.start("u1", {})).rejects.toMatchObject({
      code: "sign_in_needs_codex",
      message:
        "Codex isn't installed on the Brownie server, so ChatGPT sign-in isn't available yet. Ask whoever runs the server to install it.",
    });
    expect(existsSync(path.join(loginDir, "att-none"))).toBe(false);
    expect(none.view("u1")).toBeNull();
  });

  it("a failed spawn removes the home", async () => {
    const bad = new CodexDeviceLogin({
      bin: "/nonexistent/codex-bin",
      // Found, but it can't be started.
      findBin: async () => "/nonexistent/codex-bin",
      loginDir,
      readAuthFile: async () => ({ ok: false }),
      store: async () => ({ outcome: "added", name: "x" }),
      newId: () => "att-z",
      log: { info: () => {} },
    });
    logins.push(bad);
    await expect(bad.start("u1", {})).rejects.toMatchObject({ code: "sign_in_start_failed" });
    expect(existsSync(path.join(loginDir, "att-z"))).toBe(false);
  });

  it("a new start replaces the same user's attempt", async () => {
    const { login } = make("codex-login-silent");
    const a = await login.start("u1", {});
    const b = await login.start("u1", {});
    expect(b.attemptId).not.toBe(a.attemptId);
    await expect(login.wait("u1", a.attemptId)).rejects.toMatchObject({ code: "sign_in_replaced" });
    await vi.waitFor(() => expect(existsSync(path.join(loginDir, a.attemptId))).toBe(false));
  });

  it.each([
    ["URL", { verificationUrl: "https://evil.example/codex/device", userCode: CODE }],
    ["code", { verificationUrl: URL_, userCode: "ab cd" }],
  ])("an unexpected verification %s fails the attempt", async (_n, bad) => {
    const { login, fake } = make({
      onTurn: [],
      login: { start: { type: "chatgptDeviceCode", loginId: "login-1", ...bad } },
    });
    const v = await login.start("u1", {});
    expect(v).toEqual({ attemptId: v.attemptId, state: "failed", purpose: "create" });
    await vi.waitFor(() => expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false));
    expect(fake.log().some((e) => e.kind === "exit")).toBe(true);
  });

  it("a fourth live attempt is refused", async () => {
    const { login } = make("codex-login-silent");
    for (const u of ["u1", "u2", "u3"]) await login.start(u, {});
    await expect(login.start("u4", {})).rejects.toMatchObject({
      status: 429,
      code: "sign_in_busy",
      message: MSG.signInBusy,
    });
  });

  it("sweep removes stale homes (with their auth.json), keeps the base dir, never follows symlinks", async () => {
    const stale = path.join(loginDir, "stale-1");
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, "auth.json"), "FAKE");
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    symlinkSync(outside, path.join(loginDir, "link"));
    const { login } = make("codex-login-silent");
    // A fresh entry may belong to another server's live attempt; only ones older than 15 minutes go.
    await login.sweep();
    expect(existsSync(stale)).toBe(true);
    await login.sweep(Date.now() + 16 * 60_000);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(path.join(loginDir, "link"))).toBe(false);
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
    expect(existsSync(loginDir)).toBe(true);
  });

  it("sweep with no login dir is a no-op", async () => {
    const { login } = make("codex-login-silent");
    await expect(login.sweep()).resolves.toBeUndefined();
  });
});

type HostConfig = NonNullable<ContainerCreateOptions["HostConfig"]>;

describe("CodexDeviceLogin in a throwaway container (This machine Docker ready)", () => {
  const SERVER_ID = "abc12300-0000-4000-8000-000000000001";
  const AUTH = JSON.stringify({ tokens: { account_id: "acct-9", refresh_token: "rt-synthetic" } });

  /** The fake Codex stands in for the container's app-server; `auth` is the file it wrote, if any. */
  function inDocker(scenario: string, o: { auth?: string } = {}) {
    const fake = createFakeCodex({ scenario });
    fakes.push(fake);
    const docker = new FakeDockerClient();
    docker.attachedProcess = (opts) => {
      const c = [...docker.containers.values()].find((x) => x.opts === opts);
      if (c && o.auth !== undefined)
        docker.files.set(c.id, new Map([[`${THROWAWAY_HOME}/auth.json`, o.auth]]));
      // The script's last line, `exec "$1" app-server …`, as the fake runs it: the binary with app-server's argv.
      return spawn(
        fake.bin,
        ["app-server", "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps"],
        {
          stdio: "pipe",
        },
      );
    };
    const findBin = vi.fn(async () => undefined);
    const readAuthFile = vi.fn();
    const save = vi.fn(async (r: { name?: string }) => ({
      outcome: "added" as const,
      name: r.name ?? "chatgpt",
    }));
    const login = new CodexDeviceLogin({
      bin: "/nowhere/codex",
      container: () => ({
        docker,
        image: "brownie-base:test",
        serverId: async () => SERVER_ID,
        bin: "/usr/local/bin/codex",
      }),
      loginDir,
      findBin,
      readAuthFile,
      store: save,
      log: { info: vi.fn() },
    });
    logins.push(login);
    return { login, docker, fake, save, readAuthFile, findBin };
  }

  it("runs app-server hardened in a throwaway, never on the host, and stores the auth.json it wrote", async () => {
    const { login, docker, save, readAuthFile, findBin } = inDocker("codex-login-ok", {
      auth: AUTH,
    });
    const v = await login.start("u1", { name: "Work" });
    expect(v).toMatchObject({ verificationUrl: URL_, userCode: CODE });
    const done = await login.wait("u1", v.attemptId);
    expect(done).toMatchObject({ state: "settled", outcome: "added", name: "Work" });
    expect(save).toHaveBeenCalledWith({
      userId: "u1",
      accountId: "acct-9",
      bytes: Buffer.from(AUTH),
      name: "Work",
    });
    // Nothing of the host path: no binary lookup, no home, no host file read.
    expect(findBin).not.toHaveBeenCalled();
    expect(readAuthFile).not.toHaveBeenCalled();
    expect(existsSync(path.join(loginDir, v.attemptId))).toBe(false);

    const run = docker.calls.find((c) => c.op === "runAttached");
    const opts = run?.args[0] as ContainerCreateOptions & { HostConfig: HostConfig };
    expect(opts.name).toMatch(/^brownie-abc123-throwaway-[0-9a-f]{8}$/);
    expect(opts).toMatchObject({
      Image: "brownie-base:test",
      Cmd: ["/bin/sh", "-c", CODEX_LOGIN_SCRIPT, "sh", "/usr/local/bin/codex"],
      User: "1000:1000",
      Labels: { [LABEL_THROWAWAY]: "1", "io.brownie.server": SERVER_ID },
      HostConfig: {
        CapDrop: ["ALL"],
        ReadonlyRootfs: true,
        NetworkMode: "bridge",
        LogConfig: { Type: "none", Config: {} },
      },
    });
    expect(opts.HostConfig.SecurityOpt).toContain("no-new-privileges:true");
    expect(opts.HostConfig.Tmpfs).toEqual({
      [THROWAWAY_HOME]: "rw,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000",
    });
    expect(opts.HostConfig.Binds).toBeUndefined();
    expect(opts.HostConfig.Mounts).toBeUndefined();
    expect(opts.Env).toEqual(
      expect.arrayContaining([`CODEX_HOME=${THROWAWAY_HOME}`, `HOME=${THROWAWAY_HOME}`]),
    );
    // The file is read as the agent with an absolute path, then the container is removed.
    const cat = docker.calls.find(
      (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd[0] === "/bin/cat",
    );
    expect(cat?.args[1]).toMatchObject({
      cmd: ["/bin/cat", `${THROWAWAY_HOME}/auth.json`],
      user: "1000:1000",
    });
    await vi.waitFor(() => expect(docker.containers.size).toBe(0));
  });

  it("an auth.json that can't be read out of the container fails the attempt and stores nothing", async () => {
    const { login, docker, save } = inDocker("codex-login-ok");
    const v = await login.start("u1", {});
    expect((await login.wait("u1", v.attemptId)).state).toBe("failed");
    expect(save).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(docker.containers.size).toBe(0));
  });

  it("cancelling cancels the login, stops app-server and removes the container", async () => {
    const { login, docker, fake } = inDocker("codex-login-silent");
    const v = await login.start("u1", {});
    expect(docker.containers.size).toBe(1);
    await login.cancel("u1", v.attemptId);
    expect(sentCancel(fake)).toBe(true);
    expect(docker.containers.size).toBe(0);
    expect(docker.ops()).toContain("remove");
  });

  it("a container that can't start is the generic start failure, with nothing left", async () => {
    const { login, docker } = inDocker("codex-login-silent");
    docker.down = new Error("daemon gone");
    await expect(login.start("u1", {})).rejects.toMatchObject({ code: "sign_in_start_failed" });
    expect(docker.containers.size).toBe(0);
  });
});
