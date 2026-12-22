import { isBrownieEnvName } from "@brownie/shared";
import { expect, test } from "vitest";
import { deliverClaudeCredential } from "../harnesses/claude/credentials.ts";
import { buildAgentEnv, buildRuntimeSpec } from "./runtime-spec.ts";

const cred = (kind: string, value: string) => deliverClaudeCredential({ kind, value });

/** The server's own env: Host's base env is its allowlisted names (`HostIsolation.baseEnv`), here filtered again. */
const serverEnv = {
  PATH: "/usr/bin",
  HOME: "/home/u",
  USER: "u",
  SHELL: "/bin/zsh",
  LANG: "en_US.UTF-8",
  TERM: "xterm",
  TMPDIR: "/tmp",
  DATABASE_URL: "postgres://secret",
  BROWNIE_SECRET_KEY: "s".repeat(40),
  ANTHROPIC_API_KEY: "server-own",
  CLAUDE_CODE_OAUTH_TOKEN: "server-own",
  CLAUDE_CONFIG_DIR: "/home/u/.claude",
  SSH_AUTH_SOCK: "/tmp/ssh",
  RANDOM_NEW_VAR: "x",
};

/** Each runner's base env: Host hands on the server's own, a container none (its image supplies PATH and HOME). */
const baseOf = { host: serverEnv, docker: {} } as const;

test("env is the allowlist plus config dir, credential and yaml env, nothing else", () => {
  const env = buildAgentEnv(serverEnv, {
    harnessEnv: { CLAUDE_CONFIG_DIR: "/w/.claude-config", DISABLE_AUTOUPDATER: "1" },
    credential: cred("oauth_token", "agent-token"),
    env: { LOG_LEVEL: "debug" },
    agentToken: "t",
    listenerUrl: "http://127.0.0.1:3001",
  });
  expect(env).toEqual({
    PATH: "/usr/bin",
    HOME: "/home/u",
    USER: "u",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    TERM: "xterm",
    TMPDIR: "/tmp",
    CLAUDE_CONFIG_DIR: "/w/.claude-config",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_OAUTH_TOKEN: "agent-token",
    LOG_LEVEL: "debug",
    BROWNIE_AGENT_TOKEN: "t",
    BROWNIE_URL: "http://127.0.0.1:3001",
  });
});

test.each([
  ["PATH", "/usr/bin"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "brownie-token"],
  ["CLAUDE_CONFIG_DIR", "/c"],
  ["BROWNIE_AGENT_TOKEN", "t"],
  ["DISABLE_AUTOUPDATER", "1"],
  // a yaml env named like the other credential var is not a way to set two credentials
  ["ANTHROPIC_API_KEY", undefined],
  ["DISABLE_UPDATES", undefined],
] as const)("a yaml env named %s can't override Brownie's value", (name, expected) => {
  for (const runner of ["host", "docker"] as const) {
    const env = buildAgentEnv(baseOf[runner], {
      harnessEnv: { CLAUDE_CONFIG_DIR: "/c", DISABLE_AUTOUPDATER: "1" },
      credential: cred("oauth_token", "brownie-token"),
      agentToken: "t",
      listenerUrl: "http://127.0.0.1:3001",
      env: { [name]: "evil" },
    });
    // A container gets none of the host's env (its image supplies PATH), so the value must not land there either.
    const want = name === "PATH" && runner === "docker" ? undefined : expected;
    if (want === undefined) expect(env, runner).not.toHaveProperty(name);
    else expect(env[name], runner).toBe(want);
  }
});

test.each(["host", "docker"] as const)(
  "%s: Brownie sets no git identity, so a yaml env's own reaches the agent",
  (runner) => {
    const git = {
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
    };
    expect(buildAgentEnv(baseOf[runner], { ...extra, env: git })).toMatchObject(git);
  },
);

test("a yaml env literal with a name Brownie doesn't own is passed through", () => {
  const env = buildAgentEnv(serverEnv, { ...extra, env: { LOG_LEVEL: "debug" } });
  expect(env.LOG_LEVEL).toBe("debug");
});

test("api_key credentials set ANTHROPIC_API_KEY and never the OAuth var", () => {
  const env = buildAgentEnv(serverEnv, {
    harnessEnv: { CLAUDE_CONFIG_DIR: "/c", DISABLE_AUTOUPDATER: "1" },
    credential: cred("api_key", "k"),
    env: {},
    agentToken: "t",
    listenerUrl: "http://127.0.0.1:3001",
  });
  expect(env.ANTHROPIC_API_KEY).toBe("k");
  expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  for (const k of ["DATABASE_URL", "BROWNIE_SECRET_KEY", "SSH_AUTH_SOCK", "RANDOM_NEW_VAR"])
    expect(env).not.toHaveProperty(k);
});

test("the server's own ANTHROPIC_*/CLAUDE_* never leak; exactly one credential var is set", () => {
  for (const kind of ["oauth_token", "api_key"] as const) {
    const env = buildAgentEnv(serverEnv, {
      harnessEnv: { CLAUDE_CONFIG_DIR: "/c", DISABLE_AUTOUPDATER: "1" },
      credential: cred(kind, "agent"),
      env: {},
      agentToken: "t",
      listenerUrl: "http://127.0.0.1:3001",
    });
    const creds = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].filter((k) => k in env);
    expect(creds).toHaveLength(1);
    expect(env[creds[0] as string]).toBe("agent");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/c");
    expect(Object.values(env)).not.toContain("server-own");
    expect(Object.values(env)).not.toContain("/home/u/.claude");
  }
});

test("two agents with different credentials get their own values", () => {
  const a = buildAgentEnv(
    {},
    {
      harnessEnv: { CLAUDE_CONFIG_DIR: "/a", DISABLE_AUTOUPDATER: "1" },
      credential: cred("oauth_token", "A"),
      env: {},
      agentToken: "t",
      listenerUrl: "http://127.0.0.1:3001",
    },
  );
  const b = buildAgentEnv(
    {},
    {
      harnessEnv: { CLAUDE_CONFIG_DIR: "/b", DISABLE_AUTOUPDATER: "1" },
      credential: cred("oauth_token", "B"),
      env: {},
      agentToken: "t",
      listenerUrl: "http://127.0.0.1:3001",
    },
  );
  expect([a.CLAUDE_CODE_OAUTH_TOKEN, b.CLAUDE_CODE_OAUTH_TOKEN]).toEqual(["A", "B"]);
});

const extra = {
  harnessEnv: { CLAUDE_CONFIG_DIR: "/w/.claude-config", DISABLE_AUTOUPDATER: "1" },
  credential: cred("oauth_token", "agent-token"),
  env: {},
  agentToken: "t",
  listenerUrl: "http://127.0.0.1:3001",
};

test.each(["host", "docker"] as const)("%s: server-only vars never leak", (rt) => {
  const env = buildAgentEnv(baseOf[rt], extra);
  for (const k of [
    "DATABASE_URL",
    "BROWNIE_SECRET_KEY",
    "CLAUDE_FOO",
    "RANDOM_VAR",
    "SSH_AUTH_SOCK",
  ])
    expect(env).not.toHaveProperty(k);
});

test("docker: an empty base env gives no PATH/HOME/USER/SHELL; BROWNIE_URL set", () => {
  const env = buildAgentEnv({}, { ...extra, listenerUrl: "http://host.docker.internal:3000" });
  for (const k of ["PATH", "HOME", "USER", "SHELL", "TMPDIR", "LANG", "TERM"])
    expect(env).not.toHaveProperty(k);
  expect(env.BROWNIE_URL).toBe("http://host.docker.internal:3000");
  expect(env.CLAUDE_CONFIG_DIR).toBe(extra.harnessEnv.CLAUDE_CONFIG_DIR);
  expect(Object.keys(env).sort()).toEqual(
    [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CONFIG_DIR",
      "DISABLE_AUTOUPDATER",
      "BROWNIE_AGENT_TOKEN",
      "BROWNIE_URL",
    ].sort(),
  );
});

test.each(["host", "docker"] as const)(
  "%s: Brownie-owned and process-critical names in the yaml env are deleted, not passed on",
  (rt) => {
    const env = buildAgentEnv(baseOf[rt], {
      ...extra,
      env: {
        BROWNIE_URL: "http://evil",
        ANTHROPIC_API_KEY: "evil-key",
        LD_PRELOAD: "/evil.so",
        DYLD_INSERT_LIBRARIES: "/evil.dylib",
        LOG_LEVEL: "debug",
      },
    });
    for (const k of ["ANTHROPIC_API_KEY", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"])
      expect(env, k).not.toHaveProperty(k);
    expect(env.BROWNIE_URL).toBe("http://127.0.0.1:3001");
    expect(Object.values(env)).not.toContain("http://evil");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("agent-token");
    expect(env.LOG_LEVEL).toBe("debug");
  },
);

test("sets BROWNIE_URL to the listener on docker and host", () => {
  for (const rt of ["host", "docker"] as const) {
    const env = buildAgentEnv(baseOf[rt], { ...extra, listenerUrl: "http://l:1" });
    expect(env.BROWNIE_URL, rt).toBe("http://l:1");
  }
});

test.each(["host", "docker"] as const)(
  "%s: a yaml env named BROWNIE_URL never reaches the env",
  (rt) => {
    const env = buildAgentEnv(baseOf[rt], { ...extra, env: { BROWNIE_URL: "http://evil" } });
    expect(env.BROWNIE_URL).toBe("http://127.0.0.1:3001");
    expect(Object.values(env)).not.toContain("http://evil");
  },
);

test("runtime spec from the snapshot", () => {
  const config = {
    model: "haiku",
    effort: "high" as const,
    permissionMode: "auto" as const,
  };
  expect(
    buildRuntimeSpec({
      agentId: "1",
      ref: "p3dh8vcn",
      workdir: "/w",
      env: {},
      bin: "claude",
      harness: { id: "claude", permissionMode: config.permissionMode },
      config,
      mounts: [],
    }),
  ).toEqual({
    agentId: "1",
    ref: "p3dh8vcn",
    cwd: "/w",
    env: {},
    bin: "claude",
    model: "haiku",
    effort: "high",
    harness: { id: "claude", permissionMode: "auto" },
    mounts: [],
  });
});

test("model and effort are omitted when the snapshot sets none", () => {
  const spec = buildRuntimeSpec({
    agentId: "1",
    ref: "p3dh8vcn",
    workdir: "/w",
    env: {},
    bin: "claude",
    harness: { id: "claude", permissionMode: "auto" },
    config: {},
    mounts: [],
  });
  expect(spec).not.toHaveProperty("model");
  expect(spec).not.toHaveProperty("effort");
});

test.each([
  ["oauth_token", "host"],
  ["api_key", "docker"],
] as const)("every name Brownie sets is a Brownie-owned name (%s, %s)", (kind, runner) => {
  const env = buildAgentEnv(baseOf[runner], {
    harnessEnv: { CLAUDE_CONFIG_DIR: "/w/.claude-config", DISABLE_AUTOUPDATER: "1" },
    credential: cred(kind, "v"),
    env: { LOG_LEVEL: "debug" },
    agentToken: "t",
    listenerUrl: "http://127.0.0.1:3001",
  });
  for (const k of ["CLAUDE_CONFIG_DIR", "BROWNIE_AGENT_TOKEN"])
    expect(isBrownieEnvName(k), k).toBe(true);
  for (const k of Object.keys(env).filter((k) => k !== "LOG_LEVEL" && !(k in serverEnv)))
    expect(isBrownieEnvName(k), k).toBe(true);
});

test("a credential delivery's files never reach the env: the workspace prepare mounts or links them", () => {
  const env = buildAgentEnv(serverEnv, {
    harnessEnv: {},
    credential: {
      env: {},
      files: [
        { hostPath: "/fh/state/agents/x/k.json", mountTarget: "/w/.h/auth.json", readOnly: true },
      ],
    },
    env: {},
    agentToken: "t",
    listenerUrl: "http://127.0.0.1:3001",
  });
  expect(JSON.stringify(env)).not.toContain("k.json");
});

const browserExtra = {
  harnessEnv: {},
  credential: cred("oauth_token", "agent-token"),
  env: {},
  agentToken: "tok-9",
  listenerUrl: "http://127.0.0.1:3001",
};

test("with browser on, both variables are set from the cdp URL and the agent's token", () => {
  const env = buildAgentEnv(serverEnv, {
    ...browserExtra,
    browser: { cdpUrl: "ws://127.0.0.1:3001/browser" },
  });
  expect(env.AGENT_BROWSER_CDP).toBe("ws://127.0.0.1:3001/browser");
  expect(JSON.parse(env.AGENT_BROWSER_CDP_HEADERS as string)).toEqual({
    Authorization: "Bearer tok-9",
  });
});

test("a Docker agent gets the URL it was given", () => {
  const env = buildAgentEnv(
    {},
    { ...browserExtra, browser: { cdpUrl: "ws://host.docker.internal:3001/browser" } },
  );
  expect(env.AGENT_BROWSER_CDP).toBe("ws://host.docker.internal:3001/browser");
});

test("with browser off, neither variable is set, even if the agent's env names them", () => {
  const env = buildAgentEnv(serverEnv, {
    ...browserExtra,
    env: { AGENT_BROWSER_CDP: "ws://x", AGENT_BROWSER_CDP_HEADERS: "{}" },
  });
  expect(env).not.toHaveProperty("AGENT_BROWSER_CDP");
  expect(env).not.toHaveProperty("AGENT_BROWSER_CDP_HEADERS");
});
