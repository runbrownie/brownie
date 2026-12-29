import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt, setAgentDoc } from "../agents/testing/config-agents.ts";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { sendAs } from "../agents/testing/runtime-harness.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf, signUp, TEST_ORIGIN } from "../test/helpers.ts";

// Spec §5.3: approving an access request turns the setting on in agent.yaml as the human, once, and only for the
// addressee. Sam is dev's and live's first human up (through lead); Bea is another human.
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let driver: FakeDriver;
let docker: FakeDockerClient;
let sam: Awaited<ReturnType<typeof signUp>>;
let samRef: string;
let bea: Awaited<ReturnType<typeof signUp>>;
const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
const tok: Record<string, string> = {};
let deliver: ReturnType<typeof vi.spyOn>;
let restart: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  driver = new FakeDriver();
  docker = new FakeDockerClient();
  h = await makeTestApp({ harnesses: { claude: { driver } }, docker });
  sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  samRef = (await h.refOf("sam")) as string;
  bea = await signUp(h.app, { handle: "bea", name: "Bea" });
  for (const [handle, reportsTo] of [
    ["lead", sam.user.id],
    ["dev", "lead"],
    ["live", "lead"],
  ] as const) {
    const r = await h.seedAgent({
      handle,
      reportsTo: reportsTo === "lead" ? (ids.lead as string) : reportsTo,
    });
    ids[handle] = r.id;
    refs[handle] = r.ref;
    tok[handle] = h.app.agentTokens.mint(r.id).token;
  }
  // Docker inside needs a Docker-runtime agent (seeded agents run locally).
  for (const handle of ["dock", "dlive"] as const) {
    const r = await h.seedAgent({
      handle,
      reportsTo: ids.lead as string,
      yaml: { runner: "this-machine-docker" },
    });
    ids[handle] = r.id;
    refs[handle] = r.ref;
    tok[handle] = h.app.agentTokens.mint(r.id).token;
  }
  deliver = vi.spyOn(h.app.runtimes, "deliver").mockResolvedValue(undefined);
  restart = vi.spyOn(h.app.runtimes, "requestRestart").mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await h.close();
});

const url = () => `http://127.0.0.1:${h.app.agentListener.port}`;
const SYSBOX_PRESENT = ["runc", "sysbox-runc"];
const askAccess = async (who = "dev", capability: "browser" | "docker" = "browser") => {
  const r = await callTool(url(), tok[who] as string, "request_access", {
    capability,
    reason: "Log in to the dashboard",
  });
  expect(r.isError).not.toBe(true);
  const [row] = await h.sql<{ id: string }[]>`
    select id from form_requests where agent_id = ${ids[who] as string} order by created_at desc limit 1`;
  return String(row?.id);
};
const call = (id: string, action: string, who: { cookie: string } = sam, payload?: object) =>
  h.app.inject({
    method: "POST",
    url: `/api/form-requests/${id}/${action}`,
    headers: { cookie: who.cookie, origin: TEST_ORIGIN },
    ...(payload ? { payload } : {}),
  });
const approve = (id: string, who: { cookie: string } = sam) => call(id, "approve", who);
const yamlFile = (who: string) => docAt(h.app.db, refs[who] as string, "agent.yaml");
const rowOf = async (id: string) =>
  (
    await h.sql<{ state: string; answers: unknown; resolved_by: string | null }[]>`
      select state, answers, resolved_by from form_requests where id = ${id}`
  )[0];
const changedEvents = async (who: string) =>
  h.sql<{ payload: { by: string; changes: string[]; requestedBy?: string } }[]>`
    select payload from session_events where agent_id = ${ids[who] as string} and type = 'config_changed'`;
const approvedNotices = async (who: string) =>
  h.sql<{ id: string; body: string; state: string }[]>`
    select id, body, state from messages where to_id = ${ids[who] as string} and notice = 'access_approved'`;

test("approve writes browser.enabled: true in agent.yaml as the human, resolves the request as approved, and records config_changed with requestedBy", async () => {
  const id = await askAccess();
  const r = await approve(id);
  expect(r.statusCode).toBe(200);
  expect(r.json().request).toMatchObject({
    id,
    kind: "access",
    capability: "browser",
    state: "answered",
    outcome: "approved",
    blocker: null,
  });
  expect(parse(await agentDoc(yamlFile("dev"))).browser).toMatchObject({ enabled: true });
  expect(await rowOf(id)).toMatchObject({
    state: "answered",
    answers: { outcome: "approved" },
    resolved_by: sam.user.id,
  });
  const [ev1, ...more] = await changedEvents("dev");
  expect(more).toEqual([]);
  expect(ev1?.payload).toMatchObject({ by: `<@${samRef}>`, requestedBy: refs.dev });
  const [item] = await h.sql<{ resolved: boolean }[]>`
    select (i.read_at is not null) as resolved from messages m join inbox_items i on i.message_id = m.id
    where m.form_request_id = ${id}`;
  expect(item?.resolved).toBe(true);
});

test("approve on an agent with a live process adopts access_approved without waking and requests a waking restart", async () => {
  const id = await askAccess("live");
  const rt = await runtimeOf(h.app, "live");
  if (!rt) throw new Error("no runtime");
  await sendAs(h.app.store, rt, { fromUserId: sam.user.id, body: "hi", urgent: false });
  await rt.settled();
  driver.starts
    .filter((s) => s.spec.agentId === ids.live)
    .at(-1)
    ?.emit(...ev.fullTurn("sess-1"));
  await rt.settled();
  expect(rt.hasProcess()).toBe(true);

  expect((await approve(id)).statusCode).toBe(200);
  expect(restart).toHaveBeenCalledWith(ids.live, expect.objectContaining({ wake: true }));
  expect(deliver).not.toHaveBeenCalled();
  const [n, ...more] = await approvedNotices("live");
  expect(more).toEqual([]);
  expect(n).toMatchObject({
    body: `<@${samRef}> approved your request: your browser is on.`,
    state: "pending",
  });
});

test("approve hands access_approved to a live runtime before it asks for the restart, so the restarted process reads it first", async () => {
  const id = await askAccess("live");
  const rt = await runtimeOf(h.app, "live");
  if (!rt) throw new Error("no runtime");
  await sendAs(h.app.store, rt, { fromUserId: sam.user.id, body: "hi", urgent: false });
  await rt.settled();
  driver.starts
    .filter((s) => s.spec.agentId === ids.live)
    .at(-1)
    ?.emit(...ev.fullTurn("sess-1"));
  await rt.settled();
  let queuedAtRestart: (string | undefined)[] | undefined;
  // The restart is a runtime job queued at this call, behind the adoption: what the runtime holds when that job runs is
  // what the restarted process reads. `current` is read inside the real job; answering nothing restarts nothing.
  restart.mockImplementation(() =>
    rt.requestRestart({
      current: async () => {
        queuedAtRestart = rt.queueItems().map((i) => i.body);
        return undefined;
      },
    }),
  );

  expect((await approve(id)).statusCode).toBe(200);
  await rt.settled();
  expect(queuedAtRestart).toContain(`<@${samRef}> approved your request: your browser is on.`);
});

test("approve never waits on the runtime's queue: a job ahead of the adoption (a start waiting on the config lock) can't wedge it", async () => {
  const id = await askAccess("live");
  const rt = await runtimeOf(h.app, "live");
  if (!rt) throw new Error("no runtime");
  // A start counts as a process; its prepare waits on the agent's config lock, which Approve holds.
  vi.spyOn(rt, "hasProcess").mockReturnValue(true);
  vi.spyOn(rt, "adoptNotice").mockReturnValue(new Promise<void>(() => {}));

  const r = await Promise.race([
    approve(id),
    new Promise<"wedged">((resolve) => setTimeout(() => resolve("wedged"), 5000)),
  ]);
  expect(r === "wedged" ? r : r.statusCode).toBe(200);
  expect(deliver).not.toHaveBeenCalled();
});

test("with Sysbox present, approve turns docker.enabled on with requestedBy and requests a waking restart", async () => {
  docker.runtimes = SYSBOX_PRESENT;
  const id = await askAccess("dlive", "docker");
  const rt = await runtimeOf(h.app, "dlive");
  if (!rt) throw new Error("no runtime");
  // The restart is only requested for a running process, and a Docker-runtime process needs a container and an image
  // in the fake; so the approve path is asked to see one running, and nothing more of the process is exercised here.
  vi.spyOn(rt, "hasProcess").mockReturnValue(true);

  const r = await approve(id);
  expect(r.statusCode).toBe(200);
  expect(r.json().request).toMatchObject({
    id,
    capability: "docker",
    state: "answered",
    outcome: "approved",
    blocker: null,
  });
  expect(parse(await agentDoc(yamlFile("dlive"))).docker).toMatchObject({ enabled: true });
  expect(await rowOf(id)).toMatchObject({
    state: "answered",
    answers: { outcome: "approved" },
    resolved_by: sam.user.id,
  });
  expect(restart).toHaveBeenCalledWith(ids.dlive, expect.objectContaining({ wake: true }));
  expect(deliver).not.toHaveBeenCalled();
  const [n, ...more] = await approvedNotices("dlive");
  expect(more).toEqual([]);
  expect(n).toMatchObject({
    body: `<@${samRef}> approved your request: Docker inside is on.`,
    state: "pending",
  });
});

// Spec §5.6: approve's blockers are the request's refusals, checked again when a human approves. Each row is inserted
// directly, so the agent's runtime and the host's Sysbox are the only things that differ from a request that succeeded.
test.each([
  {
    name: "Docker inside on a Docker agent when this host has no Sysbox",
    who: "dock",
    sysbox: undefined,
    line: "This host has no Sysbox, so Docker inside can't run.",
  },
  {
    name: "Docker inside on an agent that runs on this machine",
    who: "dev",
    sysbox: SYSBOX_PRESENT,
    line: "@dev runs on this machine and already has Docker.",
  },
])(
  "approve refuses $name with 409 cannot_approve; the request stays open and agent.yaml is unchanged",
  async ({ who, sysbox, line }) => {
    if (sysbox) docker.runtimes = sysbox;
    const id = randomUUID();
    await h.sql`insert into form_requests (id, agent_id, user_id, kind, capability, reason, fields, created_at)
    values (${id}, ${ids[who] as string}, ${sam.user.id}, 'access', 'docker', 'Run tests', '[]'::jsonb, now())`;
    const before = await agentDoc(yamlFile(who));
    const r = await approve(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "cannot_approve", message: line });
    expect((await rowOf(id))?.state).toBe("open");
    expect(await agentDoc(yamlFile(who))).toBe(before);
    expect(await changedEvents(who)).toEqual([]);
  },
);

test("approving docker writes config_changed with the docker line and requestedBy", async () => {
  docker.runtimes = SYSBOX_PRESENT;
  const id = await askAccess("dock", "docker");
  expect((await approve(id)).statusCode).toBe(200);
  const [ev1, ...more] = await changedEvents("dock");
  expect(more).toEqual([]);
  expect(ev1?.payload).toMatchObject({
    by: `<@${samRef}>`,
    changes: ["docker inside: off → on"],
    requestedBy: refs.dock,
  });
});

test("approve on a hibernated agent delivers access_approved", async () => {
  const id = await askAccess();
  expect((await approve(id)).statusCode).toBe(200);
  const [n] = await approvedNotices("dev");
  expect(n?.body).toBe(`<@${samRef}> approved your request: your browser is on.`);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(deliver.mock.calls[0]?.[0]).toMatchObject({ id: n?.id, notice: "access_approved" });
});

test("two approves at once: one write, one notice, the other 409 not_open", async () => {
  const id = await askAccess();
  const rs = await Promise.all([approve(id), approve(id)]);
  expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  expect(rs.find((r) => r.statusCode === 409)?.json().error).toMatchObject({ code: "not_open" });
  expect(await changedEvents("dev")).toHaveLength(1);
  expect(await approvedNotices("dev")).toHaveLength(1);
  expect(parse(await agentDoc(yamlFile("dev"))).browser).toMatchObject({ enabled: true });
});

test("approve after the setting was turned on resolves as already_on, never an error", async () => {
  const id = await askAccess();
  const file = yamlFile("dev");
  await setAgentDoc(
    file,
    JSON.stringify({ ...JSON.parse(await agentDoc(file)), browser: { enabled: true } }),
  );
  const before = await agentDoc(file);
  const r = await approve(id);
  expect(r.statusCode).toBe(200);
  expect(r.json().request).toMatchObject({ state: "answered", outcome: "already_on" });
  expect(await rowOf(id)).toMatchObject({
    answers: { outcome: "already_on" },
    resolved_by: null,
  });
  expect(await agentDoc(file)).toBe(before);
  expect(await changedEvents("dev")).toEqual([]);
  expect(await approvedNotices("dev")).toEqual([]);
});

test("agent.yaml that doesn't parse: 409 config_needs_repair, request still open, file unchanged", async () => {
  const id = await askAccess();
  const file = yamlFile("dev");
  await setAgentDoc(file, "harness: [unclosed\n  runtime: : :\n");
  const before = await agentDoc(file);
  const r = await approve(id);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatchObject({ code: "config_needs_repair" });
  expect((await rowOf(id))?.state).toBe("open");
  expect(await agentDoc(file)).toBe(before);
  expect(await approvedNotices("dev")).toEqual([]);
});

test("a non-addressee gets 404; answer on an access request is 400; approve on a form is 400", async () => {
  const id = await askAccess();
  expect((await approve(id, bea)).statusCode).toBe(404);
  expect((await approve("no-such-id")).statusCode).toBe(404);
  expect((await call(id, "answer", sam, { answers: {} })).statusCode).toBe(400);
  expect((await rowOf(id))?.state).toBe("open");

  const f = await callTool(url(), tok.dev as string, "request_form", {
    title: "Region",
    reason: "I need it.",
    fields: [{ name: "region", label: "Region", type: "text" }],
  });
  expect(f.isError).not.toBe(true);
  const [form] = await h.sql<{ id: string }[]>`
    select id from form_requests where agent_id = ${ids.dev as string} and kind = 'form'`;
  expect((await approve(form?.id as string)).statusCode).toBe(400);
  expect((await rowOf(form?.id as string))?.state).toBe("open");
});

test("a rootless setup at approve: 409 cannot_approve with the human line; GET shows blocker browser_unsupported", async () => {
  const id = await askAccess();
  docker.rootless = true;
  const r = await approve(id);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatchObject({
    code: "cannot_approve",
    message: "The built-in browser can't run on This machine (Host): its Docker is rootless.",
  });
  expect((await rowOf(id))?.state).toBe("open");
  expect(await changedEvents("dev")).toEqual([]);
  const g = await h.app.inject({
    method: "GET",
    url: `/api/form-requests/${id}`,
    headers: { cookie: sam.cookie, origin: TEST_ORIGIN },
  });
  expect(g.json().request).toMatchObject({ state: "open", blocker: "browser_unsupported" });
});

test.each([
  {
    name: "a rootless Docker",
    setup: () => {
      docker.rootless = true;
    },
    reason: "rootless",
  },
])("GET names why the browser can't run on $name", async ({ setup, reason }) => {
  const id = await askAccess();
  setup();
  const g = await h.app.inject({
    method: "GET",
    url: `/api/form-requests/${id}`,
    headers: { cookie: sam.cookie, origin: TEST_ORIGIN },
  });
  expect(g.json().request).toMatchObject({ blocker: "browser_unsupported", unsupported: reason });
});

test("a Chief of Staff's open request: approve is 409 cannot_approve with the config's message; the request stays open", async () => {
  const cos = await h.seedAgent({ handle: "cos", reportsTo: sam.user.id });
  await h.sql`update agents set chief_of_staff = true where id = ${cos.id}`;
  const id = randomUUID();
  await h.sql`insert into form_requests (id, agent_id, user_id, kind, capability, reason, fields, created_at)
    values (${id}, ${cos.id}, ${sam.user.id}, 'access', 'browser', 'Log in', '[]'::jsonb, now())`;
  const file = docAt(h.app.db, cos.ref, "agent.yaml");
  const before = await agentDoc(file).catch(() => null);
  const r = await approve(id);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatchObject({
    code: "cannot_approve",
    message: "A Chief of Staff's browser is built in.",
  });
  expect((await rowOf(id))?.state).toBe("open");
  expect(await agentDoc(file).catch(() => null)).toBe(before);
});

test("approve on Docker inside when the Chief of Staff's write is built in: 409 cannot_approve with the config's message; the request stays open", async () => {
  docker.runtimes = SYSBOX_PRESENT;
  const cos = await h.seedAgent({
    handle: "cos",
    reportsTo: sam.user.id,
    yaml: { runner: "this-machine-docker" },
  });
  await h.sql`update agents set chief_of_staff = true where id = ${cos.id}`;
  const id = randomUUID();
  await h.sql`insert into form_requests (id, agent_id, user_id, kind, capability, reason, fields, created_at)
    values (${id}, ${cos.id}, ${sam.user.id}, 'access', 'docker', 'Run tests', '[]'::jsonb, now())`;
  const file = docAt(h.app.db, cos.ref, "agent.yaml");
  const before = await agentDoc(file);
  const r = await approve(id);
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatchObject({
    code: "cannot_approve",
    message: "A Chief of Staff's docker is built in.",
  });
  expect((await rowOf(id))?.state).toBe("open");
  expect(await agentDoc(file)).toBe(before);
});
