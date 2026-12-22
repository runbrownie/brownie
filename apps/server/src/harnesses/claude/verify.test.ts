import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AsyncQueue,
  createClaudeDriver,
  type HarnessDriver,
  type HarnessProcess,
  type LiveEvent,
} from "@brownie/harness";
import { createFakeClaude } from "@brownie/harness/testing";
import type { HarnessEvent } from "@brownie/shared";
import { expect, test } from "vitest";
import { FIELD_MSG } from "../../field-messages.ts";
import { FakeDockerClient } from "../../runtime/docker/testing/fake-docker.ts";
import { VERIFY_ARGS, VERIFY_NEEDS_RUNNER, VERIFY_SCRIPT, verifyCredential } from "./verify.ts";

const verifier = (d: Parameters<typeof verifyCredential>[0]) => ({
  verify: (kind: string, value: string) => verifyCredential(d, kind, value),
});

test("success: env is minimal, haiku, temp dir removed", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const v = verifier({
    driver: createClaudeDriver(),
    bin: fake.bin,
    serverEnv: {
      PATH: process.env.PATH,
      HOME: "/h",
      DATABASE_URL: "x",
      ANTHROPIC_API_KEY: "server",
      BROWNIE_SECRET_KEY: "k",
      SSH_AUTH_SOCK: "/s",
    },
  });
  expect(await v.verify("oauth_token", "tok")).toEqual({ ok: true });
  const start = fake.log().find((e) => e.kind === "start");
  if (start?.kind !== "start") throw new Error("the fake never started");
  expect(
    Object.keys(start.env)
      .filter(
        (k) =>
          !k.startsWith("FAKE_") &&
          k !== "PWD" &&
          k !== "SHLVL" &&
          k !== "_" &&
          k !== "__CF_USER_TEXT_ENCODING",
      )
      .sort(),
  ).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "HOME", "PATH"]);
  expect(start.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok");
  expect(start.argv).toEqual(expect.arrayContaining(["--model", "haiku"]));
  expect(existsSync(start.env.CLAUDE_CONFIG_DIR as string)).toBe(false);
});

test("401 → rejected", async () => {
  const fake = createFakeClaude({ scenario: "invalid-token" });
  const v = verifier({
    driver: createClaudeDriver(),
    bin: fake.bin,
  });
  expect(await v.verify("oauth_token", "bad")).toEqual({
    ok: false,
    kind: "rejected",
    message: FIELD_MSG.tokenRejected,
  });
});

test("a missing claude binary → unreachable", async () => {
  const v = verifier({
    driver: createClaudeDriver(),
    bin: "/nonexistent/claude",
  });
  expect(await v.verify("oauth_token", "x")).toEqual({
    ok: false,
    kind: "unreachable",
    message: FIELD_MSG.claudeUnreachable,
  });
});

test("a process that never answers times out as unreachable", async () => {
  const fake = createFakeClaude({ scenario: { onUser: [{ sleep: 60_000 }] } });
  const v = verifier({
    driver: createClaudeDriver(),
    bin: fake.bin,
    timeoutMs: 300,
  });
  const started = Date.now();
  expect(await v.verify("oauth_token", "x")).toEqual({
    ok: false,
    kind: "unreachable",
    message: FIELD_MSG.claudeUnreachable,
  });
  // timeoutMs (300 ms) took effect rather than the 60 s default.
  expect(Date.now() - started).toBeLessThan(5000);
});

test("the verification process's live queue is drained", async () => {
  const events = new AsyncQueue<HarnessEvent>();
  const live = new AsyncQueue<LiveEvent>();
  for (let i = 0; i < 100; i++)
    live.push({ type: "text_delta", itemKey: "m:0", text: "x", line: i + 1 });
  const proc = {
    events,
    live,
    pid: 1,
    send: async () => {
      events.push({ type: "turn_end", isError: false, numTurns: 1 });
    },
    control: async () => {},
    stop: async () => {
      events.end();
      live.end();
      return { code: 0, signal: null };
    },
  } as unknown as HarnessProcess;
  const driver = { start: () => proc } as unknown as HarnessDriver;
  const v = verifier({ driver, bin: "claude" });
  expect(await v.verify("oauth_token", "tok")).toEqual({ ok: true });
  await new Promise((r) => setTimeout(r, 0));
  expect(live.pending).toBe(0);
});

/** A driver that fails the test if anything starts a harness. */
const noHarness = {
  start: () => {
    throw new Error("a harness was started");
  },
} as unknown as HarnessDriver;

const answering = (status: number | "offline", seen: { url: string; headers: Headers }[] = []) =>
  (async (url: string, init?: RequestInit) => {
    seen.push({ url, headers: new Headers(init?.headers) });
    if (status === "offline") throw new Error("connect ECONNREFUSED sk-ant-api03-FAKE");
    return new Response(status === 200 ? '{"data":[]}' : '{"error":"sk-ant-api03-FAKE"}', {
      status,
    });
  }) as unknown as typeof fetch;

test("an API key is verified over HTTP without starting a harness", async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const v = verifier({
    driver: noHarness,
    bin: "/nonexistent/claude",
    fetch: answering(200, seen),
  });
  expect(await v.verify("api_key", "sk-ant-api03-FAKE")).toEqual({ ok: true });
  expect(seen.map((s) => s.url)).toEqual(["https://api.anthropic.com/v1/models"]);
  expect(seen[0]?.headers.get("x-api-key")).toBe("sk-ant-api03-FAKE");
  expect(seen[0]?.headers.get("anthropic-version")).toBe("2023-06-01");

  for (const status of [401, 403] as const)
    expect(
      await verifier({ driver: noHarness, bin: "x", fetch: answering(status) }).verify(
        "api_key",
        "sk-ant-api03-FAKE",
      ),
    ).toEqual({ ok: false, kind: "rejected", message: FIELD_MSG.apiKeyRejected });
  for (const status of [500, 529, "offline"] as const)
    expect(
      await verifier({ driver: noHarness, bin: "x", fetch: answering(status) }).verify(
        "api_key",
        "sk-ant-api03-FAKE",
      ),
    ).toEqual({ ok: false, kind: "unreachable", message: FIELD_MSG.claudeUnreachable });
});

const inDocker = (docker: FakeDockerClient) => () => ({
  kind: "docker" as const,
  docker,
  image: "brownie-base:test",
  serverId: async () => "server-1",
  bin: "/usr/local/bin/claude",
});

test("an OAuth token is verified in a throwaway container when Docker is ready", async () => {
  const docker = new FakeDockerClient();
  const runs: {
    opts: Parameters<NonNullable<FakeDockerClient["helperRun"]>>[0];
    stdin?: string;
  }[] = [];
  let answer: object = { type: "result", is_error: false, result: "OK" };
  docker.helperRun = (opts, stdin) => {
    runs.push({ opts, ...(stdin !== undefined ? { stdin } : {}) });
    return { code: 0, stdout: `${JSON.stringify(answer)}\n` };
  };
  const v = verifier({ driver: noHarness, bin: "/nonexistent/claude", where: inDocker(docker) });

  expect(await v.verify("oauth_token", "sk-ant-oat01-FAKE")).toEqual({ ok: true });
  const run = runs[0];
  if (!run) throw new Error("no throwaway ran");
  // The token goes in on stdin, never in the container's config (an inspect shows env and the command).
  expect(run.stdin).toBe("sk-ant-oat01-FAKE\n");
  expect(JSON.stringify(run.opts)).not.toContain("sk-ant-oat01-FAKE");
  expect(run.opts.Image).toBe("brownie-base:test");
  // One turn of the fixed prompt, no tools, no MCP server: the model can run nothing with the token in reach.
  expect(run.opts.Cmd).toEqual([
    "/bin/sh",
    "-c",
    VERIFY_SCRIPT,
    "sh",
    "/usr/local/bin/claude",
    "-p",
    "Reply with the single word OK.",
    "--model",
    "haiku",
    "--max-turns",
    "1",
    "--tools",
    "",
    "--strict-mcp-config",
    "--output-format",
    "json",
  ]);
  // The §8.2 hardening, a tmpfs HOME, and no drive.
  expect(run.opts.User).toBe("1000:1000");
  expect(run.opts.HostConfig).toMatchObject({
    CapDrop: ["ALL"],
    ReadonlyRootfs: true,
    NetworkMode: "bridge",
  });
  expect(run.opts.HostConfig?.Binds).toBeUndefined();
  expect(run.opts.HostConfig?.Mounts).toBeUndefined();
  expect(run.opts.Env).toContain("HOME=/run/throwaway");

  answer = { type: "result", is_error: true, api_error_status: 401, result: "sk-ant-oat01-FAKE" };
  expect(await v.verify("oauth_token", "sk-ant-oat01-FAKE")).toEqual({
    ok: false,
    kind: "rejected",
    message: FIELD_MSG.tokenRejected,
  });
  answer = { type: "result", is_error: true, api_error_status: 529, result: "overloaded" };
  expect(await v.verify("oauth_token", "sk-ant-oat01-FAKE")).toEqual({
    ok: false,
    kind: "unreachable",
    message: FIELD_MSG.claudeUnreachable,
  });
  docker.helperRun = () => ({ code: 0, stdout: "", delayMs: 1_000 });
  expect(
    await verifier({
      driver: noHarness,
      bin: "x",
      where: inDocker(docker),
      timeoutMs: 50,
    }).verify("oauth_token", "sk-ant-oat01-FAKE"),
  ).toEqual({ ok: false, kind: "unreachable", message: FIELD_MSG.claudeUnreachable });
});

test("with Docker not ready and Host runners on, an OAuth token is verified by the host binary", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const v = verifier({
    driver: createClaudeDriver(),
    bin: fake.bin,
    where: () => ({ kind: "host" }),
  });
  expect(await v.verify("oauth_token", "tok")).toEqual({ ok: true });
  expect(fake.log().some((e) => e.kind === "start")).toBe(true);
});

test("with neither Docker nor Host on this machine, verifying says what it needs", async () => {
  const v = verifier({ driver: noHarness, bin: "x", where: () => ({ kind: "none" }) });
  expect(await v.verify("oauth_token", "sk-ant-oat01-FAKE")).toEqual({
    ok: false,
    kind: "unreachable",
    message: VERIFY_NEEDS_RUNNER,
  });
  expect(VERIFY_NEEDS_RUNNER).toBe("Verifying needs Docker or the Host runner on this machine.");
});

test("the throwaway's script hands Claude exactly its flags, the token in env alone", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bwn-verify-script-"));
  try {
    const fake = path.join(dir, "claude");
    writeFileSync(
      fake,
      '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "token=%s\\n" "$CLAUDE_CODE_OAUTH_TOKEN"\n',
    );
    chmodSync(fake, 0o755);
    const out = execFileSync("/bin/sh", ["-c", VERIFY_SCRIPT, "sh", fake, ...VERIFY_ARGS], {
      input: "sk-ant-oat01-FAKE\n",
      env: { PATH: "/usr/bin:/bin" },
    }).toString("utf8");
    expect(out).toBe(`${[...VERIFY_ARGS, "token=sk-ant-oat01-FAKE"].join("\n")}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VERIFY_ARGS puts the prompt right after -p and a flag right after --tools", () => {
  const args: readonly string[] = VERIFY_ARGS;
  // `--tools` takes a list: a prompt placed after it would be eaten, so the empty list is followed by a flag.
  expect(args.indexOf("-p")).toBe(0);
  expect(args[1]).toBe("Reply with the single word OK.");
  expect(args).toEqual([
    "-p",
    "Reply with the single word OK.",
    "--model",
    "haiku",
    "--max-turns",
    "1",
    "--tools",
    "",
    "--strict-mcp-config",
    "--output-format",
    "json",
  ]);
  const tools = args.indexOf("--tools");
  expect(args[tools + 1]).toBe("");
  expect(args[tools + 2]?.startsWith("--")).toBe(true);
});
