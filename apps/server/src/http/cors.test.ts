import { afterEach, expect, test } from "vitest";
import { makeTestApp, signUp } from "../test/helpers.ts";

const APP = "https://web.runbrownie.com";

let t: Awaited<ReturnType<typeof makeTestApp>>;
afterEach(async () => {
  await t?.close();
});

const preflight = (url: string, origin: string, method = "GET") =>
  t.app.inject({
    method: "OPTIONS",
    url,
    headers: {
      origin,
      "access-control-request-method": method,
      "access-control-request-headers": "authorization",
    },
  });

const varies = (v: unknown) =>
  String(v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase());

test("an allowed app's preflight to a contract route is answered", async () => {
  t = await makeTestApp();
  const res = await preflight("/api/shell/unread", APP);
  expect(res.statusCode).toBe(204);
  expect(res.headers["access-control-allow-origin"]).toBe(APP);
  expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, DELETE");
  expect(res.headers["access-control-allow-headers"]).toBe("authorization, content-type");
  expect(res.headers["access-control-max-age"]).toBe("600");
  expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  expect(varies(res.headers.vary)).toContain("origin");
});

test("a preflight to a contract route with an id or a query is answered", async () => {
  t = await makeTestApp();
  for (const url of [
    "/api/shell/claim",
    "/api/push/subscriptions/abc",
    "/api/inbox/123/read",
    "/api/push/closed",
    "/api/auth/sign-out",
    "/api/push/key?x=1",
  ]) {
    const res = await preflight(url, APP, "POST");
    expect(res.statusCode, url).toBe(204);
    expect(res.headers["access-control-allow-origin"], url).toBe(APP);
  }
});

test("an unknown origin's preflight gets no CORS grant", async () => {
  t = await makeTestApp();
  for (const origin of [
    "https://evil.example",
    "null",
    "https://web.runbrownie.com.evil.example",
  ]) {
    const res = await preflight("/api/shell/unread", origin);
    expect(res.statusCode, origin).not.toBe(204);
    expect(res.headers["access-control-allow-origin"], origin).toBeUndefined();
    expect(res.headers["access-control-allow-methods"], origin).toBeUndefined();
  }
});

test("a non-contract route gives an allowed app no CORS grant", async () => {
  t = await makeTestApp();
  for (const url of [
    "/api/agents",
    "/api/shell",
    "/api/shell/codes",
    "/api/auth/sign-in/email",
    "/api/inbox/a/b/read",
    "/api/push/subscriptions/",
    "/api/push/key/extra",
    "//api/push/key",
  ]) {
    const res = await preflight(url, APP, "POST");
    expect(res.headers["access-control-allow-origin"], url).toBeUndefined();
    expect(res.headers["access-control-allow-methods"], url).toBeUndefined();
  }
});

test("a bearer call from an allowed app exposes set-auth-token", async () => {
  t = await makeTestApp();
  const { token } = await signUp(t.app);
  const res = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { origin: APP, authorization: `Bearer ${token}` },
  });
  expect(res.statusCode).toBe(200);
  expect(res.headers["access-control-allow-origin"]).toBe(APP);
  expect(res.headers["access-control-expose-headers"]).toContain("set-auth-token");
  expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  expect(varies(res.headers.vary)).toContain("origin");
});

test("an allowed app can read a contract route's 401", async () => {
  t = await makeTestApp();
  const res = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { origin: APP },
  });
  expect(res.statusCode).toBe(401);
  expect(res.headers["access-control-allow-origin"]).toBe(APP);
});

test("sign-out from an allowed app gets the CORS grant", async () => {
  t = await makeTestApp();
  const { token } = await signUp(t.app);
  const res = await t.app.inject({
    method: "POST",
    url: "/api/auth/sign-out",
    headers: { origin: APP, authorization: `Bearer ${token}` },
    payload: {},
  });
  expect(res.statusCode).toBe(200);
  expect(res.headers["access-control-allow-origin"]).toBe(APP);
  expect(varies(res.headers.vary)).toContain("origin");
  expect(res.headers["access-control-expose-headers"]).toBe("set-auth-token");
  const me = await t.app.inject({
    method: "GET",
    url: "/api/me",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(me.statusCode).toBe(401);
});

test("a bearer call to a non-contract route, or from an unknown origin, gets no CORS headers", async () => {
  t = await makeTestApp();
  const { token } = await signUp(t.app);
  const other = await t.app.inject({
    method: "GET",
    url: "/api/me",
    headers: { origin: APP, authorization: `Bearer ${token}` },
  });
  expect(other.statusCode).toBe(200);
  expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  expect(other.headers["access-control-expose-headers"]).toBeUndefined();

  const unknown = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { origin: "https://evil.example", authorization: `Bearer ${token}` },
  });
  expect(unknown.statusCode).toBe(200);
  expect(unknown.headers["access-control-allow-origin"]).toBeUndefined();
  expect(unknown.headers["access-control-expose-headers"]).toBeUndefined();

  const none = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(none.headers["access-control-allow-origin"]).toBeUndefined();
});

test("with client origins off, the default app gets nothing", async () => {
  t = await makeTestApp({ env: { BROWNIE_CLIENT_ORIGINS: "none" } });
  const res = await preflight("/api/shell/unread", APP);
  expect(res.statusCode).not.toBe(204);
  expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  const { token } = await signUp(t.app);
  const call = await t.app.inject({
    method: "GET",
    url: "/api/push/key",
    headers: { origin: APP, authorization: `Bearer ${token}` },
  });
  expect(call.headers["access-control-allow-origin"]).toBeUndefined();
});
