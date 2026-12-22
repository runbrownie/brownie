import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";
import { agentDoc, docAt, setAgentDoc } from "../agents/testing/config-agents.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, signUp, TEST_ORIGIN } from "../test/helpers.ts";

// Spec §5.4, §5.5, §4: how an access request ends other than by an approval. Sam is dev's, dev2's and gone's first
// human up (through lead).
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let docker: FakeDockerClient;
let sam: Awaited<ReturnType<typeof signUp>>;
let samRef: string;
const ids: Record<string, string> = {};
const refs: Record<string, string> = {};
const tok: Record<string, string> = {};
let deliver: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  docker = new FakeDockerClient();
  h = await makeTestApp({ docker });
  sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  samRef = (await h.refOf("sam")) as string;
  for (const [handle, reportsTo] of [
    ["lead", sam.user.id],
    ["dev", "lead"],
    ["dev2", "lead"],
    ["gone", "lead"],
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
  const dock = await h.seedAgent({
    handle: "dock",
    reportsTo: ids.lead as string,
    yaml: { runner: "this-machine-docker" },
  });
  ids.dock = dock.id;
  refs.dock = dock.ref;
  tok.dock = h.app.agentTokens.mint(dock.id).token;
  deliver = vi.spyOn(h.app.runtimes, "deliver").mockResolvedValue(undefined);
  vi.spyOn(h.app.runtimes, "requestRestart").mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const url = () => `http://127.0.0.1:${h.app.agentListener.port}`;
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
const as = (method: "POST" | "PUT", path: string, payload?: object) =>
  h.app.inject({
    method,
    url: path,
    headers: { cookie: sam.cookie, origin: TEST_ORIGIN },
    ...(payload ? { payload } : {}),
  });
const decline = (id: string, payload: object = {}) =>
  as("POST", `/api/form-requests/${id}/decline`, payload);
const yamlFile = (who: string) => docAt(h.app.db, refs[who] as string, "agent.yaml");
const rowOf = async (id: string) =>
  (
    await h.sql<
      {
        state: string;
        answers: unknown;
        resolved_by: string | null;
        resolved: boolean;
        read: boolean;
      }[]
    >`
      select r.state, r.answers, r.resolved_by, r.resolved_at is not null as resolved,
        (select i.read_at is not null from inbox_items i where i.message_id = r.message_id) as read
      from form_requests r where r.id = ${id}`
  )[0];
const noticesTo = async (who: string) =>
  h.sql<{ notice: string; body: string }[]>`
    select notice, body from messages where to_id = ${ids[who] as string} and notice is not null
    order by created_at`;
const noticeBodies = async (who: string, notice: string) =>
  (await noticesTo(who)).filter((n) => n.notice === notice).map((n) => n.body);
const requestCount = async () =>
  Number((await h.sql<{ n: number }[]>`select count(*)::int as n from form_requests`)[0]?.n);

/** A human's Configure save turning a capability's setting on, the way the Config page sends it. */
const configureOn = async (who: string, key: "browser" | "docker") => {
  const read = (
    await h.app.inject({
      method: "GET",
      url: `/api/agents/${refs[who]}/config`,
      headers: { cookie: sam.cookie },
    })
  ).json().files["agent.yaml"] as { content: string; hash: string };
  const doc = parse(read.content);
  return as("PUT", `/api/agents/${refs[who]}/configure`, {
    files: {
      "agent.yaml": {
        content: stringify({ ...doc, [key]: { enabled: true } }),
        baseHash: read.hash,
      },
    },
  });
};

test("a human turning the Browser on in Config resolves the open request as already_on with resolved_by", async () => {
  const id = await askAccess();
  const before = await noticesTo("dev");
  const r = await configureOn("dev", "browser");
  expect(r.statusCode).toBe(200);
  expect(await rowOf(id)).toMatchObject({
    state: "answered",
    answers: { outcome: "already_on" },
    resolved_by: sam.user.id,
    read: true,
  });
  // The requester's passive config_changed notice tells it; no extra notice.
  expect(await noticesTo("dev")).toEqual(
    expect.arrayContaining(before.map((n) => expect.objectContaining(n))),
  );
  expect((await noticesTo("dev")).filter((n) => n.notice.startsWith("form_"))).toEqual([]);
  expect((await noticesTo("dev")).filter((n) => n.notice === "access_approved")).toEqual([]);
});

test("a human turning Docker inside on in Config resolves the open docker request as already_on", async () => {
  docker.runtimes = ["runc", "sysbox-runc"];
  const id = await askAccess("dock", "docker");
  const r = await configureOn("dock", "docker");
  expect(r.statusCode).toBe(200);
  expect(await rowOf(id)).toMatchObject({
    state: "answered",
    answers: { outcome: "already_on" },
    resolved_by: sam.user.id,
    read: true,
  });
  expect((await noticesTo("dock")).filter((n) => n.notice === "access_approved")).toEqual([]);
});

test("a write that turns it on for two agents resolves each agent's request, and only theirs", async () => {
  const [a, b, other] = [await askAccess("dev"), await askAccess("dev2"), await askAccess("gone")];
  const actor = { kind: "human", ref: samRef, handle: "sam" } as const;
  const effective = (who: string) => h.app.configChanges.currentOf(ids[who] as string)();
  for (const who of ["dev", "dev2"]) {
    const was = await effective(who);
    const file = yamlFile(who);
    await setAgentDoc(
      file,
      stringify({ ...parse(await agentDoc(file)), browser: { enabled: true } }),
    );
    const agent = await h.app.store.agentByIdSystem(ids[who] as string);
    await h.app.configChanges.configSaved(
      agent as never,
      actor,
      was ?? null,
      (await effective(who)) ?? null,
    );
  }
  for (const id of [a, b])
    expect(await rowOf(id)).toMatchObject({
      state: "answered",
      answers: { outcome: "already_on" },
      resolved_by: sam.user.id,
    });
  expect((await rowOf(other))?.state).toBe("open");
});

test("turning it on with no open request writes nothing", async () => {
  expect((await configureOn("dev", "browser")).statusCode).toBe(200);
  expect(await requestCount()).toBe(0);
  expect(await noticesTo("dev")).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ notice: "access_approved" })]),
  );
});

test("an on-switch by Brownie (no actor) resolves the request with no resolved_by", async () => {
  const id = await askAccess();
  await h.app.forms.resolveAlreadyOn(ids.dev as string, "browser", null);
  expect(await rowOf(id)).toMatchObject({
    state: "answered",
    answers: { outcome: "already_on" },
    resolved_by: null,
    read: true,
  });
  expect(await noticesTo("dev")).toEqual([]);
});

test.each([
  { name: "with a note", note: "  Not now.  ", tail: ': "Not now."' },
  { name: "without a note", note: "   ", tail: "." },
])("decline $name tells the agent for the Browser", async ({ note, tail }) => {
  const id = await askAccess();
  expect((await decline(id, { note })).statusCode).toBe(200);
  expect(await noticeBodies("dev", "form_declined")).toEqual([
    `<@${samRef}> declined your request for the Browser${tail}`,
  ]);
  expect(deliver).toHaveBeenCalled();
});

test("expiry sends the access expiry line", async () => {
  const id = await askAccess();
  await h.sql`update form_requests set created_at = now() - interval '25 hours' where id = ${id}`;
  expect(await h.app.forms.expireDue()).toBe(1);
  expect((await rowOf(id))?.state).toBe("expired");
  expect(await noticeBodies("dev", "form_expired")).toEqual([
    "Your request for the Browser expired after 24 hours with no answer. You can ask again.",
  ]);
});

test("archiving the requester withdraws its access request, with no notice", async () => {
  const id = await askAccess("gone");
  deliver.mockClear();
  expect((await as("POST", `/api/agents/${refs.gone}/archive`)).statusCode).toBe(200);
  expect(await rowOf(id)).toMatchObject({ state: "withdrawn", resolved: true, read: true });
  expect((await noticesTo("gone")).filter((n) => n.notice.startsWith("form_"))).toEqual([]);
  expect(deliver).not.toHaveBeenCalled();
});

test("a request past its 24 hours that the sweep hasn't reached doesn't block asking again", async () => {
  const old = await askAccess();
  await h.sql`update form_requests set created_at = now() - interval '25 hours' where id = ${old}`;
  const again = await callTool(url(), tok.dev as string, "request_access", {
    capability: "browser",
    reason: "Still need it",
  });
  expect(again.isError).not.toBe(true);
  const rows = await h.sql<{ id: string; state: string }[]>`
    select id, state from form_requests where agent_id = ${ids.dev as string} order by created_at`;
  expect(rows.map((r) => r.state)).toEqual(["expired", "open"]);
  expect(await rowOf(old)).toMatchObject({ state: "expired", resolved: true, read: true });
  // The sweep has nothing left to expire, so the agent isn't told twice.
  expect(await h.app.forms.expireDue()).toBe(0);
});

const viewOf = async (id: string) =>
  (
    await h.app.inject({
      method: "GET",
      url: `/api/form-requests/${id}`,
      headers: { cookie: sam.cookie, origin: TEST_ORIGIN },
    })
  ).json().request;

// Spec §5.6: who turned the setting on, named on the resolved entry; a Chief of Staff's write names its owner.
test("an already_on request names who turned it on: the human, Brownie as null, a Chief of Staff as its owner", async () => {
  const byHuman = await askAccess("dev");
  expect((await configureOn("dev", "browser")).statusCode).toBe(200);
  expect((await viewOf(byHuman)).resolvedBy).toEqual({ ref: samRef, handle: "sam", name: "Sam" });

  const bySystem = await askAccess("dev2");
  await h.app.forms.resolveAlreadyOn(ids.dev2 as string, "browser", null);
  expect((await viewOf(bySystem)).resolvedBy).toBeNull();

  const cos = await h.seedAgent({ handle: "cos", reportsTo: sam.user.id });
  await h.sql`update agents set chief_of_staff = true where id = ${cos.id}`;
  const byCos = await askAccess("gone");
  await h.sql`update form_requests set state = 'answered', answers = '{"outcome":"already_on"}'::jsonb,
    resolved_at = now(), resolved_by = ${cos.id} where id = ${byCos}`;
  expect((await viewOf(byCos)).resolvedBy).toEqual({ ref: samRef, handle: "sam", name: "Sam" });
});
