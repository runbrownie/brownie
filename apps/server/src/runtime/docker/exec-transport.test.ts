import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { PassThrough } from "node:stream";
import type { AgentRuntimeSpec } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import { describe, expect, test, vi } from "vitest";
import { AGY_HOME_SCRUB, agyCustomizationMessage } from "../../harnesses/antigravity/repo-check.ts";
import { buildHarnessRegistry } from "../../harnesses/index.ts";
import type { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";
import { ROOT_EXEC_ENV } from "../../runners/isolation/docker/container-spec.ts";
import { WorkspaceHosts } from "../workspace-host.ts";
import type { DockerClient, ExecStream } from "./client.ts";
import {
  dockerTransport,
  HARNESS_WRAPPER,
  HOME_CHECK,
  HOME_SCRUB,
  harnessPidFile,
  parsePid,
  TERMINATE_BOUND_MS,
} from "./exec-transport.ts";

type Exec = { cmd: string[]; user: string; env?: string[] };
type StreamCall = { id: string; cmd: string[]; user: string; workdir: string; env: string[] };

/** A scripted exec stream: tests feed stdout/stderr and end it with an exit code. */
function fakeStream() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const written: string[] = [];
  stdin.on("data", (c: Buffer) => written.push(c.toString("utf8")));
  let resolveExit!: (code: number | null) => void;
  const exit = new Promise<number | null>((r) => {
    resolveExit = r;
  });
  const stream: ExecStream = {
    stdin,
    stdout,
    stderr,
    closeStdin: vi.fn(() => stdin.end()),
    exit,
  };
  return {
    stream,
    stdout,
    stderr,
    written,
    finish(code: number | null) {
      stdout.end();
      stderr.end();
      resolveExit(code);
    },
  };
}

function fakeDocker(o: {
  /** The content of the spec's own pid file (`dev`'s). */
  pidFile?: string;
  /** Other processes' pid files, by path. */
  pidFiles?: Record<string, string>;
  comm?: string;
  killCode?: number;
  execError?: Error;
  scrubCode?: number;
  /** The home scrub's stdout (the paths it removed). */
  scrubOut?: string;
  /** The joined start's home check: its stdout (the paths present) and exit code. */
  checkOut?: string;
  checkCode?: number;
  rmCode?: number;
}) {
  const execs: Exec[] = [];
  const streams: StreamCall[] = [];
  const s = fakeStream();
  const client: Partial<DockerClient> = {
    async execRun(_id, e) {
      execs.push({ cmd: e.cmd, user: e.user, env: e.env });
      if (e.cmd[0] === "/bin/cat" && e.cmd[1] === harnessPidFile("dev"))
        return { code: 0, stdout: o.pidFile ?? "" };
      if (e.cmd[0] === "/bin/cat" && e.cmd[1] && o.pidFiles?.[e.cmd[1]] !== undefined)
        return { code: 0, stdout: o.pidFiles[e.cmd[1]] ?? "" };
      if (e.cmd[0] === "/bin/cat" && e.cmd[1]?.startsWith("/proc/"))
        return { code: 0, stdout: o.comm ?? "" };
      if (e.cmd[0] === "/bin/kill") return { code: o.killCode ?? 0, stdout: "" };
      if (e.cmd[0] === "/bin/sh" && e.cmd[2] === HOME_CHECK)
        return { code: o.checkCode ?? 0, stdout: o.checkOut ?? "" };
      if (e.cmd[0] === "/bin/sh") return { code: o.scrubCode ?? 0, stdout: o.scrubOut ?? "" };
      if (e.cmd[0] === "/bin/rm") return { code: o.rmCode ?? 0, stdout: "" };
      return { code: 1, stdout: "" };
    },
    async execStream(id, e) {
      streams.push({ id, ...e });
      if (o.execError) throw o.execError;
      return s.stream;
    },
  };
  const stops: { agentId: string; ref: string }[] = [];
  const containers = {
    execUser: () => "501:20",
    async stop(agentId: string, ref: string) {
      stops.push({ agentId, ref });
    },
  } as unknown as ContainerManager;
  return { client: client as DockerClient, containers, execs, streams, stops, s };
}

const spec: AgentRuntimeSpec = {
  agentId: "a1",
  ref: "dev",
  cwd: "/home/agent/workspace",
  env: { CLAUDE_CONFIG_DIR: "/home/agent/workspace/.claude-config", BROWNIE_URL: "http://x" },
  bin: "/usr/local/bin/claude",
  harness: { id: "claude", permissionMode: "auto" },
  mounts: [],
};
/** The Docker workload's container the harness execs in. */
const container = { containerId: "c1", bin: "claude" };

/** The entrypoint's privilege-drop env (images/base/entrypoint.sh), set on every Docker exec explicitly. */
const IDENTITY_ENV = ["HOME=/home/agent", "USER=agent", "LOGNAME=agent", "SHELL=/bin/bash"];
/** terminate's and forceKill's execs: the fixed root-exec PATH (no agent-writable tool dir) and the identity. */
const RUN_ENV = [...ROOT_EXEC_ENV, ...IDENTITY_ENV];
const ALL_AGENT_ENV = [
  "CLAUDE_CONFIG_DIR=/home/agent/workspace/.claude-config",
  "BROWNIE_URL=http://x",
  ...IDENTITY_ENV,
];

const transport = (
  d: ReturnType<typeof fakeDocker>,
  args: string[] = ["-p"],
  commOf: (id: HarnessId) => string = () => "claude",
) => dockerTransport({ docker: d.client, containers: d.containers, commOf })(spec, args, container);

test.each(["abc", "0", "1", "1\n", "-5", "12345678901", "12 34", "", "42; kill 1", "0x2a", "042"])(
  "pid file %j: no kill exec, terminate false",
  async (content) => {
    const d = fakeDocker({ pidFile: content, comm: "claude\n" });
    expect(await transport(d).terminate()).toBe(false);
    expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
  },
);

test("parsePid accepts 2..10 digit pids above 1 without a leading zero, trimmed", () => {
  expect(parsePid("42\n")).toBe(42);
  expect(parsePid(" 2 ")).toBe(2);
  expect(parsePid("1")).toBeUndefined(); // init: `kill -- -1` would signal every process of the uid
  expect(parsePid("4294967295")).toBe(4294967295);
  expect(parsePid("0")).toBeUndefined();
  expect(parsePid("1.5")).toBeUndefined();
});

test.each(["sh\n", "claude-x\n", "", "node\n"])(
  "terminate refuses a pid whose process isn't the harness binary (comm %j)",
  async (comm) => {
    const d = fakeDocker({ pidFile: "42\n", comm });
    expect(await transport(d).terminate()).toBe(false);
    expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
    expect(d.execs.at(-1)).toEqual({
      cmd: ["/bin/cat", "/proc/42/comm"],
      user: "501:20",
      env: RUN_ENV,
    });
  },
);

test("the comm check follows the adapter's binary name", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  expect(await transport(d, ["-p"], () => "codex").terminate()).toBe(false);
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
});

test("a Codex agent: terminate signals a `codex` pid and refuses any other, by the registered adapter's binary name", async () => {
  const registry = buildHarnessRegistry({
    bins: {
      claude: { host: "claude", docker: "claude" },
      codex: { host: "codex", docker: "codex" },
      antigravity: { host: "agy", docker: "/usr/local/bin/agy" },
    },
    image: {
      docker: { imageId: async () => undefined, imageLabel: async () => undefined },
      ref: "i",
    },
  });
  const commOf = (id: HarnessId) => registry.get(id).binary.name;
  const codexSpec = { ...spec, harness: { id: "codex" as const, permissionMode: "auto" as const } };
  const run = (d: ReturnType<typeof fakeDocker>) =>
    dockerTransport({ docker: d.client, containers: d.containers, commOf })(
      codexSpec,
      ["app-server"],
      container,
    ).terminate();
  for (const comm of ["claude\n", "node\n"]) {
    const d = fakeDocker({ pidFile: "42\n", comm });
    expect(await run(d), comm).toBe(false);
    expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
  }
  const d = fakeDocker({ pidFile: "42\n", comm: "codex\n" });
  expect(await run(d)).toBe(true);
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(true);
});

test("spec §13.2: a harness's user-scope folders in the container home are emptied before each start, as agent", async () => {
  const d = fakeDocker({});
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "codex",
    homeScrubOf: (id) => (id === "codex" ? [{ path: ".agents/skills" }] : []),
  })({ ...spec, harness: { id: "codex", permissionMode: "auto" } }, ["app-server"], container);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(d.execs).toEqual([
    {
      cmd: ["/bin/sh", "-c", HOME_SCRUB, "sh", ".agents/skills"],
      user: "501:20",
      env: RUN_ENV,
    },
  ]);
  d.s.finish(0);
  await t.exit;
  // Claude Code has none: no exec before its stream.
  const c = fakeDocker({});
  transport(c);
  await vi.waitFor(() => expect(c.streams).toHaveLength(1));
  expect(c.execs).toEqual([]);
});

const execIdentityCases = {
  "the harness exec": async () => {
    const d = fakeDocker({});
    const t = transport(d);
    await vi.waitFor(() => expect(d.streams).toHaveLength(1));
    expect(d.streams[0]?.user).toBe("501:20");
    expect(d.streams[0]?.env).toEqual(ALL_AGENT_ENV);
    d.s.finish(0);
    await t.exit;
  },
  "the home scrub": async () => {
    const d = fakeDocker({});
    const t = dockerTransport({
      docker: d.client,
      containers: d.containers,
      commOf: () => "codex",
      homeScrubOf: () => [{ path: ".agents/skills" }],
    })({ ...spec, harness: { id: "codex", permissionMode: "auto" } }, ["app-server"], container);
    await vi.waitFor(() => expect(d.streams).toHaveLength(1));
    expect(d.execs[0]?.user).toBe("501:20");
    expect(d.execs[0]?.env).toEqual(RUN_ENV);
    d.s.finish(0);
    await t.exit;
  },
  execRun: async () => {
    const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
    expect(await transport(d).terminate()).toBe(true);
    expect(d.execs.map((e) => e.cmd[0])).toEqual(["/bin/cat", "/bin/cat", "/bin/kill"]);
    for (const e of d.execs) {
      expect(e.user).toBe("501:20");
      expect(e.env).toEqual(RUN_ENV);
    }
  },
};

test.each(Object.keys(execIdentityCases) as (keyof typeof execIdentityCases)[])(
  "every Docker exec uses the numeric uid:gid and the explicit HOME/USER/LOGNAME/SHELL: %s",
  async (name) => {
    await execIdentityCases[name]();
  },
);

test("the explicit identity env wins over a spec env with the same keys", async () => {
  const d = fakeDocker({});
  const t = dockerTransport({ docker: d.client, containers: d.containers, commOf: () => "claude" })(
    { ...spec, env: { ...spec.env, HOME: "/tmp/x", SHELL: "/bin/sh" } },
    ["-p"],
    container,
  );
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  const env = Object.fromEntries(
    (d.streams[0]?.env ?? []).map((kv) => kv.split(/=(.*)/s).slice(0, 2)),
  );
  expect(env.HOME).toBe("/home/agent");
  expect(env.SHELL).toBe("/bin/bash");
  d.s.finish(0);
  await t.exit;
});

test("the home scrub runs only for a process that was the first live one of its workspace", async () => {
  const hosts = new WorkspaceHosts();
  const start = (agentId: string) => {
    const d = fakeDocker({});
    const t = dockerTransport({
      docker: d.client,
      containers: d.containers,
      commOf: () => "codex",
      homeScrubOf: () => [{ path: ".agents/skills" }],
      ownerOf: () => ({ id: "owner", ref: "own" }),
      hosts,
    })(
      { ...spec, agentId, harness: { id: "codex", permissionMode: "auto" } },
      ["app-server"],
      container,
    );
    return { d, t };
  };
  hosts.acquire("owner", "a1");
  hosts.acquire("owner", "a2");
  const first = start("a1");
  const second = start("a2");
  await vi.waitFor(() => expect(first.d.streams).toHaveLength(1));
  await vi.waitFor(() => expect(second.d.streams).toHaveLength(1));
  // The scrub runs before anything else of the start; the rest is the pid file's removal and the start's verification.
  const scrubs = (x: typeof first) => x.d.execs.filter((e) => e.cmd[0] === "/bin/sh");
  expect(first.d.execs[0]?.cmd[0]).toBe("/bin/sh");
  expect(scrubs(first)).toHaveLength(1);
  expect(scrubs(second)).toEqual([]); // the home is shared with a running process: left as it is
  first.d.s.finish(0);
  second.d.s.finish(0);
  await Promise.all([first.t.exit, second.t.exit]);
});

test("a scrub that fails refuses the start (fails closed): no harness exec", async () => {
  const d = fakeDocker({ scrubCode: 1 });
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "codex",
    homeScrubOf: () => [{ path: ".agents/skills" }],
  })({ ...spec, harness: { id: "codex", permissionMode: "auto" } }, ["app-server"], container);
  expect((await t.exit).spawnError?.message).toBe(
    "Could not clear the harness's user folders in the container.",
  );
  expect(d.streams).toEqual([]);
});

const agySpec = {
  ...spec,
  harness: { id: "antigravity" as const, permissionMode: "auto" as const },
};
/** An Antigravity start with the scrub list; `joined`: another process of the workspace is already live. */
function agyStart(d: ReturnType<typeof fakeDocker>, o: { joined?: boolean } = {}) {
  const told: { agentId: string; removed: { path: string; adds: string }[] }[] = [];
  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a0");
  if (o.joined) hosts.acquire("owner", "a1");
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "agy",
    homeScrubOf: (id) => (id === "antigravity" ? AGY_HOME_SCRUB : []),
    homeScrubbed: (agentId, removed) => told.push({ agentId, removed }),
    customizationRefusal: agyCustomizationMessage,
    ...(o.joined ? { ownerOf: () => ({ id: "owner", ref: "own" }), hosts } : {}),
  })(o.joined ? { ...agySpec, agentId: "a1" } : agySpec, ["acp"], container);
  return { t, told };
}

test("D38: a removed .agents/hooks.json posts the home_scrubbed notice naming it", async () => {
  const d = fakeDocker({ scrubOut: ".agents/hooks.json\n" });
  const { t, told } = agyStart(d);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(told).toEqual([
    { agentId: "a1", removed: [{ path: ".agents/hooks.json", adds: "hooks" }] },
  ]);
  // The scrub ran over the whole list, as argv.
  expect(d.execs[0]?.cmd).toEqual([
    "/bin/sh",
    "-c",
    HOME_SCRUB,
    "sh",
    ...AGY_HOME_SCRUB.map((e) => e.path),
  ]);
  d.s.finish(0);
  await t.exit;
});

test("D38: nothing to remove posts no notice", async () => {
  const d = fakeDocker({ scrubOut: "" });
  const { t, told } = agyStart(d);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(told).toEqual([]);
  d.s.finish(0);
  await t.exit;
});

test("D38: two removed files give two lines, in list order", async () => {
  // Printed out of order and twice: the list's order, once each.
  const d = fakeDocker({
    scrubOut: ".gemini/config.json\n_agent/plugins\n.gemini/config.json\n",
  });
  const { t, told } = agyStart(d);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(told[0]?.removed).toEqual([
    { path: "_agent/plugins", adds: "plugins" },
    { path: ".gemini/config.json", adds: "environment variables" },
  ]);
  d.s.finish(0);
  await t.exit;
});

test("D38: stdout lines that aren't a requested path are ignored", async () => {
  const d = fakeDocker({
    scrubOut:
      "/home/agent/.agents/hooks.json\n.agents/hooks.json \n../etc/passwd\n.agents\n.agents/skills\n",
  });
  const { t, told } = agyStart(d);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(told).toEqual([]);
  d.s.finish(0);
  await t.exit;
});

test("D38: Codex's .agents/skills scrub posts no notice and runs the same argv", async () => {
  const d = fakeDocker({ scrubOut: ".agents/skills\n" });
  const told: unknown[] = [];
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "codex",
    homeScrubOf: () => [{ path: ".agents/skills" }],
    homeScrubbed: (...a) => told.push(a),
  })({ ...spec, harness: { id: "codex", permissionMode: "auto" } }, ["app-server"], container);
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(d.execs[0]?.cmd).toEqual(["/bin/sh", "-c", HOME_SCRUB, "sh", ".agents/skills"]);
  expect(told).toEqual([]);
  d.s.finish(0);
  await t.exit;
});

test("D38: a non-zero scrub exit fails the start with SCRUB_FAILED even when it printed removals", async () => {
  const d = fakeDocker({ scrubCode: 1, scrubOut: ".agents/hooks.json\n" });
  const { t, told } = agyStart(d);
  expect((await t.exit).spawnError?.message).toBe(
    "Could not clear the harness's user folders in the container.",
  );
  expect(d.streams).toEqual([]);
  expect(told).toEqual([]);
});

test("D38: a joined start with .agents/hooks.json present is refused with the §3.1 copy", async () => {
  const d = fakeDocker({ checkOut: ".agents/hooks.json\n" });
  const { t, told } = agyStart(d, { joined: true });
  // A refusal: shown as is, not after "Could not start Antigravity:".
  expect((await t.exit).spawnError).toEqual({
    message:
      "Antigravity won't start: the workspace has .agents/hooks.json, which would add hooks Brownie doesn't control. Remove it, then Restart.",
    refusal: true,
  });
  expect(d.execs.map((e) => e.cmd[2])).toEqual([HOME_CHECK]); // checked, never scrubbed
  expect(d.execs[0]?.cmd.slice(3)).toEqual(["sh", ...AGY_HOME_SCRUB.map((e) => e.path)]);
  expect(d.streams).toEqual([]);
  expect(told).toEqual([]);
});

test("D38: a joined start with a customization present and no refusal copy wired still fails (SCRUB_FAILED)", async () => {
  const d = fakeDocker({ checkOut: ".agents/hooks.json\n" });
  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a0");
  hosts.acquire("owner", "a1");
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "agy",
    homeScrubOf: () => AGY_HOME_SCRUB,
    ownerOf: () => ({ id: "owner", ref: "own" }),
    hosts,
  })({ ...agySpec, agentId: "a1" }, ["acp"], container);
  expect((await t.exit).spawnError).toEqual({
    message: "Could not clear the harness's user folders in the container.",
  });
  expect(d.streams).toEqual([]);
});

test("D38: a joined start's check that fails refuses the start (fails closed)", async () => {
  const d = fakeDocker({ checkCode: 1 });
  const { t } = agyStart(d, { joined: true });
  // Not a refusal: the driver says "Could not start Antigravity:" before it.
  expect((await t.exit).spawnError).toEqual({
    message: "Could not clear the harness's user folders in the container.",
  });
  expect(d.streams).toEqual([]);
});

test("D38: a joined start with nothing present starts, and a joined Codex start runs no exec", async () => {
  const d = fakeDocker({ checkOut: "something-else\n" });
  const { t } = agyStart(d, { joined: true });
  await vi.waitFor(() => expect(d.streams).toHaveLength(1));
  expect(d.execs.filter((e) => e.cmd[0] === "/bin/sh").map((e) => e.cmd[2])).toEqual([HOME_CHECK]);
  d.s.finish(0);
  await t.exit;

  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a0");
  hosts.acquire("owner", "a1");
  const c = fakeDocker({});
  const ct = dockerTransport({
    docker: c.client,
    containers: c.containers,
    commOf: () => "codex",
    homeScrubOf: () => [{ path: ".agents/skills" }],
    ownerOf: () => ({ id: "owner", ref: "own" }),
    hosts,
  })({ ...spec, harness: { id: "codex", permissionMode: "auto" } }, ["app-server"], container);
  await vi.waitFor(() => expect(c.streams).toHaveLength(1));
  expect(c.execs.filter((e) => e.cmd[0] === "/bin/sh")).toEqual([]);
  c.s.finish(0);
  await ct.exit;
});

test("#362: the scrub and check execs use ROOT_EXEC_ENV and /bin/sh", async () => {
  const scrub = fakeDocker({});
  const a = agyStart(scrub);
  await vi.waitFor(() => expect(scrub.streams).toHaveLength(1));
  const check = fakeDocker({});
  const b = agyStart(check, { joined: true });
  await vi.waitFor(() => expect(check.streams).toHaveLength(1));
  for (const [d, script] of [
    [scrub, HOME_SCRUB],
    [check, HOME_CHECK],
  ] as const) {
    const e = d.execs[0];
    expect(e?.cmd.slice(0, 3)).toEqual(["/bin/sh", "-c", script]);
    expect(e?.user).toBe("501:20");
    expect(e?.env).toEqual(RUN_ENV);
  }
  // Only builtins plus `rm`; the paths are never in the script.
  for (const script of [HOME_SCRUB, HOME_CHECK]) expect(script).not.toMatch(/\.agents|\.gemini/);
  scrub.s.finish(0);
  check.s.finish(0);
  await Promise.all([a.t.exit, b.t.exit]);
});

/** The scripts themselves, under a real `/bin/sh` in a scratch home with the root-exec PATH. */
describe("HOME_SCRUB and HOME_CHECK under /bin/sh", () => {
  const sh = (script: string, home: string, paths: string[]) => {
    const r = spawnSync("/bin/sh", ["-c", script, "sh", ...paths], {
      env: { PATH: ROOT_EXEC_ENV[0]?.slice("PATH=".length), HOME: home },
      encoding: "utf8",
    });
    return { code: r.status, stdout: r.stdout };
  };
  const scratch = () => {
    mkdirSync("/tmp/dev-agy-pr4", { recursive: true });
    return mkdtempSync("/tmp/dev-agy-pr4/home-");
  };

  test("prints each path it removed, including a dangling link, and skips what isn't there", () => {
    const home = scratch();
    try {
      mkdirSync(`${home}/.agents/plugins/p`, { recursive: true });
      writeFileSync(`${home}/.agents/hooks.json`, "{}");
      symlinkSync(`${home}/nowhere`, `${home}/.agents/agents`);
      mkdirSync(`${home}/.agents/skills`);
      const paths = [
        ".agents/hooks.json",
        ".agents/mcp_config.json",
        ".agents/agents",
        ".agents/plugins",
      ];
      expect(sh(HOME_CHECK, home, paths)).toEqual({
        code: 0,
        stdout: ".agents/hooks.json\n.agents/agents\n.agents/plugins\n",
      });
      expect(sh(HOME_SCRUB, home, paths)).toEqual({
        code: 0,
        stdout: ".agents/hooks.json\n.agents/agents\n.agents/plugins\n",
      });
      expect(existsSync(`${home}/.agents/hooks.json`)).toBe(false);
      expect(existsSync(`${home}/.agents/skills`)).toBe(true);
      expect(sh(HOME_SCRUB, home, paths)).toEqual({ code: 0, stdout: "" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    "a failing rm before a succeeding one still fails the start with SCRUB_FAILED",
    async () => {
      const home = scratch();
      try {
        mkdirSync(`${home}/locked`);
        writeFileSync(`${home}/locked/hooks.json`, "{}");
        writeFileSync(`${home}/hooks.json`, "{}");
        chmodSync(`${home}/locked`, 0o555);
        const r = sh(HOME_SCRUB, home, ["locked/hooks.json", "hooks.json"]);
        // The later success is printed, but the exit stays non-zero (`rc`).
        expect(r).toEqual({ code: 1, stdout: "hooks.json\n" });
        // And a transport whose scrub exec answers so refuses the start.
        const d = fakeDocker({ scrubCode: r.code ?? 1, scrubOut: r.stdout });
        const { t, told } = agyStart(d);
        expect((await t.exit).spawnError?.message).toBe(
          "Could not clear the harness's user folders in the container.",
        );
        expect(told).toEqual([]);
      } finally {
        chmodSync(`${home}/locked`, 0o755);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

test("the comm check asks for the spec's harness id", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  const asked: string[] = [];
  expect(
    await transport(d, ["-p"], (id) => {
      asked.push(id);
      return "claude";
    }).terminate(),
  ).toBe(true);
  expect(asked).toEqual(["claude"]);
});

test("an empty expected name never matches an empty comm read", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "" });
  expect(await transport(d, ["-p"], () => "").terminate()).toBe(false);
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
});

test("good pid: kill -TERM as agent, argv only", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  expect(await transport(d).terminate()).toBe(true);
  expect(d.execs).toEqual([
    { cmd: ["/bin/cat", "/tmp/brownie-harness-dev.pid"], user: "501:20", env: RUN_ENV },
    { cmd: ["/bin/cat", "/proc/42/comm"], user: "501:20", env: RUN_ENV },
    { cmd: ["/bin/kill", "-TERM", "--", "-42"], user: "501:20", env: RUN_ENV },
  ]);
});

test("terminate signals the process group named in its own pid file, with absolute binaries", async () => {
  // Two processes of one workspace: each reads only its own pid file.
  const d = fakeDocker({
    pidFile: "42\n",
    pidFiles: { [harnessPidFile("session01")]: "77\n" },
    comm: "claude\n",
  });
  expect(harnessPidFile("dev")).toBe("/tmp/brownie-harness-dev.pid");
  expect(harnessPidFile("session01")).toBe("/tmp/brownie-harness-session01.pid");
  expect(await transport(d).terminate()).toBe(true);
  const session = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "claude",
  })({ ...spec, agentId: "a2", ref: "session01" }, ["-p"], container);
  expect(await session.terminate()).toBe(true);
  expect(d.execs.map((e) => e.cmd)).toEqual([
    ["/bin/cat", "/tmp/brownie-harness-dev.pid"],
    ["/bin/cat", "/proc/42/comm"],
    ["/bin/kill", "-TERM", "--", "-42"],
    ["/bin/cat", "/tmp/brownie-harness-session01.pid"],
    ["/bin/cat", "/proc/77/comm"],
    ["/bin/kill", "-TERM", "--", "-77"],
  ]);
  for (const e of d.execs) expect(e.env).toEqual(RUN_ENV);
});

test("a pid file path is only ever built from a plain ref (fails closed)", () => {
  for (const ref of ["", "a b", "x'y", "../x", "a;b", "$(id)"])
    expect(() => harnessPidFile(ref), ref).toThrow();
});

test("a pid whose comm isn't the harness is never signalled", async () => {
  for (const comm of ["sh\n", "", "sleep\n"]) {
    const d = fakeDocker({ pidFile: "42\n", comm });
    const t = transport(d);
    expect(await t.terminate()).toBe(false);
    await t.forceKill();
    expect(
      d.execs.some((e) => e.cmd[0] === "/bin/kill"),
      comm,
    ).toBe(false);
    // Alone in its workspace: forceKill still stops the container, as before.
    expect(d.stops).toEqual([{ agentId: "a1", ref: "dev" }]);
  }
});

test("forceKill doesn't stop the container while another process of the workspace runs", async () => {
  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a1");
  hosts.acquire("owner", "a2");
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "claude",
    ownerOf: () => ({ id: "owner", ref: "own" }),
    hosts,
  })(spec, ["-p"], container);
  await verified(d);
  const before = d.execs.length;
  await t.forceKill();
  // Its own process group is killed; the container (and the other process in it) is left running.
  expect(d.execs.slice(before).map((e) => e.cmd)).toEqual([
    ["/bin/cat", "/tmp/brownie-harness-dev.pid"],
    ["/bin/cat", "/proc/42/comm"],
    ["/bin/kill", "-KILL", "--", "-42"],
  ]);
  expect(d.stops).toEqual([]);
  // Once it is the workspace's only process, forceKill stops the container as before.
  hosts.release("owner", "a2");
  await t.forceKill();
  expect(d.stops).toEqual([{ agentId: "owner", ref: "own" }]);
});

test("forceKill stops the workspace owner's container, by the owner's id and ref", async () => {
  const d = fakeDocker({});
  const t = dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "claude",
    ownerOf: (id) => (id === "a1" ? { id: "o9", ref: "boss" } : undefined),
  })(spec, ["-p"], container);
  await t.forceKill();
  expect(d.stops).toEqual([{ agentId: "o9", ref: "boss" }]);
});

test("a pid file naming pid 1 is never signalled (kill -- -1 would reach every process of the uid)", async () => {
  const d = fakeDocker({ pidFile: "1\n", comm: "claude\n" });
  const t = transport(d);
  expect(await t.terminate()).toBe(false);
  await t.forceKill();
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
});

test("a failed kill or a failing exec reports false (fails closed)", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n", killCode: 1 });
  expect(await transport(d).terminate()).toBe(false);

  const e = fakeDocker({});
  e.client.execRun = async () => {
    throw new Error("daemon gone");
  };
  expect(await transport(e).terminate()).toBe(false);
});

test("a daemon that never answers: terminate reports false after the bound", async () => {
  vi.useFakeTimers();
  try {
    const d = fakeDocker({});
    d.client.execRun = () => new Promise(() => {});
    const r = transport(d).terminate();
    await vi.advanceTimersByTimeAsync(TERMINATE_BOUND_MS);
    expect(await r).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("an exec that never starts: terminate reports false after the bound, with no exec", async () => {
  vi.useFakeTimers();
  try {
    const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
    let start!: (s: ExecStream) => void;
    d.client.execStream = async (id, e) => {
      d.streams.push({ id, ...e });
      return new Promise<ExecStream>((r) => {
        start = r;
      });
    };
    const t = transport(d);
    const r = t.terminate();
    await vi.advanceTimersByTimeAsync(TERMINATE_BOUND_MS);
    expect(await r).toBe(false);
    // A daemon that answers late gets no exec from the expired terminate.
    start(d.s.stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.execs).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("terminate after exit signals nothing", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  const t = transport(d);
  d.s.finish(0);
  await t.exit;
  expect(await t.terminate()).toBe(false);
  expect(d.execs).toEqual([]);
});

test("exec Cmd uses the fixed wrapper and argv args; Env is the spec env", async () => {
  const d = fakeDocker({});
  const t = transport(d, ["--model", "haiku; rm -rf /", "$(id)"]);
  d.s.finish(0);
  await t.exit;
  expect(HARNESS_WRAPPER(harnessPidFile("dev"))).toBe(
    `/usr/bin/setsid /bin/sh -c 'echo $$ > /tmp/brownie-harness-dev.pid; exec "$0" "$@"' "$0" "$@"`,
  );
  expect(d.streams).toEqual([
    {
      id: "c1",
      cmd: [
        "/bin/sh",
        "-c",
        HARNESS_WRAPPER(harnessPidFile("dev")),
        "claude",
        "--model",
        "haiku; rm -rf /",
        "$(id)",
      ],
      user: "501:20",
      workdir: "/home/agent/workspace",
      env: [
        "CLAUDE_CONFIG_DIR=/home/agent/workspace/.claude-config",
        "BROWNIE_URL=http://x",
        ...IDENTITY_ENV,
      ],
    },
  ]);
  expect(t.pid).toBeUndefined();
});

test("stdin writes lines; stdout/stderr are line iterables drained before exit", async () => {
  const d = fakeDocker({});
  const t = transport(d);
  await t.write('{"a":1}');
  expect(d.s.written).toEqual(['{"a":1}\n']);
  d.s.stdout.write("one\ntw");
  d.s.stdout.write("o\n");
  d.s.stderr.write("err\n");
  const out: string[] = [];
  const err: string[] = [];
  const pump = Promise.all([
    (async () => {
      for await (const l of t.stdout) out.push(l);
    })(),
    (async () => {
      for await (const l of t.stderr) err.push(l);
    })(),
  ]);
  d.s.finish(3);
  expect(await t.exit).toEqual({ code: 3, signal: null });
  await pump;
  expect(out).toEqual(["one", "two"]);
  expect(err).toEqual(["err"]);
});

test("endInput half-closes; exit code from inspect; write after exit rejects", async () => {
  const d = fakeDocker({});
  const t = transport(d);
  t.endInput();
  await vi.waitFor(() => expect(d.s.stream.closeStdin).toHaveBeenCalledTimes(1));
  await expect(t.write("x")).rejects.toMatchObject({ name: "ProcessNotRunningError" });
  // Half-close: output keeps flowing after stdin EOF.
  d.s.stdout.write("after eof\n");
  const out: string[] = [];
  const pump = (async () => {
    for await (const l of t.stdout) out.push(l);
  })();
  d.s.finish(null);
  expect(await t.exit).toEqual({ code: null, signal: null });
  await pump;
  expect(out).toEqual(["after eof"]);
  await expect(t.write("x")).rejects.toMatchObject({ name: "ProcessNotRunningError" });
});

test("a failed exec settles exit with a spawn error", async () => {
  const d = fakeDocker({ execError: new Error("no such container") });
  const t = transport(d);
  expect(await t.exit).toEqual({
    code: null,
    signal: null,
    spawnError: { message: "no such container" },
  });
  expect(await t.terminate()).toBe(false);
  await expect(t.write("x")).rejects.toMatchObject({ name: "ProcessNotRunningError" });
});

test("a ref that can't name a pid file settles with a spawn error and never execs", async () => {
  const d = fakeDocker({});
  const t = dockerTransport({ docker: d.client, containers: d.containers, commOf: () => "claude" })(
    { ...spec, ref: "x'y" },
    [],
    container,
  );
  expect((await t.exit).spawnError?.message).toMatch(/pid file/);
  expect(await t.terminate()).toBe(false);
  await t.forceKill();
  expect(d.streams).toEqual([]);
  expect(d.execs).toEqual([]);
});

test("a start without a container settles with a spawn error and never execs", async () => {
  const d = fakeDocker({});
  const t = dockerTransport({ docker: d.client, containers: d.containers, commOf: () => "claude" })(
    spec,
    [],
    undefined,
  );
  expect((await t.exit).spawnError?.message).toMatch(/container/);
  expect(d.streams).toEqual([]);
});

test("forceKill stops the agent's container (t: 5 via ContainerManager); not after exit", async () => {
  const d = fakeDocker({});
  const t = transport(d);
  await t.forceKill();
  expect(d.stops).toEqual([{ agentId: "a1", ref: "dev" }]);
  d.s.finish(137);
  await t.exit;
  await t.forceKill();
  expect(d.stops).toHaveLength(1);
});

/** A transport in a workspace whose live processes `hosts` tracks (the owner is "owner"). */
const sharedTransport = (d: ReturnType<typeof fakeDocker>, hosts: WorkspaceHosts) =>
  dockerTransport({
    docker: d.client,
    containers: d.containers,
    commOf: () => "claude",
    ownerOf: () => ({ id: "owner", ref: "own" }),
    hosts,
  })(spec, ["-p"], container);
const twoLive = () => {
  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a1");
  hosts.acquire("owner", "a2");
  return hosts;
};
const verified = (d: ReturnType<typeof fakeDocker>) =>
  vi.waitFor(() => expect(d.execs.map((e) => e.cmd)).toContainEqual(["/bin/cat", "/proc/42/comm"]));

test("a clean exit while a sibling is live kills the exited process's group; the sibling's group and the container stay", async () => {
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  const t = sharedTransport(d, twoLive());
  let exited = false;
  void t.exit.then(() => {
    exited = true;
  });
  const kill = d.client.execRun.bind(d.client);
  const killedBeforeExit: boolean[] = [];
  d.client.execRun = async (id, e) => {
    if (e.cmd[0] === "/bin/kill") killedBeforeExit.push(!exited);
    return kill(id, e);
  };
  await verified(d);
  // The stale pid file was removed before the exec, so the pid read after it is this process's own.
  expect(d.execs[0]?.cmd).toEqual(["/bin/rm", "-f", "--", "/tmp/brownie-harness-dev.pid"]);
  const before = d.execs.length;
  d.s.finish(0); // stdin closed on hibernate: the harness exits by itself
  expect(await t.exit).toEqual({ code: 0, signal: null });
  // Only its own group, as the agent with the fixed PATH, before the exit is reported; the pid file isn't read again.
  expect(d.execs.slice(before)).toEqual([
    { cmd: ["/bin/kill", "-KILL", "--", "-42"], user: "501:20", env: RUN_ENV },
  ]);
  expect(killedBeforeExit).toEqual([true]);
  expect(d.stops).toEqual([]);
});

test("a clean exit with no sibling live kills nothing: the container stop ends the shells", async () => {
  const hosts = new WorkspaceHosts();
  hosts.acquire("owner", "a1");
  const d = fakeDocker({ pidFile: "42\n", comm: "claude\n" });
  const t = sharedTransport(d, hosts);
  await verified(d);
  d.s.finish(0);
  await t.exit;
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);
});

test("a start that was never verified kills nothing at exit, even while a sibling is live", async () => {
  // comm isn't the harness: nothing is recorded (fails closed).
  const d = fakeDocker({ pidFile: "42\n", comm: "sh\n" });
  const t = sharedTransport(d, twoLive());
  await vi.waitFor(() =>
    expect(d.execs.map((e) => e.cmd)).toContainEqual(["/bin/cat", "/proc/42/comm"]),
  );
  d.s.finish(0);
  await t.exit;
  expect(d.execs.some((e) => e.cmd[0] === "/bin/kill")).toBe(false);

  // A stale pid file that couldn't be removed: no verification at all.
  const e = fakeDocker({ pidFile: "42\n", comm: "claude\n", rmCode: 1 });
  const u = sharedTransport(e, twoLive());
  await vi.waitFor(() => expect(e.streams).toHaveLength(1));
  e.s.finish(0);
  await u.exit;
  expect(e.execs.map((x) => x.cmd[0])).toEqual(["/bin/rm"]);
});

describe("D38: the error the driver emits for a Docker start that failed before agy ran", () => {
  const registry = buildHarnessRegistry({
    bins: {
      claude: { host: "claude", docker: "claude" },
      codex: { host: "codex", docker: "codex" },
      antigravity: { host: "agy", docker: "/usr/local/bin/agy" },
    },
    image: {
      docker: { imageId: async () => undefined, imageLabel: async () => undefined },
      ref: "i",
    },
  });
  /** Starts `harness`'s registered driver over the Docker transport and returns its error events. */
  const errorsOf = async (
    harness: HarnessId,
    d: ReturnType<typeof fakeDocker>,
    o: { joined?: boolean } = {},
  ) => {
    const hosts = new WorkspaceHosts();
    hosts.acquire("owner", "a0");
    if (o.joined) hosts.acquire("owner", "a1");
    const transport = dockerTransport({
      docker: d.client,
      containers: d.containers,
      commOf: (id) => registry.get(id).binary.name,
      homeScrubOf: (id) => registry.get(id).dockerHomeScrub ?? [],
      customizationRefusal: agyCustomizationMessage,
      ...(o.joined ? { ownerOf: () => ({ id: "owner", ref: "own" }), hosts } : {}),
    });
    const s = {
      ...spec,
      ...(o.joined ? { agentId: "a1" } : {}),
      env: { ...spec.env, BROWNIE_AGY_HOME: "/home/agent/workspace/.agy" },
      harness: { id: harness, permissionMode: "auto" as const },
    };
    const p = registry
      .get(harness)
      .driver.start(s, { transport: (sp, args) => transport(sp, args, container) });
    const errors: unknown[] = [];
    for await (const e of p.events) if (e.type === "error") errors.push(e.message);
    return errors;
  };

  test("a joined start's refusal is the §3.1 copy verbatim, with no prefix", async () => {
    const d = fakeDocker({ checkOut: ".agents/hooks.json\n" });
    expect(await errorsOf("antigravity", d, { joined: true })).toEqual([
      "Antigravity won't start: the workspace has .agents/hooks.json, which would add hooks Brownie doesn't control. Remove it, then Restart.",
    ]);
  });

  test("any other spawn error keeps its prefix, for Antigravity and Codex", async () => {
    expect(await errorsOf("antigravity", fakeDocker({ scrubCode: 1 }))).toEqual([
      "Could not start Antigravity: Could not clear the harness's user folders in the container.",
    ]);
    expect(await errorsOf("codex", fakeDocker({ scrubCode: 1 }))).toEqual([
      "Could not start Codex: Could not clear the harness's user folders in the container.",
    ]);
  });
});
