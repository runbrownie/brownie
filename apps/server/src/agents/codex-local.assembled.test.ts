import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeCodex, type FakeCodexLogEntry } from "@brownie/harness/testing";
import type { Actor } from "@brownie/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOST_RUNNERS_OFF } from "../config.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf } from "../test/helpers.ts";
import { mirrorCodexPrefixes } from "../workspace/bwn-rules.ts";
import { agentDoc, docAt, setAgentDoc } from "./testing/config-agents.ts";

/**
 * Local Codex agents (plan Task 10b, spec §13.1): the registered adapter, the real driver and mapper and the local
 * transport against the fake `codex app-server`, over real Postgres. A human's `runner: this-machine-host` needs the
 * acknowledgement; the agent's key is a link to its state file; a runtime change keeps the same thread.
 */
const HELLO = { emit: { fixture: "main", lines: [40, 51] as [number, number] } };
const fake = createFakeCodex({ scenario: { onTurn: [HELLO] } });

const DOCKER = '"runner":"this-machine-docker"';
const LOCAL = '"runner":"this-machine-host"';
const RUNNER = { docker: "this-machine-docker", local: "this-machine-host" } as const;
/** The issue messages of a refused save (an ApiError 400 `config_invalid`). */
const issuesOf = async (p: Promise<unknown>): Promise<string[]> => {
  const err = (await p.then(
    () => null,
    (e) => e,
  )) as { message: string; extra?: { issues?: { message: string }[] } } | null;
  return err?.extra?.issues?.map((i) => i.message) ?? [];
};
const ACK = "Running Codex on a Host runner needs your explicit acknowledgement.";
const HUMAN_ONLY = "Only a human can run Codex on a Host runner.";
const bot: Actor = { kind: "agent", id: "a1", ref: "a1a1a1a1", handle: "bot" };

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let orRef: string;
beforeAll(async () => {
  t = await makeTestApp({ env: { BROWNIE_CODEX_BIN: fake.bin } });
  const user = await t.signUpUser({ handle: "or" });
  cookie = user.cookie;
  orRef = (await t.sql`select ref from principals where handle = 'or'`)[0]?.ref as string;
});
afterAll(async () => {
  try {
    await t?.close();
  } finally {
    fake.cleanup();
  }
});

const until = async (pred: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};
const seed = async (handle: string, yaml: Record<string, unknown> = {}) => {
  const row = await t.seedAgent({
    handle,
    harness: "codex",
    credentialValue: "sk-test-FAKE",
    yaml,
  });
  return { id: row.id, ref: t.seededRef(handle) };
};
const send = (ref: string, body: string) =>
  t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [ref], body, urgent: false },
  });
const sessionId = async (id: string) =>
  (await t.sql`select session_id from agents where id = ${id}`)[0]?.session_id ?? null;
const rpcs = (method: string) =>
  fake
    .log()
    .filter(
      (e): e is Extract<FakeCodexLogEntry, { kind: "rpc" }> =>
        e.kind === "rpc" && e.method === method,
    );
const statusOf = async (ref: string) =>
  (await t.app.inject({ method: "GET", url: `/api/agents/${ref}`, headers: { cookie } })).json()
    .agent.status;
const stateFile = (ref: string) =>
  path.join(t.brownieHome, "state", "workspaces", ref, "keys", `${ref}.json`);

describe("a local Codex agent", () => {
  test("starts through the local transport; auth.json links to the 0600 state file, emptied at stop on the same inode", async () => {
    const a = await seed("cxl-start");
    const workdir = t.seededWorkdir("cxl-start");
    const hostHome = mkdtempSync(path.join(tmpdir(), "host-home-"));
    mkdirSync(path.join(hostHome, ".agents", "skills", "mine"), { recursive: true });
    writeFileSync(path.join(hostHome, ".agents", "skills", "mine", "SKILL.md"), "mine");
    const was = process.env.HOME;
    process.env.HOME = hostHome;
    try {
      await send(a.ref, "hello");
      await until(async () => (await sessionId(a.id)) !== null);
      await until(async () => (await statusOf(a.ref)) === "idle");
    } finally {
      if (was === undefined) delete process.env.HOME;
      else process.env.HOME = was;
    }
    const auth = path.join(workdir, ".codex-home", "auth.json");
    expect(lstatSync(auth).isSymbolicLink()).toBe(true);
    expect(readlinkSync(auth)).toBe(stateFile(a.ref));
    expect(statSync(stateFile(a.ref)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(auth, "utf8"))).toEqual({
      auth_mode: "apikey",
      OPENAI_API_KEY: "sk-test-FAKE",
    });
    const inode = statSync(stateFile(a.ref)).ino;
    // The same settings as Docker's; the forbidden rules are rendered (here the default none).
    const toml = readFileSync(path.join(workdir, ".codex-home", "config.toml"), "utf8");
    expect(toml).toContain('approval_policy = "never"');
    expect(toml).toContain('sandbox_mode = "danger-full-access"');
    expect(readFileSync(path.join(workdir, ".codex-home", "rules", "brownie.rules"), "utf8")).toBe(
      "",
    );
    // The host user's home is never touched (no scrub).
    expect(readFileSync(path.join(hostHome, ".agents", "skills", "mine", "SKILL.md"), "utf8")).toBe(
      "mine",
    );
    // The key reached Codex only through the file, never its env.
    expect(
      JSON.stringify(
        fake
          .log()
          .filter((e) => e.kind === "start")
          .at(-1),
      ),
    ).not.toContain("sk-test-FAKE");

    await (await runtimeOf(t.app, "cxl-start"))?.stop();
    expect(readFileSync(stateFile(a.ref), "utf8")).toBe("");
    expect(statSync(stateFile(a.ref)).ino).toBe(inode);
  });

  test("a forbidden command from codex.toml is rendered into the rules", async () => {
    const a = await seed("cxl-rules");
    const workdir = t.seededWorkdir("cxl-rules");
    const toml = docAt(t.db, a.ref, "codex.toml");
    await setAgentDoc(toml, 'forbidden_commands = [["git", "push", "--force"]]\n');
    await send(a.ref, "hello");
    await until(async () => (await sessionId(a.id)) !== null);
    // The rule first, then its `bwn run` twins (spec §5.5a), as bare `bwn` and as the absolute path.
    const bwn = path.join(t.brownieHome, "bin", "bwn");
    const pat = (p: string[]) =>
      `prefix_rule(pattern=${JSON.stringify(p).replace(/,/g, ", ")}, decision="forbidden")\n`;
    expect(readFileSync(path.join(workdir, ".codex-home", "rules", "brownie.rules"), "utf8")).toBe(
      mirrorCodexPrefixes([["git", "push", "--force"]], bwn)
        .map(pat)
        .join(""),
    );
  });
});

describe("the acknowledgement (spec §13.1)", () => {
  const create = (handle: string, extra: Record<string, unknown> = {}) =>
    t.app.inject({
      method: "POST",
      url: "/api/agents",
      headers: { cookie },
      payload: {
        harness: "codex",
        handle,
        reportsTo: orRef,
        credential,
        runner: "this-machine-host",
        ...extra,
      },
    });
  let credential: string;
  beforeAll(async () => {
    // A seeded Codex credential: a create through POST /api/credentials would verify the key at api.openai.com.
    await t.seedAgent({ handle: "cred-holder", harness: "codex" });
    credential = (await t.sql`select name from credentials where harness = 'codex' limit 1`)[0]
      ?.name as string;
  });

  test("a human's create as local without it is refused, with it accepted, and it isn't stored", async () => {
    const refused = await create("cx-ack-a");
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain(ACK);
    expect(await t.sql`select 1 from principals where handle = 'cx-ack-a'`).toHaveLength(0);

    const ok = await create("cx-ack-b", { acknowledgedRisk: "codex-local" });
    expect(ok.statusCode).toBe(201);
    const yaml = await agentDoc(docAt(t.db, ok.json().agent.ref, "agent.yaml"));
    expect(yaml).toContain("runner: this-machine-host");
    expect(yaml).not.toMatch(/acknowledged|codex-local/);
  });

  test("a Docker create asks for nothing", async () => {
    const res = await create("cx-ack-docker", { runner: "this-machine-docker" });
    expect(res.statusCode).toBe(201);
  });

  test("a human's change from Docker to local needs it; later edits that keep local don't", async () => {
    const a = await seed("cx-switch", { runner: "this-machine-docker" });
    const files = async () =>
      (
        await t.app.inject({
          method: "GET",
          url: `/api/agents/${a.ref}/config`,
          headers: { cookie },
        })
      ).json().files["agent.yaml"] as { content: string; hash: string };
    const put = async (content: string, hash: string, extra: Record<string, unknown> = {}) =>
      t.app.inject({
        method: "PUT",
        url: `/api/agents/${a.ref}/configure`,
        headers: { cookie },
        payload: { files: { "agent.yaml": { content, baseHash: hash } }, ...extra },
      });
    const f1 = await files();
    const local = f1.content.replace(DOCKER, LOCAL);
    expect(local).not.toBe(f1.content);
    const refused = await put(local, f1.hash);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain(ACK);
    expect(await agentDoc(docAt(t.db, a.ref, "agent.yaml"))).toContain(DOCKER);

    expect((await put(local, f1.hash, { acknowledgedRisk: "codex-local" })).statusCode).toBe(200);
    const stored = await agentDoc(docAt(t.db, a.ref, "agent.yaml"));
    expect(stored).toContain(LOCAL);
    expect(stored).not.toMatch(/acknowledged|codex-local/);

    const f2 = await files();
    expect((await put(f2.content.replace("}", ',"model":"x"}'), f2.hash)).statusCode).toBe(200);
    // Back to Docker never asks.
    const f3 = await files();
    expect((await put(f3.content.replace(LOCAL, DOCKER), f3.hash)).statusCode).toBe(200);
  });

  test("a wrong acknowledgement id is no acknowledgement", async () => {
    const res = await create("cx-ack-wrong", { acknowledgedRisk: "claude-local" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain(ACK);
  });

  test("an agent actor can't create, or change an agent to, local Codex", async () => {
    await expect(
      t.app.agents.create(
        {
          harness: "codex",
          handle: "cx-bot-a",
          reportsTo: orRef,
          credential,
          runner: "this-machine-host",
        },
        bot,
      ),
    ).rejects.toThrow(HUMAN_ONLY);
    const a = await seed("cx-bot-target", { runner: "this-machine-docker" });
    const cur = (await t.app.configs.getConfig(a.ref, SYSTEM)).files["agent.yaml"];
    expect(
      await issuesOf(
        t.app.configs.save(
          a.ref,
          {
            "agent.yaml": {
              content: (cur.content ?? "").replace(DOCKER, LOCAL),
              baseHash: cur.hash,
            },
          },
          bot,
        ),
      ),
    ).toContain(HUMAN_ONLY);
  });

  test("an agent's write to a local Codex agent is refused with the human-only sentence", async () => {
    const a = await seed("cx-bot-local");
    const cur = (await t.app.configs.getConfig(a.ref, SYSTEM)).files["agent.yaml"];
    const content = cur.content?.replace("}", ',"model":"x"}') ?? "";
    expect(
      await issuesOf(
        t.app.configs.save(a.ref, { "agent.yaml": { content, baseHash: cur.hash } }, bot),
      ),
    ).toContain(HUMAN_ONLY);
  });

  test("Host runners turned off on the server are refused with their reason", async () => {
    const off = await makeTestApp({
      env: { BROWNIE_CODEX_BIN: fake.bin, BROWNIE_ALLOW_HOST_RUNNERS: "false" },
    });
    try {
      const who = await off.signUpUser({ handle: "or" });
      const ref = (await off.sql`select ref from principals where handle = 'or'`)[0]?.ref as string;
      await off.seedAgent({ handle: "cred", harness: "codex" });
      const name = (await off.sql`select name from credentials where harness = 'codex'`)[0]?.name;
      const res = await off.app.inject({
        method: "POST",
        url: "/api/agents",
        headers: { cookie: who.cookie },
        payload: {
          harness: "codex",
          handle: "cx-off",
          reportsTo: ref,
          credential: name,
          runner: "this-machine-host",
          acknowledgedRisk: "codex-local",
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(HOST_RUNNERS_OFF);
    } finally {
      await off.close();
    }
  });
});

describe("a runtime change keeps the Codex thread", () => {
  test("Docker to Local and back, by a human, resumes the same thread id", async () => {
    const docker = new FakeDockerClient();
    // The Docker start mounts the Brownie CLI bundle: any file will do for the fake.
    const cli = path.join(mkdtempSync(path.join(tmpdir(), "cli-")), "bwn.js");
    writeFileSync(cli, "//");
    const d = await makeTestApp({
      docker,
      env: {
        BROWNIE_CODEX_BIN: fake.bin,
        BROWNIE_DOCKER_CODEX_BIN: fake.bin,
        BROWNIE_CLI_BUNDLE: cli,
      },
    });
    try {
      docker.images.set(d.config.defaultImage, {
        id: "sha256:img1",
        labels: {
          "io.brownie.claude.version": "2.1.327",
          "io.brownie.codex.version": "0.172.0",
        },
      });
      const who = await d.signUpUser({ handle: "or" });
      const row = await d.seedAgent({
        handle: "cx-rt",
        harness: "codex",
        credentialValue: "sk-test-FAKE",
        yaml: { runner: "this-machine-docker" },
      });
      const ref = d.seededRef("cx-rt");
      const sessionOf = async () =>
        (await d.sql`select session_id from agents where id = ${row.id}`)[0]?.session_id ?? null;
      const idle = async () =>
        (
          await d.app.inject({
            method: "GET",
            url: `/api/agents/${ref}`,
            headers: { cookie: who.cookie },
          })
        ).json().agent.status === "idle";
      const say = (body: string) =>
        d.app.inject({
          method: "POST",
          url: "/api/messages",
          headers: { cookie: who.cookie },
          payload: { to: [ref], body, urgent: false },
        });
      const switchTo = async (to: "docker" | "local") => {
        const cur = (
          await d.app.inject({
            method: "GET",
            url: `/api/agents/${ref}/config`,
            headers: { cookie: who.cookie },
          })
        ).json().files["agent.yaml"] as { content: string; hash: string };
        const from = to === "local" ? "docker" : "local";
        const res = await d.app.inject({
          method: "PUT",
          url: `/api/agents/${ref}/configure`,
          headers: { cookie: who.cookie },
          payload: {
            files: {
              "agent.yaml": {
                content: cur.content.replace(
                  `"runner":"${RUNNER[from]}"`,
                  `"runner":"${RUNNER[to]}"`,
                ),
                baseHash: cur.hash,
              },
            },
            ...(to === "local" ? { acknowledgedRisk: "codex-local" } : {}),
          },
        });
        expect(res.statusCode).toBe(200);
      };
      const resumes = () => rpcs("thread/resume").length;

      await say("one");
      await until(async () => (await sessionOf()) !== null, 15_000);
      await until(idle, 15_000);
      const thread = await sessionOf();
      const execs = () => docker.ops().filter((o) => o === "execStream").length;
      expect(execs()).toBeGreaterThan(0);
      const dockerEnvHome = path.join(d.seededWorkdir("cx-rt"), ".codex-home");
      // Docker: a link to this process's file through the keys/ folder's mount; local: to that file on the host.
      const linkOf = (to: "local" | "docker") =>
        to === "docker"
          ? path.join(d.seededWorkdir("cx-rt"), ".bwn-keys", `${ref}.json`)
          : path.join(d.brownieHome, "state", "workspaces", ref, "keys", `${ref}.json`);
      expect(readlinkSync(path.join(dockerEnvHome, "auth.json"))).toBe(linkOf("docker"));

      for (const to of ["local", "docker"] as const) {
        await (await runtimeOf(d.app, "cx-rt"))?.stop();
        await switchTo(to);
        const before = resumes();
        const execsBefore = execs();
        await say(`again ${to}`);
        await until(() => resumes() > before, 15_000);
        expect(rpcs("thread/resume").at(-1)?.params).toMatchObject({ threadId: thread });
        await until(idle, 15_000);
        expect(await sessionOf()).toBe(thread);
        // The Docker leg ran in a new container exec; the local leg ran no new one.
        if (to === "docker") expect(execs()).toBeGreaterThan(execsBefore);
        else expect(execs()).toBe(execsBefore);
        // The same workspace and CODEX_HOME under both runtimes; auth.json links to the runtime's view of the key.
        const auth = path.join(dockerEnvHome, "auth.json");
        expect(readlinkSync(auth)).toBe(linkOf(to));
      }
    } finally {
      docker.killAll();
      await d.close();
    }
  }, 60_000);
});
