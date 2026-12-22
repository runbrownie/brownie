import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import { createFakeCodex } from "@brownie/harness/testing";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt, setAgentDoc } from "../agents/testing/config-agents.ts";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { callTool, mcpCall } from "../mcp/testing/mcp-client.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { agentRefOf, agentRowOf, makeTestApp, runtimeOf } from "../test/helpers.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { grantedNames } from "../test/secrets-line.ts";
import { agentConfigDir, agentWorkdir } from "../workspace/paths.ts";

/** The secret names a process's instructions name (its Claude config dir's CLAUDE.md): none is `[]`. */
const namedIn = (p: FakeProcess): string[] => {
  const md = readFileSync(path.join(p.spec.env.CLAUDE_CONFIG_DIR ?? "", "CLAUDE.md"), "utf8");
  expect(md).not.toContain("Environment variables provided to you");
  return grantedNames(md) ?? [];
};

let t: Awaited<ReturnType<typeof makeTestApp>> | undefined;
/** Temp dirs the cross-harness helpers make; removed after each test. */
const tmpDirs: string[] = [];
const tmpDir = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
afterEach(async () => {
  await t?.close();
  t = undefined;
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An envelope sender is a mention; the scenario reads its handle. */
const handleOf = (from: string) => from.replace(/^<@[0-9a-z]{8}\|(.+)>$/, "@$1");
const writeProfile = (app: { db: Db; brownieHome: string }, name: string, extraYaml = "") =>
  writeProfileFiles(app.db, app.brownieHome, name, {
    "profile.yaml": `description: The ${name}.\nharness: claude\nrunner: this-machine-host\n${extraYaml}`,
    "AGENTS.md": `# ${name}\n`,
  });
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );

test("S7 scenario: a lead spawns a pair, they collaborate, it terminates them and spawns a developer", async () => {
  const driver = new FakeDriver();
  t = await makeTestApp({
    harnesses: { claude: { driver } },
  });
  const h = t;
  await seedTestUser(h.db, "or");
  const url = `http://127.0.0.1:${h.app.agentListener.port}`;

  // The project is a real git repo with one commit.
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-scn-")));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "# app\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  await h.app.projects.create({ name: "app", hostPath: repo }, SYSTEM, A_HUMAN);

  for (const n of ["lead", "tech-lead", "proxy-reviewer", "developer"]) await writeProfile(h, n);
  await h.app.profiles.scan();
  const credentialId = randomUUID();
  await h.db.insert(schema.credentials).values({
    id: credentialId,
    name: "scn-cred",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: h.app.vault.seal("test-token", `credentials:${credentialId}`),
  });
  await h.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      displayName: "Lead",
      description: "",
      reportsTo: "or",
      credential: "scn-cred",
      projects: ["app"],
      maySpawn: ["tech-lead", "proxy-reviewer", "developer"],
    },
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
  );
  const lead = await agentRowOf(h.app, "lead");
  if (!lead) throw new Error("no lead");

  const procOf = (handle: string) => {
    const p = driver.startsOf(handle).at(-1);
    if (!p) throw new Error(`${handle} not started`);
    return p;
  };
  const tokenOf = (handle: string) => procOf(handle).spec.env.BROWNIE_AGENT_TOKEN as string;
  const settle = async (handle: string) => void (await (await runtimeOf(h.app, handle))?.settled());
  const call = async (handle: string, name: string, args: object) => {
    const r = await callTool(url, tokenOf(handle), name, args);
    return { isError: r.isError ?? false, out: JSON.parse(r.content[0]?.text ?? "null") };
  };
  /** The agent's part: opens its turn, says `text`; `endTurn` closes it. */
  const open = (p: FakeProcess, sessionId: string) => p.emit(ev.session(sessionId), ev.turn());
  const close = async (handle: string, p: FakeProcess, text?: string) => {
    if (text) p.emit(ev.text(text));
    p.emit(ev.usage(), ev.end());
    await settle(handle);
  };
  /** A batch Brownie wrote starts a turn when the process says so, and the turn ends. */
  const turn = async (handle: string, p: FakeProcess, text?: string) => {
    p.emit(ev.turn());
    await close(handle, p, text);
  };
  const batches = async (handle: string) => {
    const row = await agentRowOf(h.app, handle);
    return (await h.app.store.after(row?.id ?? "", 0, 1000)).flatMap((e) =>
      e.event.type === "message_in" ? [e.event.messages] : [],
    );
  };
  const rows = async (handle: string, kind: string) => {
    const row = await agentRowOf(h.app, handle);
    return h.db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.toId, row?.id ?? ""))
      .then((r) => r.filter((m) => m.kind === kind));
  };

  // 1. The human starts the lead; it spawns the pair and names each in the other's brief.
  const { cookie } = await h.signUpUser();
  const sent = await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [await agentRefOf(h.app, "lead")], body: "start" },
  });
  expect(sent.statusCode).toBeLessThan(300);
  const leadProc = procOf("lead");
  open(leadProc, "sess-lead");

  const tl = await call("lead", "spawn_agent", {
    profile: "tech-lead",
    suffix: "t1",
    description: "Plans the work",
    prompt: "Plan the change and agree it with @proxy-reviewer-r1.",
  });
  const rv = await call("lead", "spawn_agent", {
    profile: "proxy-reviewer",
    suffix: "r1",
    description: "Reviews the plan",
    prompt: "Review @tech-lead-t1's plan.",
  });
  expect(tl).toMatchObject({
    isError: false,
    out: { handle: expect.stringMatching(/^tech-lead-t1-/) },
  });
  expect(rv).toMatchObject({
    isError: false,
    out: { handle: expect.stringMatching(/^proxy-reviewer-r1-/) },
  });
  // Spawned handles end in a random suffix: the scenario uses the returned ones.
  const TL: string = tl.out.handle;
  const RV: string = rv.out.handle;
  // The first child hears (held) of the second joining; the second finds the first already there.
  const joined = async (handle: string, about: string) => {
    const subject = await agentRowOf(h.app, about);
    return (await rows(handle, "peer_joined")).filter((m) => m.subjectAgentId === subject?.id);
  };
  expect(await joined(TL, RV)).toHaveLength(1);
  expect(await joined(RV, TL)).toHaveLength(0);
  await close("lead", leadProc, "Spawned the pair.");

  // 2. The tech lead (woken by its brief) messages the reviewer, who wakes and replies; the plan lands in the repo.
  await settle(TL);
  await settle(RV);
  const tlProc = procOf(TL);
  const rvProc = procOf(RV);
  expect(tlProc.sent.flat().some((m) => m.kind === "message" && handleOf(m.from) === "@lead")).toBe(
    true,
  );
  open(tlProc, "sess-tl");
  open(rvProc, "sess-rv");
  const ask = await call(TL, "send_message", {
    to: [RV],
    body: "Is plan.md the right scope?",
  });
  expect(ask.isError).toBe(false);
  await close(RV, rvProc); // the message waits for the turn boundary, then wakes it
  expect(
    rvProc.sent.flat().some((m) => m.kind === "message" && handleOf(m.from) === `@${TL}`),
  ).toBe(true);
  open(rvProc, "sess-rv");
  const reply = await call(RV, "send_message", {
    to: [TL],
    body: "Yes, ship it.",
  });
  expect(reply.isError).toBe(false);
  await close(RV, rvProc, "Approved the plan.");

  writeFileSync(path.join(repo, "plan.md"), "# Plan\n");
  await close(TL, tlProc, "Plan written to plan.md");
  expect(
    tlProc.sent.flat().some((m) => m.kind === "message" && handleOf(m.from) === `@${RV}`),
  ).toBe(true);

  // 3. The lead's next turns follow the reviewer's and the tech lead's work; neither one's text reaches it.
  await settle("lead");
  await turn("lead", leadProc, "Reviewer is happy.");
  await turn("lead", leadProc, "Plan is in.");

  // 4. The lead terminates both and spawns the developer.
  leadProc.emit(ev.turn());
  for (const handle of [TL, RV]) {
    expect(await call("lead", "terminate_agent", { target: handle })).toMatchObject({
      isError: false,
      out: { handle, status: "terminated" },
    });
    const row = await agentRowOf(h.app, handle);
    expect(row?.terminatedAt).toBeInstanceOf(Date);
    // Local: no container to remove.
    expect(await agentDoc(docAt(h.db, row?.ref ?? "", "agent.yaml"))).toContain(
      "harness: claude\nrunner: this-machine-host",
    );
    await settle(handle);
    expect(procOf(handle).stopped).toBe(true);
  }
  const dev = await call("lead", "spawn_agent", {
    profile: "developer",
    suffix: "d1",
    description: "Implements the plan",
    prompt: "Implement plan.md",
  });
  expect(dev).toMatchObject({
    isError: false,
    out: { handle: expect.stringMatching(/^developer-d1-/) },
  });
  const DEV: string = dev.out.handle;
  await close("lead", leadProc);

  // 5. The developer works on its own worktree of the repo (the test stands in for its Bash tool).
  await settle(DEV);
  const devProc = procOf(DEV);
  expect(
    devProc.sent
      .flat()
      .some((m) => handleOf(m.from) === "@lead" && m.body.includes("Implement plan.md")),
  ).toBe(true);
  open(devProc, "sess-dev");
  const wt = path.join(repo, ".worktrees", `${DEV}-impl`);
  git(repo, "worktree", "add", wt, "-b", "impl");
  writeFileSync(path.join(wt, "feature.txt"), "done\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", "implement plan");
  await close(DEV, devProc, "Committed on impl");
  await settle("lead");
  await turn("lead", leadProc); // the developer's update opened a turn

  // 6. The result is in git, and the lead's own terminations left no peer_left behind.
  expect(existsSync(path.join(wt, "feature.txt"))).toBe(true);
  expect(git(repo, "log", "impl", "--oneline")).toContain("implement plan");
  await settle("lead");
  expect(await rows("lead", "peer_left")).toEqual([]);
  expect((await batches("lead")).flat().filter((m) => m.kind === "peer_left")).toEqual([]);

  const peers = await call(DEV, "list_peers", {});
  expect(
    peers.out.peers
      .filter((p: { kind: string }) => p.kind === "agent")
      .map((p: { handle: string; relation: string }) => [p.handle, p.relation]),
  ).toEqual([["@lead", "manager"]]);
});

test("spawn grants kit and default secrets and lists the profile's kits: the child is told of them by name, the spawner of none", async () => {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const h = t;
  await seedTestUser(h.db, "or");
  const url = `http://127.0.0.1:${h.app.agentListener.port}`;
  const FIGMA = "fake-figma-bot-value";
  const secretId = randomUUID();
  await h.db.insert(schema.secrets).values({
    id: secretId,
    key: "figma-bot-token",
    displayName: "Figma bot",
    valueEnc: h.app.vault.seal(FIGMA, `secrets:${secretId}`),
  });
  await writeProfile(h, "cto");
  const other = randomUUID();
  await h.db.insert(schema.secrets).values({
    id: other,
    key: "kit-key",
    displayName: "Kit key",
    valueEnc: h.app.vault.seal("kit-value", `secrets:${other}`),
  });
  await writeKitFiles(h.db, h.brownieHome, "design", {
    "kit.yaml": "description: Design.\nsecrets:\n  KIT_TOKEN: kit-key\n",
    "skills/figma/SKILL.md": "---\nname: figma\ndescription: Figma.\n---\n",
  });
  await writeProfile(h, "designer", "kits: [design]\nsecrets:\n  FIGMA_TOKEN: figma-bot-token\n");
  await h.app.profiles.scan();
  const credentialId = randomUUID();
  await h.db.insert(schema.credentials).values({
    id: credentialId,
    name: "fig-cred",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: h.app.vault.seal("test-token", `credentials:${credentialId}`),
  });
  await h.app.agents.create(
    {
      profile: "cto",
      handle: "cto",
      displayName: "CTO",
      description: "",
      reportsTo: "or",
      credential: "fig-cred",
      projects: [],
      maySpawn: ["designer"],
    },
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
  );
  const { cookie } = await h.signUpUser();
  await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [await agentRefOf(h.app, "cto")], body: "start" },
  });
  const ctoProc = driver.startsOf("cto").at(-1);
  if (!ctoProc) throw new Error("cto not started");
  const listed = await mcpCall(
    url,
    ctoProc.spec.env.BROWNIE_AGENT_TOKEN as string,
    "tools/list",
    {},
  );
  const spawnTool = (listed.json.result.tools as { name: string; description: string }[]).find(
    (x) => x.name === "spawn_agent",
  );
  expect(spawnTool?.description).toContain(
    "- designer (Claude Code): The designer. Skills: figma. Kits: design",
  );
  expect(spawnTool?.description).not.toContain("KIT_TOKEN");
  const r = await callTool(url, ctoProc.spec.env.BROWNIE_AGENT_TOKEN as string, "spawn_agent", {
    profile: "designer",
    suffix: "d1",
    description: "Designs",
    prompt: "Design it",
  });
  const out = JSON.parse(r.content[0]?.text ?? "null");
  expect(r.isError ?? false).toBe(false);
  await (await runtimeOf(h.app, out.handle))?.settled();
  const child = driver.startsOf(out.handle).at(-1);
  if (!child) throw new Error("child not started");
  // Secret values never reach a process env: the child is told the names, and fetches the values through `bwn run`.
  expect(Object.values(child.spec.env)).not.toContain(FIGMA);
  expect(Object.values(child.spec.env)).not.toContain("kit-value");
  expect(namedIn(child)).toEqual(expect.arrayContaining(["FIGMA_TOKEN", "KIT_TOKEN"]));
  expect(namedIn(ctoProc)).toEqual([]);
});

// ---------- kits (T-4 PR 4 done-whens 3 and 4): the real KitIndex, resolver, spawn service and start ----------

const writeKit = (app: { db: Db; brownieHome: string }, name: string, yaml: string) =>
  writeKitFiles(app.db, app.brownieHome, name, { "kit.yaml": yaml });
const seedSecret = async (h: NonNullable<typeof t>, key: string, value: string) => {
  const id = randomUUID();
  await h.db.insert(schema.secrets).values({
    id,
    key,
    displayName: key,
    valueEnc: h.app.vault.seal(value, `secrets:${id}`),
  });
};
/** A CTO that may spawn `designer`, started by a human message; the test spawns through its MCP token. */
const startCto = async (h: NonNullable<typeof t>, driver: FakeDriver, projects: string[]) => {
  await h.app.profiles.scan();
  const credentialId = randomUUID();
  await h.db.insert(schema.credentials).values({
    id: credentialId,
    name: "cto-cred",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: h.app.vault.seal("test-token", `credentials:${credentialId}`),
  });
  await h.app.agents.create(
    {
      profile: "cto",
      handle: "cto",
      displayName: "CTO",
      description: "",
      reportsTo: "or",
      credential: "cto-cred",
      projects,
      maySpawn: ["designer"],
    },
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
  );
  const { cookie } = await h.signUpUser();
  await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [await agentRefOf(h.app, "cto")], body: "start" },
  });
  const cto = driver.startsOf("cto").at(-1);
  if (!cto) throw new Error("cto not started");
  return cto;
};
const spawnDesigner = async (h: NonNullable<typeof t>, driver: FakeDriver, cto: FakeProcess) => {
  const r = await callTool(
    `http://127.0.0.1:${h.app.agentListener.port}`,
    cto.spec.env.BROWNIE_AGENT_TOKEN as string,
    "spawn_agent",
    { profile: "designer", suffix: "d1", description: "Designs", prompt: "Design it" },
  );
  expect(r.isError ?? false).toBe(false);
  const out = JSON.parse(r.content[0]?.text ?? "null") as { handle: string; note?: string };
  await (await runtimeOf(h.app, out.handle))?.settled();
  const child = driver.startsOf(out.handle).at(-1);
  if (!child) throw new Error("child not started");
  return { out, child };
};

test("designer is told of FIGMA_TOKEN: the kit design maps it, the CTO has none in its chain; a default kit secret is named to both, no value in either env", async () => {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const h = t;
  await seedTestUser(h.db, "or");
  const FIGMA = "fake-figma-kit-value-d3w";
  const EVERYONE = "fake-default-kit-value-e5r";
  await seedSecret(h, "figma-bot-token", FIGMA);
  await seedSecret(h, "everyone-key", EVERYONE);
  await writeKit(
    h,
    "default",
    "description: Every agent.\nsecrets:\n  EVERYONE_TOKEN: everyone-key\n",
  );
  await writeKit(h, "design", "description: Design.\nsecrets:\n  FIGMA_TOKEN: figma-bot-token\n");
  await writeProfile(h, "cto");
  // The profile carries the kit; FIGMA_TOKEN is the kit's, not the profile's own.
  await writeProfile(h, "designer", "kits: [design]\n");
  const cto = await startCto(h, driver, []);
  const { child } = await spawnDesigner(h, driver, cto);

  for (const p of [child, cto]) {
    expect(Object.values(p.spec.env).includes(FIGMA)).toBe(false);
    expect(Object.values(p.spec.env).includes(EVERYONE)).toBe(false);
  }
  expect([...namedIn(child)].sort()).toEqual(["EVERYONE_TOKEN", "FIGMA_TOKEN"]);
  expect(namedIn(cto)).toEqual(["EVERYONE_TOKEN"]);
});

test("kit projects stay with the spawner: kit design lists acme-web; the CTO holds acme-api only; the child gets acme-api, and the note names acme-web", async () => {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const h = t;
  await seedTestUser(h.db, "or");
  // A kit may list only projects that exist.
  for (const name of ["acme-web", "acme-api"])
    await h.app.projects.create(
      {
        name,
        hostPath: realpathSync(mkdtempSync(path.join(tmpdir(), `bwn-${name}-`))),
      },
      SYSTEM,
      A_HUMAN,
    );
  await writeKit(h, "design", "description: Design.\nprojects: [acme-web]\n");
  await writeProfile(h, "cto");
  await writeProfile(h, "designer", "kits: [design]\n");
  const cto = await startCto(h, driver, ["acme-api"]);
  const { out, child } = await spawnDesigner(h, driver, cto);

  expect(out.note).toBe("Not passed on, because you don't hold them: projects acme-web.");
  const childRow = await agentRowOf(h.app, out.handle);
  if (!childRow) throw new Error("no child row");
  expect(child.spec.ref).toBe(childRow.ref);
  // The child's workdir links the projects it was granted: the spawner's only.
  expect(readdirSync(path.join(agentWorkdir(h.brownieHome, childRow.ref), "projects"))).toEqual([
    "acme-api",
  ]);
  const ctoRow = await agentRowOf(h.app, "cto");
  expect(
    readdirSync(path.join(agentWorkdir(h.brownieHome, ctoRow?.ref ?? ""), "projects")),
  ).toEqual(["acme-api"]);
});

const cliBundle = () => {
  const file = path.join(tmpDir("bwn-cli-"), "cli.js");
  writeFileSync(file, "");
  return file;
};

/**
 * A lead on `leadHarness` (running, credentialed, holding project `app`) that may spawn `cross`, a profile of the other
 * harness with its own credential; both harnesses run on fake drivers. `spawn` is the lead's own `spawn_agent` call.
 */
async function crossSetup(
  leadHarness: "claude" | "codex",
  profileYaml: string,
  /** The lead's runner, which its child runs on whatever the profile names; the profile names the same. */
  runner = "this-machine-host",
) {
  const childHarness = leadHarness === "claude" ? "codex" : "claude";
  const drivers = { claude: new FakeDriver(), codex: new FakeDriver() };
  const docker = new FakeDockerClient();
  t = await makeTestApp({
    // The binary only has to answer the install probe: the drivers are fakes.
    env: {
      BROWNIE_CODEX_BIN: createFakeCodex({ scenario: { onTurn: [] }, dir: tmpDir("fake-codex-") })
        .bin,
      // A Docker child mounts the CLI bundle: a file is enough for the start's check.
      BROWNIE_CLI_BUNDLE: cliBundle(),
    },
    harnesses: { claude: { driver: drivers.claude }, codex: { driver: drivers.codex } },
    // A Docker child must not reach the host's daemon.
    docker,
  });
  const h = t;
  await seedTestUser(h.db, "or");
  const url = `http://127.0.0.1:${h.app.agentListener.port}`;
  const repo = realpathSync(tmpDir("bwn-xh-"));
  await h.app.projects.create({ name: "app", hostPath: repo }, SYSTEM, A_HUMAN);
  const seedCredential = async (name: string, harness: "claude" | "codex") => {
    const id = randomUUID();
    await h.db.insert(schema.credentials).values({
      id,
      name,
      harness,
      kind: harness === "claude" ? "oauth_token" : "api_key",
      valueEnc: h.app.vault.seal("test-value", `credentials:${id}`),
    });
  };
  await seedCredential("lead-cred", leadHarness);
  await seedCredential("child-cred", childHarness);
  await writeProfileFiles(h.db, h.brownieHome, "lead", {
    "profile.yaml": `description: The lead.\nharness: ${leadHarness}\nrunner: ${runner}\n`,
    "AGENTS.md": "# lead\n",
  });
  await writeProfileFiles(h.db, h.brownieHome, "cross", {
    "profile.yaml": `description: The cross.\nharness: ${childHarness}\nrunner: ${runner}\ncredential: child-cred\n${profileYaml}`,
    "AGENTS.md": "# cross\n",
  });
  return { h, url, drivers, childHarness };
}

async function startLead(
  s: Awaited<ReturnType<typeof crossSetup>>,
  leadHarness: "claude" | "codex",
) {
  const { h, url, drivers } = s;
  await h.app.profiles.scan();
  await h.app.agents.create(
    {
      profile: "lead",
      handle: "lead",
      displayName: "Lead",
      description: "",
      reportsTo: "or",
      credential: "lead-cred",
      projects: ["app"],
      maySpawn: ["cross"],
      // A local Codex lead is the human's risk to take (spec §13.1).
      ...(leadHarness === "codex" ? { acknowledgedRisk: "codex-local" } : {}),
    },
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
  );
  const { cookie } = await h.signUpUser();
  const sent = await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [await agentRefOf(h.app, "lead")], body: "start" },
  });
  expect(sent.statusCode).toBeLessThan(300);
  // A Docker lead starts once its container is up: wait for the start.
  const proc = await vi.waitFor(() => {
    const p = drivers[leadHarness].startsOf("lead").at(-1);
    if (!p) throw new Error("lead not started");
    return p;
  });
  proc.emit(ev.session("sess-lead"), ev.turn());
  const token = proc.spec.env.BROWNIE_AGENT_TOKEN as string;
  const spawn = async () => {
    const r = await callTool(url, token, "spawn_agent", {
      profile: "cross",
      suffix: "x",
      description: "Crosses",
      prompt: "Say hello.",
    });
    return { isError: r.isError ?? false, out: JSON.parse(r.content[0]?.text ?? "null") };
  };
  return { proc, spawn };
}

const listTree = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name));

test("a Claude Code lead spawns a Codex profile and the child runs on Codex with its profile's permissions", async () => {
  const s = await crossSetup("claude", "", "this-machine-docker");
  const { h, drivers } = s;
  await writeProfileFiles(h.db, h.brownieHome, "cross", {
    "codex.toml": 'forbidden_commands = [["git", "push"], ["rm", "-rf"]]\n',
  });
  const { spawn } = await startLead(s, "claude");
  const LEAD_DENY = "Bash(lead-only-deny:*)";
  const leadRow = await agentRowOf(h.app, "lead");
  await setAgentDoc(
    docAt(h.db, leadRow?.ref ?? "", "settings.json"),
    JSON.stringify({ permissions: { deny: [LEAD_DENY] } }),
  );

  const r = await spawn();
  expect(r).toMatchObject({ isError: false, out: { handle: expect.stringMatching(/^cross-x-/) } });
  const child: string = r.out.handle;
  const childRow = await agentRowOf(h.app, child);
  const childRuntime = await runtimeOf(h.app, child);
  await childRuntime?.settled();

  // The child was started by the Codex driver, not the Claude one.
  const childProc = drivers.codex.startsOf(child).at(-1);
  if (!childProc) throw new Error("child not started by the codex driver");
  expect(drivers.claude.startsOf(child)).toEqual([]);
  const workdir = agentWorkdir(h.brownieHome, childRow?.ref ?? "");
  expect(childProc.spec.env.CODEX_HOME).toBe(path.join(workdir, ".codex-home"));
  expect(existsSync(path.join(workdir, ".codex-home", "config.toml"))).toBe(true);
  // Each forbidden prefix also gets its `bwn run` twins (bare and absolute bwn, with and without `--`).
  // The child runs in Docker, where bwn lives under /opt/brownie/bin.
  const bwn = "/opt/brownie/bin/bwn";
  const rule = (...p: string[]) =>
    `prefix_rule(pattern=[${p.map((x) => JSON.stringify(x)).join(", ")}], decision="forbidden")\n`;
  const twins = (...p: string[]) =>
    rule(...p) +
    rule("bwn", "run", ...p) +
    rule("bwn", "run", "--", ...p) +
    rule(bwn, "run", ...p) +
    rule(bwn, "run", "--", ...p);
  expect(readFileSync(path.join(workdir, ".codex-home", "rules", "brownie.rules"), "utf8")).toBe(
    twins("git", "push") + twins("rm", "-rf"),
  );
  // The lead's deny rule is nowhere in the child's workspace or config.
  for (const root of [workdir, agentConfigDir(h.brownieHome, childRow?.ref ?? "")])
    for (const f of listTree(root))
      expect(readFileSync(f).toString("latin1"), f).not.toContain("lead-only-deny");
  for (const [f, d] of Object.entries(await h.app.configStore.read(childRow?.ref ?? "")))
    expect(d.content ?? "", f).not.toContain("lead-only-deny");
  // The child's grants are the lead's.
  expect(readdirSync(path.join(workdir, "projects"))).toEqual(["app"]);

  // The child answers its brief; the answer reaches the lead.
  childProc.emit(ev.session("sess-child"), ev.turn(), ev.text("Hello from Codex."));
  childProc.emit(ev.usage(), ev.end());
  await childRuntime?.settled();
  await (await runtimeOf(h.app, "lead"))?.settled();
});

test("a Codex lead spawns a Claude Code profile in bypass and the child runs bypass", async () => {
  const s = await crossSetup("codex", "permission_mode: bypass\n", "this-machine-docker");
  const { h, drivers } = s;
  await writeProfileFiles(h.db, h.brownieHome, "cross", {
    "settings.json": JSON.stringify({ permissions: { deny: ["WebFetch"] } }),
  });
  const { spawn } = await startLead(s, "codex");
  // A deny-style rule on the lead's Codex side: it must not reach the Claude child.
  const leadRow = await agentRowOf(h.app, "lead");
  const leadWorkdir = agentWorkdir(h.brownieHome, leadRow?.ref ?? "");
  mkdirSync(path.join(leadWorkdir, ".codex-home", "rules"), { recursive: true });
  writeFileSync(
    path.join(leadWorkdir, ".codex-home", "rules", "brownie.rules"),
    'prefix_rule(pattern=["lead-only-deny"], decision="forbidden")\n',
  );
  const r = await spawn();
  expect(r).toMatchObject({ isError: false, out: { handle: expect.stringMatching(/^cross-x-/) } });
  const child: string = r.out.handle;
  const childRow = await agentRowOf(h.app, child);
  await (await runtimeOf(h.app, child))?.settled();
  // The Docker child started on the Claude driver, not the Codex one.
  expect(drivers.claude.startsOf(child)).not.toEqual([]);
  expect(drivers.codex.startsOf(child)).toEqual([]);
  expect(parse(await agentDoc(docAt(h.db, childRow?.ref ?? "", "agent.yaml")))).toMatchObject({
    harness: "claude",
    runner: "this-machine-docker",
    credential: "child-cred",
  });
  const childWorkdir = agentWorkdir(h.brownieHome, childRow?.ref ?? "");
  const settings = JSON.parse(
    readFileSync(path.join(childWorkdir, ".claude-config", "settings.json"), "utf8"),
  );
  expect(settings.permissions.defaultMode).toBe("bypassPermissions");
  // The profile's rule, then Brownie's own built-in tool denies: nothing from the lead.
  expect(settings.permissions.deny).toEqual(["WebFetch", "SendMessage", "ListAgents"]);
  for (const root of [childWorkdir, agentConfigDir(h.brownieHome, childRow?.ref ?? "")])
    for (const f of listTree(root))
      expect(readFileSync(f).toString("latin1"), f).not.toContain("lead-only-deny");
  for (const [f, d] of Object.entries(await h.app.configStore.read(childRow?.ref ?? "")))
    expect(d.content ?? "", f).not.toContain("lead-only-deny");
});

test("a cross-harness child gets its spawner's projects, not its profile's kit's", async () => {
  const s = await crossSetup("claude", "kits: [extra]\n", "this-machine-docker");
  const { h } = s;
  await h.app.projects.create(
    { name: "other", hostPath: realpathSync(tmpDir("bwn-xh-")) },
    SYSTEM,
    A_HUMAN,
  );
  await writeKit(h, "extra", "description: Extra.\nprojects: [other]\n");
  const { spawn } = await startLead(s, "claude");
  const r = await spawn();
  expect(r.isError).toBe(false);
  const childRow = await agentRowOf(h.app, r.out.handle);
  await (await runtimeOf(h.app, r.out.handle))?.settled();
  expect(
    readdirSync(path.join(agentWorkdir(h.brownieHome, childRow?.ref ?? ""), "projects")),
  ).toEqual(["app"]);
});
