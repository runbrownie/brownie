import { schema } from "@brownie/db";
import { shellClaimResponseSchema, shellCodeResponseSchema } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { makeTestApp, signUp } from "../test/helpers.ts";

/** The default allowed Brownie app (BROWNIE_CLIENT_ORIGINS unset). */
const APP = "https://web.runbrownie.com";
const INVALID = {
  error: { code: "code_invalid", message: "This link has expired or was already used." },
};

/** Everything the app logged, at trace level, so a test can check a code never reaches the log. */
const logged: string[] = [];
let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeAll(async () => {
  t = await makeTestApp({ logStream: { write: (s) => logged.push(s) }, logLevel: "trace" });
});
afterAll(async () => {
  await t.close();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Each test claims from its own address, so the per-address limit never couples tests. */
let lastIp = 0;
const nextIp = () => `10.0.0.${++lastIp}`;

const mint = (headers: Record<string, string>, app = t.app) =>
  app.inject({ method: "POST", url: "/api/shell/codes", headers });

const codeOf = (url: string) => {
  const hash = new URL(url).hash;
  expect(hash.startsWith("#code=")).toBe(true);
  return hash.slice("#code=".length);
};

async function mintCode(cookie: string): Promise<string> {
  const res = await mint({ cookie });
  expect(res.statusCode).toBe(201);
  return codeOf(shellCodeResponseSchema.parse(res.json()).url);
}

const claim = (code: string, ip: string, origin = APP) =>
  t.app.inject({
    method: "POST",
    url: "/api/shell/claim",
    headers: { origin },
    payload: { code },
    remoteAddress: ip,
  });

const unread = (token: string) =>
  t.app.inject({
    method: "GET",
    url: "/api/shell/unread",
    headers: { authorization: `Bearer ${token}` },
  });

/** A bearer value's session token: a signed value is `<token>.<signature>`. */
const sessionTokenOf = (bearer: string) => bearer.split(".")[0];

test("a code link opens the first client origin's /add for this server, with the code in the fragment", async () => {
  const { cookie } = await signUp(t.app);
  const before = Date.now();
  const res = await mint({ cookie, origin: APP });
  expect(res.statusCode).toBe(201);
  // Same-origin only: an allowed app gets no CORS on the mint.
  expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  const body = shellCodeResponseSchema.parse(res.json());
  const url = new URL(body.url);
  expect(url.origin).toBe(APP);
  expect(url.pathname).toBe("/add");
  expect(url.searchParams.get("server")).toBe(new URL(t.config.publicOrigin).host);
  expect(url.search).not.toContain("code");
  // 32 random bytes as base64url.
  expect(codeOf(body.url)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const expires = Date.parse(body.expiresAt);
  expect(expires).toBeGreaterThanOrEqual(before + 120_000);
  expect(expires).toBeLessThanOrEqual(Date.now() + 120_000);
});

test("a claimed code gives the device its own new session", async () => {
  const { cookie, token: minting, input } = await signUp(t.app);
  const code = await mintCode(cookie);
  const res = await claim(code, nextIp());
  expect(res.statusCode).toBe(200);
  expect(res.headers["access-control-allow-origin"]).toBe(APP);
  const body = shellClaimResponseSchema.parse(res.json());
  expect(body.user).toEqual({ name: input.name, email: input.email });
  expect(sessionTokenOf(body.token)).not.toBe(sessionTokenOf(minting));
  // The minting tab's session never leaves the server.
  expect(res.body).not.toContain(sessionTokenOf(minting));

  const asDevice = await unread(body.token);
  expect(asDevice.statusCode).toBe(200);
  expect(asDevice.json()).toEqual({ count: 0 });
  const me = await t.app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  expect(me.statusCode).toBe(200);
  expect((await unread(minting)).statusCode).toBe(200);
});

test("a code works once", async () => {
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  expect((await claim(code, nextIp())).statusCode).toBe(200);
  const again = await claim(code, nextIp());
  expect(again.statusCode).toBe(400);
  expect(again.json()).toEqual(INVALID);
});

test("two claims of one code at the same moment give one session", async () => {
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  const results = await Promise.all([claim(code, nextIp()), claim(code, nextIp())]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
});

test("an unknown code is refused like a used one", async () => {
  const res = await claim("x".repeat(43), nextIp());
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual(INVALID);
});

test("an expired code is refused", async () => {
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 121_000 });
  const res = await claim(code, nextIp());
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual(INVALID);
});

test("a disabled user's code claims nothing", async () => {
  const { cookie, user } = await signUp(t.app);
  const code = await mintCode(cookie);
  await t.db
    .update(schema.users)
    .set({ disabledAt: new Date() })
    .where(eq(schema.users.id, user.id));
  const sessionsBefore = await t.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, user.id));
  const res = await claim(code, nextIp());
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual(INVALID);
  const sessionsAfter = await t.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, user.id));
  expect(sessionsAfter).toEqual(sessionsBefore);
});

test("the plugin's own verify is closed to clients", async () => {
  const { cookie, token: minting } = await signUp(t.app);
  const code = await mintCode(cookie);
  for (const headers of [{}, { cookie }, { origin: APP }]) {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/auth/one-time-token/verify",
      headers,
      payload: { token: code },
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(sessionTokenOf(minting));
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["set-auth-token"]).toBeUndefined();
  }
  // The refusal left the code unused.
  expect((await claim(code, nextIp())).statusCode).toBe(200);
});

test("the plugin's own generate is closed to clients", async () => {
  const { cookie, token } = await signUp(t.app);
  for (const headers of [{ cookie }, { authorization: `Bearer ${token}` }]) {
    const res = await t.app.inject({
      method: "GET",
      url: "/api/auth/one-time-token/generate",
      headers,
    });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("token");
  }
});

test("a signed-out caller cannot mint", async () => {
  const res = await mint({});
  expect(res.statusCode).toBe(401);
});

test("a claim from an origin that is not an allowed app gets no CORS", async () => {
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  const res = await claim(code, nextIp(), "https://evil.example");
  expect(res.headers["access-control-allow-origin"]).toBeUndefined();
});

test("claims are rate-limited per address", async () => {
  const ip = nextIp();
  for (let i = 0; i < 10; i++) expect((await claim("unknown", ip)).statusCode).toBe(400);
  const over = await claim("unknown", ip);
  expect(over.statusCode).toBe(429);
  expect(over.json().error.code).toBe("rate_limited");
  // Over the limit even a good code claims nothing; another address is unaffected.
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  expect((await claim(code, ip)).statusCode).toBe(429);
  expect((await claim(code, nextIp())).statusCode).toBe(200);
});

test("a code never reaches the log", async () => {
  const { cookie } = await signUp(t.app);
  const code = await mintCode(cookie);
  expect((await claim(code, nextIp())).statusCode).toBe(200);
  expect((await claim(code, nextIp())).statusCode).toBe(400);
  expect(logged.length).toBeGreaterThan(0);
  expect(logged.join("\n")).not.toContain(code);
});

describe("with other client origins", () => {
  test("the link is built from the first one", async () => {
    const other = await makeTestApp({
      env: { BROWNIE_CLIENT_ORIGINS: "https://one.example,https://two.example" },
    });
    try {
      const { cookie } = await signUp(other.app);
      const res = await mint({ cookie }, other.app);
      expect(res.statusCode).toBe(201);
      expect(new URL(shellCodeResponseSchema.parse(res.json()).url).origin).toBe(
        "https://one.example",
      );
    } finally {
      await other.close();
    }
  });

  test("with apps off the code is refused", async () => {
    const off = await makeTestApp({ env: { BROWNIE_CLIENT_ORIGINS: "none" } });
    try {
      const { cookie } = await signUp(off.app);
      const res = await mint({ cookie }, off.app);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("apps_off");
    } finally {
      await off.close();
    }
  });
});
