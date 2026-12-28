import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";

/**
 * Chief of Staff spec §9.4: a form request and its picker feed, for the addressee only. Or is lead's human: lead asks
 * for GH_TOKEN (for itself), NPM_TOKEN (for its report dev) and a region. Bea is another human. Or's Chief of Staff
 * and Bea's both use `gh-token`, as do lead and dev.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let cookies: { addressee: string; "other human": string };
let requestId: string;
let overdueId: string;
let leadRef: string;
let devRef: string;
const tok: Record<string, string> = {};
const VALUES = ["ghp-VALUE-one-1234567890", "npm-VALUE-two-0987654321"];

const as = (who: keyof typeof cookies, url: string, method = "GET", payload?: object) =>
  t.app.inject({
    method: method as "GET",
    url,
    headers: { cookie: cookies[who], origin: TEST_ORIGIN },
    ...(payload ? { payload } : {}),
  });

const ask = async (who: string, args: object) => {
  const r = await callTool(
    `http://127.0.0.1:${t.app.agentListener.port}`,
    tok[who] as string,
    "request_form",
    {
      title: "Set up deploys",
      reason: "I need these to deploy.",
      ...args,
    },
  );
  expect(r.isError).not.toBe(true);
  const rows = await t.sql<{ id: string }[]>`
    select id from form_requests where agent_id = (select id from principals where handle = ${who})
    order by created_at desc limit 1`;
  return String(rows[0]?.id);
};

beforeAll(async () => {
  t = await makeTestApp();
  const or = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const bea = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  cookies = { addressee: or.cookie, "other human": bea.cookie };
  const seed = async (handle: string, reportsTo: string, secrets: Record<string, string>) => {
    const a = await t.seedAgent({ handle, reportsTo, yaml: { secrets } });
    tok[handle] = t.app.agentTokens.mint(a.id).token;
    return a;
  };
  const lead = await seed("lead", or.user.id, { GH_TOKEN: "gh-token" });
  // Two names for one key on dev: the field's own name isn't among them, so the first by name is shown.
  const dev = await seed("dev", lead.id, { GITHUB_PAT: "gh-token", ZZ_GH: "gh-token" });
  const orChief = await seed("or-chief", or.user.id, { GH_TOKEN: "gh-token" });
  const beaChief = await seed("bea-chief", bea.user.id, { GH_TOKEN: "gh-token" });
  const archived = await seed("old", or.user.id, { GH_TOKEN: "gh-token" });
  await t.sql`update agents set chief_of_staff = true where id in (${orChief.id}, ${beaChief.id})`;
  await t.sql`update agents set archived_at = now() where id = ${archived.id}`;
  leadRef = lead.ref;
  devRef = dev.ref;
  for (const [key, displayName, value] of [
    ["gh-token", "GitHub token", VALUES[0]],
    ["npm-registry", "NPM token", VALUES[1]],
  ])
    expect(
      (await as("addressee", "/api/secrets", "POST", { key, displayName, value })).statusCode,
    ).toBe(201);

  requestId = await ask("lead", {
    fields: [
      { name: "GH_TOKEN", label: "GitHub", type: "secret" },
      { name: "NPM_TOKEN", label: "npm token", type: "secret", for: "@dev" },
      { name: "region", label: "Region", type: "text" },
    ],
  });
  overdueId = await ask("lead", { fields: [{ name: "region", label: "Region", type: "text" }] });
  await t.sql`update form_requests set created_at = now() - interval '25 hours' where id = ${overdueId}`;
});
afterAll(async () => t.close());

describe("GET /api/form-requests/:id", () => {
  test("the addressee reads the request with its fields and state", async () => {
    const r = await as("addressee", `/api/form-requests/${requestId}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      request: {
        id: requestId,
        agentRef: leadRef,
        kind: "form",
        capability: null,
        outcome: null,
        blocker: null,
        title: "Set up deploys",
        reason: "I need these to deploy.",
        fields: [
          { name: "GH_TOKEN", label: "GitHub", type: "secret", required: true },
          { name: "NPM_TOKEN", label: "npm token", type: "secret", required: true, for: devRef },
          { name: "region", label: "Region", type: "text", required: true },
        ],
        state: "open",
        answers: null,
        declineNote: null,
        resolvedBy: null,
        deleting: null,
        createdAt: expect.any(String),
        resolvedAt: null,
      },
    });
  });

  test("an open request past its 24 hours reads expired before the sweep moves it", async () => {
    const r = await as("addressee", `/api/form-requests/${overdueId}`);
    const { createdAt, state, resolvedAt } = r.json().request;
    expect(state).toBe("expired");
    expect(Date.parse(resolvedAt) - Date.parse(createdAt)).toBe(24 * 60 * 60 * 1000);
    const feed = await as("addressee", `/api/form-requests/${overdueId}/secrets`);
    expect(feed.statusCode).toBe(409);
    expect(feed.json().error).toMatchObject({ code: "not_open", state: "expired", resolvedAt });
  });
});

describe("crossing: only the addressee", () => {
  test.each(["", "/secrets"])(
    "another human gets 404 for the request and its feed (%s), the same as a missing id",
    async (suffix) => {
      const theirs = await as("other human", `/api/form-requests/${requestId}${suffix}`);
      const missing = await as("other human", `/api/form-requests/nope${suffix}`);
      expect(theirs.statusCode).toBe(404);
      expect(theirs.body).toBe(missing.body);
      expect(theirs.body).not.toContain("Set up deploys");
    },
  );

  test.each(["", "/secrets"])(
    "an agent token is 401 (%s), even the requester's",
    async (suffix) => {
      const r = await t.app.inject({
        method: "GET",
        url: `/api/form-requests/${requestId}${suffix}`,
        headers: { authorization: `Bearer ${tok.lead}` },
      });
      expect(r.statusCode).toBe(401);
    },
  );

  test("the request's Inbox message is the addressee's alone at GET /api/messages/:id", async () => {
    const [row] = await t.sql<{ message_id: string }[]>`
      select message_id from form_requests where id = ${requestId}`;
    const url = `/api/messages/${row?.message_id}`;
    expect((await as("addressee", url)).statusCode).toBe(200);
    const theirs = await as("other human", url);
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).toBe((await as("other human", "/api/messages/nope")).body);
  });
});

describe("GET /api/form-requests/:id/secrets", () => {
  const feed = async () => {
    const r = await as("addressee", `/api/form-requests/${requestId}/secrets`);
    expect(r.statusCode).toBe(200);
    return r;
  };

  test("the feed preselects a secret whose key matches the field and says replaces for a new value of an existing key", async () => {
    const { fields } = (await feed()).json();
    expect(fields.GH_TOKEN).toMatchObject({
      newValueKey: "gh-token",
      replaces: true,
      preselect: "gh-token",
    });
    // No `npm-token` secret: a new value creates one. The label matches `NPM token`'s display name.
    expect(fields.NPM_TOKEN).toMatchObject({
      newValueKey: "npm-token",
      replaces: false,
      preselect: "npm-registry",
    });
    expect(Object.keys(fields)).toEqual(["GH_TOKEN", "NPM_TOKEN"]);
  });

  test("grantedAs is per field's receiver", async () => {
    const { fields } = (await feed()).json();
    expect(fields.GH_TOKEN.grantedAs).toEqual({ "gh-token": "GH_TOKEN" });
    expect(fields.NPM_TOKEN.grantedAs).toEqual({ "gh-token": "GITHUB_PAT" });
  });

  test("usedBy doesn't count another human's Chief of Staff", async () => {
    // gh-token: lead, dev and Or's Chief of Staff, not Bea's Chief (hidden from Or) nor the archived agent.
    expect((await feed()).json().secrets).toEqual([
      { key: "gh-token", displayName: "GitHub token", usedBy: 3 },
      { key: "npm-registry", displayName: "NPM token", usedBy: 0 },
    ]);
  });

  test("no feed field carries a value or a length", async () => {
    const r = await feed();
    for (const v of VALUES) expect(r.body).not.toContain(v);
    const keys: string[] = [];
    const walk = (x: unknown) => {
      if (x && typeof x === "object")
        for (const [k, v] of Object.entries(x)) {
          if (!Array.isArray(x)) keys.push(k);
          walk(v);
        }
    };
    walk(r.json());
    const allowed = [
      "secrets",
      "fields",
      "key",
      "displayName",
      "usedBy",
      "newValueKey",
      "replaces",
      "preselect",
      "grantedAs",
    ];
    const named = ["GH_TOKEN", "NPM_TOKEN", "gh-token"];
    expect(keys.filter((k) => !allowed.includes(k) && !named.includes(k))).toEqual([]);
  });
});
