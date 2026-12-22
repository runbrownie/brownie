import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { agentDoc, docAt, setAgentDoc } from "../../agents/testing/config-agents.ts";
import { ev, FakeDriver } from "../../agents/testing/fake-driver.ts";
import { sendAs } from "../../agents/testing/runtime-harness.ts";
import {
  chiefBuiltInAccess,
  LOCAL_HAS_DOCKER,
  NO_HUMAN_UP,
  NO_SYSBOX,
  SPAWNED_ACCESS,
  TOO_MANY_OPEN,
} from "../../forms/form-service.ts";
import { FakeDockerClient } from "../../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf, signUp, TEST_ORIGIN } from "../../test/helpers.ts";
import { callTool } from "../testing/mcp-client.ts";

// Spec §4, §5.2: request_access(capability, reason), the access request row, its Inbox item, and the refusals.
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let driver: FakeDriver;
let docker: FakeDockerClient;
let url: string;
let sam: Awaited<ReturnType<typeof signUp>>;
let or: Awaited<ReturnType<typeof signUp>>;
const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
const tok: Record<string, string> = {};

const ASKED = (id: string) =>
  `Asked Sam to turn on the Browser for you (request ${id}). If they approve, you restart with it on and get a notice; you can keep working.`;
const ALREADY_ON = "Your browser is already on.";
const LATE_ON = `${ALREADY_ON} It applies at your next restart, when you're idle.`;
const ROOTLESS =
  "The built-in browser can't run on This machine (Host): its Docker is rootless. Ask a human.";
const ASKED_DOCKER = (id: string) =>
  `Asked Sam to turn on Docker inside for you (request ${id}). If they approve, you restart with it on and get a notice; you can keep working.`;
const DOCKER_ON = "Docker inside is already on.";
/** Sysbox listed by the daemon: the runtime `sysbox-runc` among the stock `runc`. */
const SYSBOX_PRESENT = ["runc", "sysbox-runc"];

beforeEach(async () => {
  driver = new FakeDriver();
  docker = new FakeDockerClient();
  h = await makeTestApp({ harnesses: { claude: { driver } }, docker });
  url = `http://127.0.0.1:${h.app.agentListener.port}`;
  or = await signUp(h.app, { handle: "or", name: "Or Levi" });
  sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  // a, on, late, spawned, orphan → lead → Sam (the first human up).
  const seed = async (handle: string, reportsTo: string, yaml?: Record<string, unknown>) => {
    const r = await h.seedAgent({ handle, reportsTo, ...(yaml ? { yaml } : {}) });
    ids[handle] = r.id;
    refs[handle] = r.ref;
    tok[handle] = h.app.agentTokens.mint(r.id).token;
  };
  await seed("lead", sam.user.id);
  await seed("a", ids.lead as string);
  await seed("on", ids.lead as string, { browser: { enabled: true } });
  await seed("late", ids.lead as string);
  await seed("spawned", ids.lead as string);
  await seed("orphan", sam.user.id);
  await seed("chief", sam.user.id);
  // A Chief of Staff whose two settings are already on: the built-in line still comes first (spec §4 order).
  await seed("chiefon", ids.lead as string, {
    browser: { enabled: true },
    docker: { enabled: true },
  });
  // Seeded agents run locally by default; these two run in Docker.
  await seed("dock", ids.lead as string, { runner: "this-machine-docker" });
  await seed("dockon", ids.lead as string, {
    runner: "this-machine-docker",
    docker: { enabled: true },
  });
  await h.sql`update agents set chief_of_staff = true where id in (${ids.chief as string}, ${ids.chiefon as string})`;
  await h.db
    .update(schema.agents)
    .set({ kind: "ephemeral" })
    .where(eq(schema.agents.id, ids.spawned as string));
});
afterEach(async () => h.close());

const ask = async (
  who = "a",
  reason = "Log in   to the   dashboard",
  capability: "browser" | "docker" = "browser",
) => {
  const r = await callTool(url, tok[who] as string, "request_access", {
    capability,
    reason,
  });
  return { err: r.isError === true, text: r.content[0]?.text ?? "" };
};
const rows = (who = "a") =>
  h.sql<
    {
      id: string;
      user_id: string;
      kind: string;
      capability: string | null;
      title: string | null;
      reason: string;
      fields: unknown[];
      state: string;
      message_id: string | null;
    }[]
  >`select id, user_id, kind, capability, title, reason, fields, state, message_id from form_requests
      where agent_id = ${ids[who] as string} order by created_at, id`;

test("stores one open access request addressed to the first human up, and its Inbox item", async () => {
  const r = await ask();
  const [row, ...more] = await rows();
  expect(more).toEqual([]);
  expect(r).toEqual({ err: false, text: ASKED(row?.id as string) });
  expect(row).toMatchObject({
    user_id: sam.user.id,
    kind: "access",
    capability: "browser",
    title: null,
    reason: "Log in to the dashboard",
    fields: [],
    state: "open",
  });
  const [item] = await h.sql<
    { body: string; notice: string; form_request_id: string; to_id: string }[]
  >`
    select m.body, m.notice, m.form_request_id, i.user_id as to_id from messages m
      join inbox_items i on i.message_id = m.id where m.form_request_id = ${row?.id as string}`;
  expect(item).toEqual({
    body: `<@${refs.a}> asked you for the Browser.`,
    notice: "form_requested",
    form_request_id: row?.id,
    to_id: sam.user.id,
  });
});

test("docker: stores one open access request for Docker inside, addressed to the first human up", async () => {
  docker.runtimes = SYSBOX_PRESENT;
  const r = await ask("dock", "Run the Postgres suite", "docker");
  const [row, ...more] = await rows("dock");
  expect(more).toEqual([]);
  expect(r).toEqual({ err: false, text: ASKED_DOCKER(row?.id as string) });
  expect(row).toMatchObject({
    user_id: sam.user.id,
    kind: "access",
    capability: "docker",
    state: "open",
  });
});

test.each([
  { name: "a spawned agent", who: "spawned", text: SPAWNED_ACCESS },
  { name: "the Browser already on in the saved config", who: "on", text: ALREADY_ON },
  {
    name: "this server can't run browsers",
    who: "a",
    before: () => {
      docker.rootless = true;
    },
    text: ROOTLESS,
  },
  {
    name: "a Chief of Staff, whose Browser is built in",
    who: "chief",
    text: "Your Browser setting is built in to a Chief of Staff and can't change.",
  },
  {
    name: "no human up the reporting line",
    who: "orphan",
    before: () => disableSam(),
    text: NO_HUMAN_UP,
  },
  {
    name: "Docker inside from a local agent",
    who: "a",
    capability: "docker" as const,
    before: () => {
      docker.runtimes = SYSBOX_PRESENT;
    },
    text: LOCAL_HAS_DOCKER,
  },
  {
    name: "Docker inside with Sysbox absent on this host",
    who: "dock",
    capability: "docker" as const,
    text: NO_SYSBOX,
  },
  {
    name: "Docker inside already on in the saved config",
    who: "dockon",
    capability: "docker" as const,
    before: () => {
      docker.runtimes = SYSBOX_PRESENT;
    },
    text: DOCKER_ON,
  },
  {
    name: "a spawned agent asking for Docker inside",
    who: "spawned",
    capability: "docker" as const,
    text: SPAWNED_ACCESS,
  },
  {
    name: "a Chief of Staff, whose Docker inside is built in",
    who: "chief",
    capability: "docker" as const,
    text: chiefBuiltInAccess("docker"),
  },
])(
  "a request from $name is refused as a tool error, and stores nothing",
  async ({ who, before, text, capability }) => {
    before?.();
    expect(await ask(who, undefined, capability ?? "browser")).toEqual({ err: true, text });
    expect(await rows(who)).toEqual([]);
  },
);

test.each([
  {
    capability: "browser" as const,
    text: "Your Browser setting is built in to a Chief of Staff and can't change.",
  },
  {
    capability: "docker" as const,
    text: "Your Docker inside setting is built in to a Chief of Staff and can't change.",
  },
])(
  "a Chief of Staff with $capability already on is told it's built in, not already on, and stores nothing",
  async ({ capability, text }) => {
    expect(await ask("chiefon", undefined, capability)).toEqual({ err: true, text });
    expect(await rows("chiefon")).toEqual([]);
  },
);

test("the Browser already on in the saved config, while the running process started without it, says it applies at the next restart", async () => {
  // Started with the Browser off; the config is turned on afterwards (the file is the saved config).
  const rt = await runtimeOf(h.app, "late");
  if (!rt) throw new Error("late has no runtime");
  await sendAs(h.app.store, rt, { fromUserId: or.user.id, body: "hi", urgent: false });
  await rt.settled();
  const p = driver.starts.filter((s) => s.spec.agentId === ids.late).at(-1);
  p?.emit(...ev.fullTurn("sess-1"));
  await rt.settled();
  const file = docAt(h.app.db, refs.late as string, "agent.yaml");
  await setAgentDoc(
    file,
    JSON.stringify({ ...JSON.parse(await agentDoc(file)), browser: { enabled: true } }),
  );
  expect(await ask("late")).toEqual({ err: true, text: LATE_ON });
});

test("a second request while one is open is refused with the open request's id, and nothing new is stored", async () => {
  await ask();
  const [first] = await rows();
  expect(await ask()).toEqual({
    err: true,
    text: `You already asked for the Browser; wait for the answer (request ${first?.id as string}).`,
  });
  expect(await rows()).toHaveLength(1);
});

test("after a decline the agent may ask again at once", async () => {
  await ask();
  const [first] = await rows();
  const r = await h.app.inject({
    method: "POST",
    url: `/api/form-requests/${first?.id as string}/decline`,
    headers: { cookie: sam.cookie, origin: TEST_ORIGIN },
    payload: {},
  });
  expect(r.statusCode).toBe(200);
  const again = await ask();
  expect(again.err).toBe(false);
  expect(again.text).toMatch(/^Asked Sam to turn on the Browser for you \(request /);
  expect(await rows()).toHaveLength(2);
});

test("the eleventh open request is refused with the cap sentence", async () => {
  await h.sql`insert into form_requests (id, agent_id, user_id, kind, title, reason, fields, created_at)
    select gen_random_uuid(), ${ids.a as string}, ${sam.user.id}, 'form', 'f' || n, 'r', '[]'::jsonb, now()
    from generate_series(1, 10) n`;
  expect(await ask()).toEqual({ err: true, text: TOO_MANY_OPEN });
  expect(await rows()).toHaveLength(10);
});

test("two asks at once: one is stored, the other is told it already asked, naming the stored request", async () => {
  const [x, y] = await Promise.all([ask(), ask()]);
  const stored = await rows();
  expect(stored).toHaveLength(1);
  const [won, lost] = x.err ? [y, x] : [x, y];
  expect(won.err).toBe(false);
  expect(lost).toEqual({
    err: true,
    text: `You already asked for the Browser; wait for the answer (request ${stored[0]?.id as string}).`,
  });
});

async function disableSam() {
  await h.sql`update users set disabled_at = now() where id = ${sam.user.id}`;
}
