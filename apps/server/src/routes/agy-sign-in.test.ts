import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { agyAccountTokenFile } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { agyAccountKey } from "../harnesses/antigravity/sign-in/login.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";

// Spec §8, §16 S2. The fake agy only (`fake-agy-login.mjs`, run on the host PTY): never a real `agy login`. Its token
// file holds fixed fake bytes; its account is Person@Example.com.
const FAKE = fileURLToPath(
  new URL("../../../../packages/harness/testing/fake-agy-login.mjs", import.meta.url),
);
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const EMAIL = "Person@Example.com";
const NAME = "person-example-com";
const KEY = agyAccountKey(EMAIL);

let t: Awaited<ReturnType<typeof makeTestApp>> | undefined;
let drive = createFakeDrive();
afterEach(async () => {
  await t?.app.agySignIn.close();
  await t?.close();
  t = undefined;
});

async function boot(o: { agy?: boolean } = {}) {
  drive = createFakeDrive();
  t = await makeTestApp({
    drive,
    ...(o.agy === false ? {} : { env: { BROWNIE_AGY_BIN: FAKE } }),
    harnesses: { claude: { driver: new FakeDriver() } },
  });
  const me = await signUp(t.app);
  return { app: t.app, cookie: me.cookie, userId: me.user.id };
}

const call = (cookie: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) => {
  if (!t) throw new Error("no app");
  return t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
};

describe("agy sign-in routes", () => {
  it("every route requires a signed-in user", async () => {
    const { app } = await boot({ agy: false });
    for (const [method, url] of [
      ["GET", "/api/agy-sign-in"],
      ["POST", "/api/agy-sign-in"],
      ["POST", "/api/agy-sign-in/code"],
      ["DELETE", "/api/agy-sign-in"],
    ] as const)
      expect((await app.inject({ method, url, payload: {} })).statusCode).toBe(401);
  });

  it("an agent can't start a Google sign-in", async () => {
    const { app } = await boot({ agy: false });
    const agent = await t?.seedAgent({ handle: "dev" });
    if (!agent) throw new Error("no agent");
    const { token } = app.agentTokens.mint(agent.id);
    const r = await app.inject({
      method: "POST",
      url: "/api/agy-sign-in",
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(r.statusCode).toBe(401);
  });

  it("is unavailable when agy isn't installed", async () => {
    const { cookie } = await boot({ agy: false });
    expect((await call(cookie, "GET", "/api/agy-sign-in")).json()).toEqual({
      available: false,
      attempt: { state: "idle" },
    });
    const r = await call(cookie, "POST", "/api/agy-sign-in", {});
    expect(r.statusCode).toBe(503);
    expect(r.json().error.message).toBe("Sign-in needs Antigravity on the server.");
  });

  it("refuses a Google credential with a pasted value (400, sign-in only)", async () => {
    const { cookie } = await boot({ agy: false });
    const r = await call(cookie, "POST", "/api/credentials", {
      name: "gem",
      harness: "antigravity",
      kind: "google",
      value: "0123456789abcdef",
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatchObject({
      code: "credential_sign_in_only",
      message: "Google accounts are added by signing in.",
    });
    expect((await call(cookie, "GET", "/api/credentials")).json().credentials).toEqual([]);
  });

  it.skipIf(!hasPython)(
    "start, code, view, cancel round trip with the fake agy",
    async () => {
      const { cookie, userId } = await boot();
      expect((await call(cookie, "GET", "/api/agy-sign-in")).json()).toEqual({
        available: true,
        attempt: { state: "idle" },
      });
      const s = await call(cookie, "POST", "/api/agy-sign-in", {});
      expect(s.statusCode).toBe(200);
      expect(s.json().attempt).toMatchObject({
        state: "waiting_code",
        url: "https://accounts.example.com/o/oauth2/auth?x=1",
      });
      expect((await call(cookie, "GET", "/api/agy-sign-in")).json().attempt.state).toBe(
        "waiting_code",
      );
      const c = await call(cookie, "POST", "/api/agy-sign-in/code", {
        code: "https://antigravity.google/oauth-callback?code=good-code&state=x",
      });
      expect(c.statusCode).toBe(200);
      expect(c.json().attempt).toMatchObject({
        state: "done",
        email: EMAIL,
        outcome: "added",
        credential: { name: NAME, harness: "antigravity", kind: "google" },
      });
      const [row] = await (t as NonNullable<typeof t>).db
        .select()
        .from(schema.credentials)
        .where(eq(schema.credentials.name, NAME));
      expect(row).toMatchObject({ accountKey: KEY, valueEnc: null, createdBy: userId });
      expect((await drive.read(agyAccountTokenFile(KEY)))?.body.toString()).toBe(
        '{"fake":"agy-token"}\n',
      );
      // Verify runs the fake's `agy login --status` on a copy of the stored token: still signed in.
      const v = await call(cookie, "POST", `/api/credentials/${NAME}/verify`);
      expect(v.json().credential).toMatchObject({ rejected: false, lastError: null });

      // Cancel: a second attempt, then DELETE, and the view is idle again.
      const again = await call(cookie, "POST", "/api/agy-sign-in", {});
      expect(again.json().attempt.state).toBe("waiting_code");
      expect((await call(cookie, "DELETE", "/api/agy-sign-in")).statusCode).toBe(204);
      expect((await call(cookie, "GET", "/api/agy-sign-in")).json().attempt).toEqual({
        state: "idle",
      });
      expect((await call(cookie, "DELETE", "/api/agy-sign-in")).statusCode).toBe(204);
    },
    60_000,
  );

  it.skipIf(!hasPython)(
    "another user can't see or submit to my attempt",
    async () => {
      const { app, cookie } = await boot();
      const other = (await signUp(app)).cookie;
      await call(cookie, "POST", "/api/agy-sign-in", {});
      expect((await call(other, "GET", "/api/agy-sign-in")).json().attempt).toEqual({
        state: "idle",
      });
      const r = await call(other, "POST", "/api/agy-sign-in/code", { code: "good-code" });
      expect(r.statusCode).toBe(404);
      expect(r.json().error.code).toBe("sign_in_not_found");
      await call(other, "DELETE", "/api/agy-sign-in");
      expect((await call(cookie, "GET", "/api/agy-sign-in")).json().attempt.state).toBe(
        "waiting_code",
      );
    },
    60_000,
  );

  it.skipIf(!hasPython)(
    "the view never holds token bytes",
    async () => {
      const { cookie } = await boot();
      const bodies: string[] = [];
      const keep = async (p: ReturnType<typeof call>) => {
        const r = await p;
        bodies.push(r.body);
        return r;
      };
      await keep(call(cookie, "POST", "/api/agy-sign-in", {}));
      await keep(call(cookie, "POST", "/api/agy-sign-in/code", { code: "good-code" }));
      await keep(call(cookie, "GET", "/api/agy-sign-in"));
      expect(bodies.at(-1)).toContain('"state":"done"');
      for (const b of bodies) {
        expect(b).not.toContain("agy-token");
        expect(b).not.toContain("fake");
        expect(b).not.toContain("good-code");
        expect(b).not.toContain(KEY);
      }
    },
    60_000,
  );

  // T-23 spec §16 M3 (CPO 8): Sign in again is only for the person who added the Google sign-in.
  it("replace on another person's (or nobody's) Google sign-in is refused (403) before anything runs", async () => {
    const { app, cookie } = await boot();
    const other = await signUp(app);
    const db = (t as NonNullable<typeof t>).db;
    for (const [id, name, createdBy] of [
      ["c-theirs", "their-google", other.user.id],
      ["c-orphan", "orphan-google", null],
    ] as const)
      await db.insert(schema.credentials).values({
        id,
        name,
        harness: "antigravity",
        kind: "google",
        valueEnc: null,
        accountKey: agyAccountKey(`${name}@example.com`),
        createdBy,
      });
    for (const name of ["their-google", "orphan-google"]) {
      const r = await call(cookie, "POST", "/api/agy-sign-in", { replace: name });
      expect(r.statusCode).toBe(403);
      expect(r.json().error.code).toBe("credential_not_yours");
    }
    expect((await call(cookie, "GET", "/api/agy-sign-in")).json().attempt).toEqual({
      state: "idle",
    });
  });

  it("replace on a credential that isn't a Google sign-in is refused (409); a missing one 404", async () => {
    const { cookie } = await boot();
    await (t as NonNullable<typeof t>).db.insert(schema.credentials).values({
      id: "c-key",
      name: "gem-key",
      harness: "antigravity",
      kind: "api_key",
      valueEnc: Buffer.from("x"),
    });
    const r = await call(cookie, "POST", "/api/agy-sign-in", { replace: "gem-key" });
    expect(r.statusCode).toBe(409);
    expect(
      (await call(cookie, "POST", "/api/agy-sign-in", { replace: "nothing" })).statusCode,
    ).toBe(404);
  });
});
