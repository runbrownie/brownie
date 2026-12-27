import { beforeEach, describe, expect, test } from "vitest";
import { buildAgentEnv } from "../../agents/runtime-spec.ts";
import { DriveError } from "../../drive/client.ts";
import {
  AGY_TOKEN_ACCOUNT_FILE,
  AGY_TOKEN_FILE,
  agyAccountFolder,
  agyAccountTokenFile,
} from "../../drive/layout.ts";
import { createFakeDrive } from "../../drive/testing/fake-drive.ts";
import { AccountLostError, WorkspaceError } from "../../workspace/errors.ts";
import {
  checkAgyAccountFile,
  deliverAgyCredential,
  noAgyCredentialsMessage,
  syncAgyTokenLink,
} from "./credential.ts";

const KEY = "AIzaFAKE-credential-test";

test("an api key delivers GEMINI_API_KEY and drops GOOGLE_/GEMINI_ yaml env", () => {
  const delivery = deliverAgyCredential({ kind: "api_key", value: KEY });
  expect(delivery.env).toEqual({ GEMINI_API_KEY: KEY });
  const env = buildAgentEnv(
    { PATH: "/usr/bin" },
    {
      harnessEnv: { BROWNIE_AGY_HOME: "/h" },
      credential: delivery,
      env: {
        GEMINI_API_KEY: "AIzaFAKE-from-yaml",
        GEMINI_MODEL: "x",
        GOOGLE_API_KEY: "AIzaFAKE-other",
        GOOGLE_CLOUD_PROJECT: "p",
        MY_GOOGLE_THING: "kept",
        LOG: "debug",
      },
      listenerUrl: "http://127.0.0.1:1",
      agentToken: "tok",
    },
  );
  expect(env.GEMINI_API_KEY).toBe(KEY);
  expect(Object.keys(env).filter((k) => /^(GOOGLE|GEMINI)_/.test(k))).toEqual(["GEMINI_API_KEY"]);
  expect(env.MY_GOOGLE_THING).toBe("kept");
  expect(env.LOG).toBe("debug");
});

test("a Google sign-in delivers no env and hides every GOOGLE_/GEMINI_ name", () => {
  const delivery = deliverAgyCredential({ kind: "google", accountKey: "0123456789abcdef" });
  expect(delivery.env).toEqual({});
  const env = buildAgentEnv(
    {},
    {
      harnessEnv: {},
      credential: delivery,
      env: { GEMINI_API_KEY: "AIzaFAKE-yaml" },
      listenerUrl: "http://127.0.0.1:1",
      agentToken: "tok",
    },
  );
  expect(env.GEMINI_API_KEY).toBeUndefined();
});

test("a kind Antigravity doesn't take is refused without its value", () => {
  expect(() => deliverAgyCredential({ kind: "oauth_token", value: KEY })).toThrow(
    "Antigravity has no Claude tokens.",
  );
  expect(() => deliverAgyCredential({ kind: "api_key" })).toThrow();
  expect(noAgyCredentialsMessage("google")).toBe("Antigravity has no Google accounts.");
  expect(noAgyCredentialsMessage("api_key")).toBe("Antigravity has no Gemini API keys.");
});

// Spec §8, Review Focus 4: the token link at start. Fake token bytes only, on a fake drive.
const ACCOUNT_KEY = "0123456789abcdef";
const GEMINI = "/agents/dev/.agy-home";
const LINK = `${GEMINI}/${AGY_TOKEN_FILE}`;
const tokenBytes = (s: string) => Buffer.from(`{"fake":"agy-token-${s}"}\n`);

describe("the token link", () => {
  let drive: ReturnType<typeof createFakeDrive>;
  let logged: { o: object; msg: string }[];
  const log = { info: (o: object, msg: string) => void logged.push({ o, msg }) };
  beforeEach(() => {
    drive = createFakeDrive();
    logged = [];
  });

  const check = () =>
    checkAgyAccountFile(
      drive.within(["/agents/dev"]),
      drive.within([agyAccountFolder(ACCOUNT_KEY)]),
      ACCOUNT_KEY,
    );

  /** As a start does: with the agent's folder's client and, on a sign-in, its account's. */
  const sync = (key: string | undefined) =>
    syncAgyTokenLink(
      drive.within(["/agents/dev"]),
      key === undefined ? undefined : drive.within([agyAccountFolder(key)]),
      GEMINI,
      key,
      log,
    );

  test("a google start links the gemini dir's token file to the account's", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("one"));
    const etag = await check();
    expect(etag).toBe((await drive.stat(agyAccountTokenFile(ACCOUNT_KEY)))?.etag);
    expect((await sync(ACCOUNT_KEY)).link).toBe("linked");
    expect(await drive.stat(LINK)).toMatchObject({
      kind: "link",
      linkTarget: agyAccountTokenFile(ACCOUNT_KEY),
    });
    // agy's refresh through the link reaches the account's file.
    await drive.write(LINK, tokenBytes("two"));
    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(tokenBytes("two"));
    expect((await sync(ACCOUNT_KEY)).link).toBe("kept");
    expect(logged).toEqual([]);
  });

  test("a replaced link (plain file) is restored, newer bytes kept, logged google.link_restored", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("old"));
    await sync(ACCOUNT_KEY);
    // agy's atomic rewrite while running: a new file renamed over the link.
    await drive.unlink(LINK);
    await drive.write(LINK, tokenBytes("newer"));

    expect((await sync(ACCOUNT_KEY)).link).toBe("restored");

    expect(await drive.stat(LINK)).toMatchObject({
      kind: "link",
      linkTarget: agyAccountTokenFile(ACCOUNT_KEY),
    });
    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(tokenBytes("newer"));
    expect(logged).toEqual([{ o: { account: ACCOUNT_KEY }, msg: "google.link_restored" }]);
    // Never the bytes.
    expect(JSON.stringify(logged)).not.toContain("agy-token");
  });

  test("a replaced link older than the account's file (signed in again since) keeps the account's bytes", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("old"));
    await sync(ACCOUNT_KEY);
    await drive.unlink(LINK);
    await drive.write(LINK, tokenBytes("refreshed"));
    await new Promise((r) => setTimeout(r, 5));
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("signed-in-again"));

    expect((await sync(ACCOUNT_KEY)).link).toBe("restored");

    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(
      tokenBytes("signed-in-again"),
    );
    expect(await drive.stat(LINK)).toMatchObject({ kind: "link" });
  });

  test("a plain file left from another account is dropped, never copied into this one's", async () => {
    const OTHER = "fedcba9876543210";
    await drive.write(agyAccountTokenFile(OTHER), tokenBytes("a-old"));
    await sync(OTHER);
    // agy refreshed A's token by renaming a file over the link, then the agent was moved to B.
    await drive.unlink(LINK);
    await new Promise((r) => setTimeout(r, 5));
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("b"));
    await new Promise((r) => setTimeout(r, 5));
    await drive.write(LINK, tokenBytes("a-newer"));

    expect((await sync(ACCOUNT_KEY)).link).toBe("restored");

    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(tokenBytes("b"));
    expect((await drive.read(agyAccountTokenFile(OTHER)))?.body).toEqual(tokenBytes("a-old"));
    expect(await drive.stat(LINK)).toMatchObject({
      kind: "link",
      linkTarget: agyAccountTokenFile(ACCOUNT_KEY),
    });
  });

  test("a plain file whose account isn't known (no record) is dropped, never copied", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("b"));
    await new Promise((r) => setTimeout(r, 5));
    await drive.write(LINK, tokenBytes("unknown"));

    expect((await sync(ACCOUNT_KEY)).link).toBe("restored");

    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(tokenBytes("b"));
    // The record names the account only, never token bytes.
    const record = (await drive.read(`${GEMINI}/${AGY_TOKEN_ACCOUNT_FILE}`))?.body.toString();
    expect(record).toBe(ACCOUNT_KEY);
  });

  test("a link planted where the record goes is replaced, never written through", async () => {
    const elsewhere = "/accounts/antigravity/fedcba9876543210/.gemini/elsewhere";
    await drive.write(elsewhere, tokenBytes("other"));
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("b"));
    await drive.link(`${GEMINI}/${AGY_TOKEN_ACCOUNT_FILE}`, elsewhere);

    await sync(ACCOUNT_KEY);

    expect((await drive.read(elsewhere))?.body).toEqual(tokenBytes("other"));
    expect(await drive.stat(`${GEMINI}/${AGY_TOKEN_ACCOUNT_FILE}`)).toMatchObject({ kind: "file" });
  });

  test("the result carries the account file's etag after any write-back", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("old"));
    const r1 = await sync(ACCOUNT_KEY);
    expect(r1.etag).toBe((await drive.stat(agyAccountTokenFile(ACCOUNT_KEY)))?.etag);
    await drive.unlink(LINK);
    await drive.write(LINK, tokenBytes("newer"));
    const before = await check();

    const r2 = await sync(ACCOUNT_KEY);

    const after = (await drive.stat(agyAccountTokenFile(ACCOUNT_KEY)))?.etag;
    expect(after).not.toBe(before);
    expect(r2).toEqual({ link: "restored", etag: after });
  });

  test("a missing account file fails the start as lost sign-in", async () => {
    const err = await check().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountLostError);
    expect(err).toMatchObject({ kind: "google", accountKey: ACCOUNT_KEY, etag: undefined });
    expect((err as Error).message).not.toContain(ACCOUNT_KEY);
    await expect(sync(ACCOUNT_KEY)).rejects.toBeInstanceOf(WorkspaceError);
    expect(await drive.stat(LINK)).toBeUndefined();
  });

  test.each([
    ["account's folder", agyAccountFolder(ACCOUNT_KEY)],
    ["folder in it", `${agyAccountFolder(ACCOUNT_KEY)}/.gemini`],
  ])("a refusal in the %s is not a lost sign-in", async (_, at) => {
    await drive.write("/elsewhere/x/f", Buffer.from("x"));
    await drive.link(at, "/elsewhere/x");
    const err = await check().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({
      code: "outside_folder",
      folders: [agyAccountFolder(ACCOUNT_KEY)],
    });
  });

  test("a token file that is a link, in the account's own folder, is a lost sign-in", async () => {
    await drive.write("/elsewhere/x", Buffer.from("x"));
    await drive.link(agyAccountTokenFile(ACCOUNT_KEY), "/elsewhere/x");
    await expect(check()).rejects.toBeInstanceOf(AccountLostError);
  });

  test("a drive that doesn't answer is not a lost sign-in", async () => {
    const down = new DriveError(503, "drive_error", "down");
    drive.read = async () => {
      throw down;
    };
    await expect(check()).rejects.toBe(down);
  });

  test("an api_key start removes a stale token link", async () => {
    await drive.write(agyAccountTokenFile(ACCOUNT_KEY), tokenBytes("one"));
    await sync(ACCOUNT_KEY);

    expect((await sync(undefined)).link).toBe("none");

    expect(await drive.stat(LINK)).toBeUndefined();
    expect(await drive.stat(`${GEMINI}/${AGY_TOKEN_ACCOUNT_FILE}`)).toBeUndefined();
    // The account's own file is untouched.
    expect((await drive.read(agyAccountTokenFile(ACCOUNT_KEY)))?.body).toEqual(tokenBytes("one"));
  });
});
