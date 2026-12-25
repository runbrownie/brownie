import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGY_GOOGLE_CONSENT,
  agyDuplicateCopy,
  type CredentialSummary,
  googleAddedByNote,
} from "@brownie/shared";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AgyLogin, type AgyStore, agyAccountKey, parseAgyPrompt } from "./login.ts";
import { type AgyLoginPty, startAgyLoginPty } from "./pty.ts";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const parent = mkdtempSync(path.join(tmpdir(), "bwn-agy-login-test-"));
afterAll(() => rm(parent, { recursive: true, force: true }));

const FAKE = fileURLToPath(
  new URL("../../../../../../packages/harness/testing/fake-agy-login.mjs", import.meta.url),
);
const PROMPT =
  "Open this URL in a browser to sign in with Google:\r\n\r\n" +
  "  https://accounts.example.com/o/oauth2/auth?x=1\r\n\r\n" +
  "Paste the authorization code (or full callback URL) and press Enter: ";
const EMAIL = "Person@Example.com";
const KEY = createHash("sha256").update("person@example.com").digest("hex").slice(0, 16);
const TTL = 10 * 60_000;
const T0 = Date.parse("2026-12-24T10:00:00.000Z");

const credential = (name: string): CredentialSummary => ({
  name,
  harness: "antigravity",
  kind: "google",
  lastVerifiedAt: null,
  lastError: null,
  expiresAt: null,
  rejected: false,
  usedBy: [],
  archivedUsedBy: [],
  profilesUsing: 0,
  rateLimit: null,
  createdBy: "u1",
  createdAt: "2026-12-24T10:00:00.000Z",
});

/** A PtyRun scripted from fake-agy-login.mjs's output through AGY_LOGIN_SCRIPT, echo included. */
function scriptedPty(o: { token?: Buffer } = {}) {
  const listeners: ((s: string) => void)[] = [];
  const held: string[] = [];
  const writes: string[] = [];
  let killed = false;
  let resolveExit!: (v: { code: number | null }) => void;
  const exit = new Promise<{ code: number | null }>((r) => {
    resolveExit = r;
  });
  const emit = (s: string) => {
    if (listeners.length === 0) held.push(s);
    else for (const cb of listeners) cb(s);
  };
  const pty: AgyLoginPty & { writes: string[]; killed(): boolean } = {
    dir: "/nonexistent",
    exit,
    writes,
    killed: () => killed,
    onData(cb) {
      listeners.push(cb);
      for (const s of held.splice(0)) cb(s);
    },
    write(s) {
      writes.push(s);
      setImmediate(() => {
        if (killed) return;
        emit(s.replace(/\n$/, "\r\n"));
        const line = s.replace(/\n$/, "");
        if (line.trim() === "good-code" || line.includes("code=good-code")) {
          emit(
            `\r\nBWN-STATUS\r\nSigned in as ${EMAIL} (Google OAuth).\r\n` +
              "BWN-STATUS-EXIT 0\r\nBWN-TOKEN yes\r\n",
          );
        } else {
          emit("Invalid code\r\n");
          resolveExit({ code: 1 });
        }
      });
    },
    kill() {
      if (killed) return;
      killed = true;
      resolveExit({ code: null });
    },
    readToken: async () => o.token,
  };
  setImmediate(() => emit(PROMPT));
  return pty;
}

type StoreCall = Parameters<AgyStore>[0];

function harness(o: { startPty?: () => Promise<AgyLoginPty>; store?: AgyStore } = {}) {
  const logs: { o: object; m: string }[] = [];
  const stored: StoreCall[] = [];
  const ptys: ReturnType<typeof scriptedPty>[] = [];
  let now = T0;
  const login = new AgyLogin({
    startPty:
      o.startPty ??
      (async () => {
        const p = scriptedPty({ token: Buffer.from('{"fake":"agy-token"}\n') });
        ptys.push(p);
        return p;
      }),
    store:
      o.store ??
      (async (r) => {
        stored.push(r);
        return { outcome: "added", credential: credential(r.email) };
      }),
    now: () => now,
    log: { info: (lo: object, m: string) => logs.push({ o: lo, m }) },
    ttlMs: TTL,
  });
  logins.push(login);
  return {
    login,
    logs,
    stored,
    ptys,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const logins: AgyLogin[] = [];
afterEach(async () => {
  await Promise.all(logins.splice(0).map((l) => l.close()));
});

describe("parseAgyPrompt", () => {
  it("finds the first https line after the Google prompt, through terminal codes", () => {
    expect(parseAgyPrompt(`\x1b[1m${PROMPT}\x1b[0m`)).toEqual({
      url: "https://accounts.example.com/o/oauth2/auth?x=1",
    });
    expect(parseAgyPrompt("https://accounts.example.com/o/oauth2/auth?x=1\r\n")).toBeNull();
    // The URL line isn't finished yet.
    expect(
      parseAgyPrompt(
        "Open this URL in a browser to sign in with Google:\r\n\r\n  https://accounts.example.com/o/oa",
      ),
    ).toBeNull();
    expect(
      parseAgyPrompt(
        "Open this URL in a browser to sign in with Google:\r\n\r\n  http://accounts.example.com/x\r\n",
      ),
    ).toBeNull();
  });
});

describe("AgyLogin", () => {
  it("start shows the URL from the line after the Google prompt", async () => {
    const { login, ptys } = harness();
    const v = await login.start("u1", {});
    expect(v).toEqual({
      state: "waiting_code",
      url: "https://accounts.example.com/o/oauth2/auth?x=1",
      expiresAt: new Date(T0 + TTL).toISOString(),
    });
    expect(login.view("u1")).toEqual(v);
    expect(ptys).toHaveLength(1);
    expect(login.view("someone-else")).toEqual({ state: "idle" });
  });

  it("a good code: checking, then done with the email and an added credential", async () => {
    const { login, stored, ptys, logs } = harness();
    await login.start("u1", { replace: "Old name" });
    const p = login.submit("u1", "good-code");
    expect(login.view("u1")).toEqual({ state: "checking" });
    const v = await p;
    expect(v).toEqual({
      state: "done",
      credential: credential(EMAIL),
      email: EMAIL,
      outcome: "added",
    });
    expect(ptys[0]?.writes).toEqual(["good-code\n"]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      userId: "u1",
      accountKey: KEY,
      email: EMAIL,
      replace: "Old name",
    });
    expect(stored[0]?.bytes.toString()).toBe('{"fake":"agy-token"}\n');
    expect(ptys[0]?.killed()).toBe(true);
    // The key is logged, never the email.
    expect(JSON.stringify(logs)).toContain(KEY);
    expect(JSON.stringify(logs).toLowerCase()).not.toContain("person@example.com");
  });

  it("a duplicate account fails with the existing credential's name, the PTY killed", async () => {
    const { login, ptys } = harness({ store: async () => ({ duplicate: "Work Google" }) });
    await login.start("u1", {});
    expect(await login.submit("u1", "good-code")).toEqual({
      state: "failed",
      reason: "duplicate",
      name: "Work Google",
    });
    expect(ptys[0]?.killed()).toBe(true);
  });

  // T-23 spec §16 M3 (CPO 9): an account someone else added names that person, never their credential.
  it("a duplicate another person added fails naming that person, or nobody when they can't be named", async () => {
    for (const [addedBy, view] of [
      ["Sam", { state: "failed", reason: "duplicate", addedBy: "Sam" }],
      [null, { state: "failed", reason: "duplicate" }],
    ] as const) {
      const { login, ptys } = harness({
        store: async () => ({ duplicate: "Work Google", addedBy }),
      });
      await login.start("u1", {});
      expect(await login.submit("u1", "good-code")).toEqual(view);
      expect(ptys[0]?.killed()).toBe(true);
    }
  });

  it("the duplicate copy reads for each case (CPO)", () => {
    expect(agyDuplicateCopy({ name: "work" })).toBe(
      "This Google account is already added as work.",
    );
    expect(agyDuplicateCopy({ addedBy: "Sam" })).toBe(
      "This Google account was already added by Sam.",
    );
    expect(agyDuplicateCopy({})).toBe("This Google account is already added.");
    expect(AGY_GOOGLE_CONSENT).toBe(
      "Only your agents can use this account. Google's terms don't allow sharing one person's plan.",
    );
    expect(googleAddedByNote("Or")).toBe("Added by Or · only their agents can use it");
  });

  it("signing in again with a different account fails with account_mismatch, the PTY killed", async () => {
    const { login, ptys } = harness({ store: async () => ({ mismatch: true }) });
    await login.start("u1", { replace: "Old name" });
    expect(await login.submit("u1", "good-code")).toEqual({
      state: "failed",
      reason: "account_mismatch",
    });
    expect(ptys[0]?.killed()).toBe(true);
  });

  it.skipIf(!hasPython)(
    "a full callback URL is written as given and never logged",
    async () => {
      const writes: string[] = [];
      const { login, logs, stored } = harness({
        startPty: async () => {
          const run = await startAgyLoginPty({
            dockerReady: () => false,
            docker: async () => {
              throw new Error("not used");
            },
            host: () => ({ bin: FAKE, parent }),
          });
          const write = run.write.bind(run);
          return {
            ...run,
            write: (s: string) => {
              writes.push(s);
              write(s);
            },
          };
        },
      });
      await login.start("u1", {});
      const pasted =
        "https://antigravity.example.com/oauth-callback?state=s1&code=good-code&scope=openid";
      const v = await login.submit("u1", pasted);
      expect(v).toMatchObject({ state: "done", email: EMAIL, outcome: "added" });
      expect(writes).toEqual([`${pasted}\n`]);
      expect(stored[0]?.bytes.length).toBeGreaterThan(0);
      const logged = JSON.stringify(logs);
      expect(logged).not.toContain("code=");
      expect(logged).not.toContain("good-code");
      expect(logged).not.toContain("oauth-callback");
      expect(logged.toLowerCase()).not.toContain("person@example.com");
    },
    30_000,
  );

  it.skipIf(!hasPython)(
    "status 0 with no token file → incomplete, store not called",
    async () => {
      // An agy bump that renamed the token file: --status still says signed in.
      const dir = path.join(parent, "renamed-bin");
      mkdirSync(dir, { recursive: true });
      const bin = path.join(dir, "agy");
      writeFileSync(
        bin,
        `#!/bin/sh\nFAKE_AGY_TOKEN_FILE=renamed exec '${process.execPath}' '${FAKE}' "$@"\n`,
      );
      chmodSync(bin, 0o755);
      let run: AgyLoginPty | undefined;
      const { login, stored, logs } = harness({
        startPty: async () => {
          run = await startAgyLoginPty({
            dockerReady: () => false,
            docker: async () => {
              throw new Error("not used");
            },
            host: () => ({ bin, parent }),
          });
          return run;
        },
      });
      await login.start("u1", {});
      expect(await login.submit("u1", "good-code")).toEqual({
        state: "failed",
        reason: "incomplete",
      });
      expect(stored).toEqual([]);
      await run?.exit; // killed: the HOME is gone
      expect(JSON.stringify(logs)).toContain("incomplete");
    },
    30_000,
  );

  it("a wrong code → code_rejected", async () => {
    const { login, stored, ptys, logs } = harness();
    await login.start("u1", {});
    expect(await login.submit("u1", "bad-code-123")).toEqual({
      state: "failed",
      reason: "code_rejected",
    });
    expect(stored).toEqual([]);
    expect(ptys[0]?.killed()).toBe(true);
    expect(JSON.stringify(logs)).not.toContain("bad-code-123");
    expect(login.view("u1")).toEqual({ state: "failed", reason: "code_rejected" });
  });

  it("past ttl → expired, PTY killed", async () => {
    const { login, ptys, advance } = harness();
    await login.start("u1", {});
    advance(TTL - 1);
    login.sweep();
    expect(login.view("u1").state).toBe("waiting_code");
    advance(1);
    login.sweep();
    expect(login.view("u1")).toEqual({ state: "failed", reason: "expired" });
    expect(ptys[0]?.killed()).toBe(true);
    await expect(login.submit("u1", "good-code")).rejects.toMatchObject({ status: 409 });
    expect(ptys[0]?.writes).toEqual([]);
  });

  it("two users get two PTYs; a submit goes to its own", async () => {
    const { login, ptys, stored } = harness();
    await login.start("alice", {});
    await login.start("bob", {});
    expect(ptys).toHaveLength(2);
    const v = await login.submit("alice", "good-code");
    expect(v.state).toBe("done");
    expect(ptys[0]?.writes).toEqual(["good-code\n"]);
    expect(ptys[1]?.writes).toEqual([]);
    expect(ptys[1]?.killed()).toBe(false);
    expect(login.view("bob").state).toBe("waiting_code");
    expect(stored.map((s) => s.userId)).toEqual(["alice"]);
    await expect(login.submit("carol", "good-code")).rejects.toMatchObject({ status: 404 });
  });

  it("the account key is sha256 of the lowercased email, 16 hex", async () => {
    expect(agyAccountKey(EMAIL)).toBe(KEY);
    expect(agyAccountKey("  PERSON@example.COM ")).toBe(KEY);
    expect(KEY).toMatch(/^[0-9a-f]{16}$/);
    const { login, stored } = harness();
    await login.start("u1", {});
    await login.submit("u1", "good-code");
    expect(stored[0]?.accountKey).toBe(KEY);
  });

  it("a paste of more than one line is refused before it reaches the PTY; the attempt keeps waiting", async () => {
    const { login, ptys } = harness();
    await login.start("u1", {});
    for (const bad of ["", "   ", "good-code\nBWN-STATUS", "a\u0003b"])
      await expect(login.submit("u1", bad)).rejects.toMatchObject({
        status: 400,
        message: "Paste the code or the address.",
      });
    expect(ptys[0]?.writes).toEqual([]);
    expect(login.view("u1").state).toBe("waiting_code");
  });

  it("cancel kills the PTY and forgets the attempt", async () => {
    const { login, ptys } = harness();
    await login.start("u1", {});
    login.cancel("u1");
    expect(ptys[0]?.killed()).toBe(true);
    expect(login.view("u1")).toEqual({ state: "idle" });
  });
});
