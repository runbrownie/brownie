import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import type { ChatAction } from "@brownie/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { makeTestApp } from "../test/helpers.ts";

/**
 * Spec §6.2, vis §8: a Chief of Staff's kit write that grants a secret stores one row per change, not one per carrier.
 * The carriers are counted and named as the Chief of Staff's owner sees them: another human's Chief of Staff carrying
 * the kit is neither counted nor named.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
let chiefToken: string;
let ownerId: string;
const HIDDEN = "dana-chief-of-staff";

const call = async (name: string, args: object) => {
  const r = await callTool(url, chiefToken, name, args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
const actionRows = () =>
  t.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.kind, "system"), eq(schema.messages.notice, "chat_action")))
    .orderBy(schema.messages.createdAt, schema.messages.id);
const added = async (fn: () => Promise<unknown>): Promise<ChatAction[]> => {
  const before = new Set((await actionRows()).map((r) => r.id));
  await fn();
  return (await actionRows()).filter((r) => !before.has(r.id)).map((r) => r.action as ChatAction);
};
const writeKitYaml = async (name: string, content: string) => {
  const base = (await call("get_kit", { name })).json.files["kit.yaml"]?.hash ?? null;
  const r = await call("write_kit_file", { name, file: "kit.yaml", content, base_hash: base });
  expect(r.err, r.text).toBe(false);
};
const chiefOf = async (handle: string, owner: string, kits: string[] = []) => {
  const a = await t.seedAgent({
    handle,
    reportsTo: owner,
    yaml: { runner: "this-machine-docker", kits },
  });
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, a.id));
  return a;
};

beforeAll(async () => {
  t = await makeTestApp();
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  ownerId = (await t.signUpUser({ handle: "or", name: "Or Levi" })).user.id;
  const danaId = (await t.signUpUser({ handle: "dana", name: "Dana" })).user.id;
  for (const [key, displayName] of [
    ["gh-token", "GitHub token"],
    ["npm-token", "npm token"],
  ] as const) {
    const id = randomUUID();
    await t.db
      .insert(schema.secrets)
      .values({ id, key, displayName, valueEnc: t.app.vault.seal("unused", `secrets:${id}`) });
  }
  const chief = await chiefOf("or-chief-of-staff", ownerId);
  chiefToken = t.app.agentTokens.mint(chief.id).token;
  // Another human's Chief of Staff: it carries `default` and the `solo` kit, and Or's Chief of Staff can't see it.
  expect((await call("create_kit", { name: "solo" })).err).toBe(false);
  await chiefOf(HIDDEN, danaId, ["solo"]);
  // With Or's Chief of Staff, 12 live agents Or can see.
  for (let i = 1; i <= 11; i++)
    await t.seedAgent({
      handle: `dev-${i}`,
      reportsTo: ownerId,
      yaml: { runner: "this-machine-docker" },
    });
});
afterAll(async () => t.close());

const noHiddenHandle = (rows: ChatAction[]) => {
  for (const r of rows) expect(JSON.stringify(r)).not.toContain(HIDDEN);
};

test("a secret added to the default kit stores one row for every visible carrier, not one per carrier", async () => {
  const rows = await added(() =>
    writeKitYaml("default", "description: Every agent\nsecrets:\n  GH_TOKEN: gh-token\n"),
  );
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "kit_updated",
      subjectKind: "kit",
      subject: "default",
      effect: "Granted GitHub token to kit default (12 agents)",
      detail: "secrets",
      change: "secret_granted",
      object: "GitHub token",
      handle: null,
      target: { kind: "kit", name: "default" },
      count: 12,
    }),
  ]);
  expect(rows[0]?.carrierRef ?? null).toBeNull();
  noHiddenHandle(rows);
});

test("a kit with one visible carrier names it and links it; another human's Chief of Staff carrying it is not counted", async () => {
  const solo = await t.seedAgent({
    handle: "solo-dev",
    reportsTo: ownerId,
    yaml: { runner: "this-machine-docker", kits: ["solo"] },
  });
  const rows = await added(() =>
    writeKitYaml("solo", "description: Solo\nsecrets:\n  NPM_TOKEN: npm-token\n"),
  );
  expect(rows).toEqual([
    expect.objectContaining({
      verb: "kit_updated",
      subject: "solo",
      effect: "Granted npm token to @solo-dev",
      detail: "secrets",
      carrierRef: await t.refOf(solo.handle),
      change: "secret_granted",
      object: "npm token",
      handle: null,
      target: { kind: "agent", ref: await t.refOf(solo.handle), handle: solo.handle },
      count: null,
    }),
  ]);
  noHiddenHandle(rows);
});
