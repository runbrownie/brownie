import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { schema } from "@brownie/db";
import { type Actor, KIT_LOCAL_REFUSAL, LOCAL_RUNTIME_REFUSAL } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentFolder, EVERYONE } from "../drive/layout.ts";
import { subjectOf } from "../drive/tokens.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { agentActor } from "../principals/agent-actor.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { refOfHandle, seedTestUser, testRef } from "../test/principals.ts";
import { OrgRefusedError } from "./errors.ts";
import {
  type AgentServiceHarness,
  makeAgentServiceHarness,
  updateIdentity,
} from "./testing/agent-service-harness.ts";
import { insertAgent } from "./testing/rows.ts";

let h: AgentServiceHarness;
/** The harness's person "or": the owner of the Chief of Staff "cos-bot" (set once the harness exists). */
let human: Actor;
let hr: Actor;
/** B3 §8.1: a Chief of Staff whose owner is disabled, a plain agent actor that may still archive any agent. */
let chief: Actor;

const body = (handle: string, profile = "dockertpl") => ({
  profile,
  handle,
  reportsTo: "or",
  credential: "work",
});
const rowOf = async (handle: string) => {
  const [r] = await agentRecords(h.db, SYSTEM, eq(schema.principals.handle, handle));
  return r;
};
const refOf = async (handle: string) => {
  const r = await rowOf(handle);
  if (!r) throw new Error(`no agent ${handle}`);
  return r.ref;
};
const asAgent = async (handle: string): Promise<Actor> => {
  const r = await rowOf(handle);
  if (!r) throw new Error(`no agent ${handle}`);
  return { kind: "agent", id: r.id, ref: testRef(r.id), handle };
};
const tpl = (name: string, runtime: "docker" | "local", extra = "") =>
  h.writeProfile(
    name,
    `harness: claude\ndescription: ${name}.\nrunner: ${runtime === "local" ? "this-machine-host" : "this-machine-docker"}\n${extra}`,
  );

beforeAll(async () => {
  h = await makeAgentServiceHarness();
  human = { kind: "human", ref: await refOfHandle(h.db, "or"), handle: "or" };
  await h.addCredential("work");
  await tpl("dockertpl", "docker");
  await tpl("localtpl", "local");
  await h.profiles.scan();
  await h.svc.create(body("hr-bot"), human);
  await h.svc.create(body("target"), human);
  await h.svc.create(body("loc", "localtpl"), human);
  hr = await asAgent("hr-bot");
  // A Chief of Staff of the enabled owner "or", and one whose owner "gone" is disabled.
  await h.svc.create(body("cos-bot"), human);
  await h.svc.create(body("cos-gone"), human);
  await seedTestUser(h.db, "gone");
  await h.sql`update agents set chief_of_staff = true where id = (select id from principals where handle = 'cos-bot')`;
  await h.sql`update agents set chief_of_staff = true, reports_to = (select id from principals where handle = 'gone') where id = (select id from principals where handle = 'cos-gone')`;
  await h.sql`update users set disabled_at = now() where id = (select id from principals where handle = 'gone')`;
  chief = await asAgent("cos-gone");
});
afterAll(() => h.close());
beforeEach(() => {
  h.runtimes.requestRestart.mockClear();
  h.bus.publishAll.mockClear();
});

test("an agent can't archive itself", async () => {
  await expect(h.svc.archive(await refOf("hr-bot"), hr)).rejects.toThrow(
    new OrgRefusedError("Ask a human to archive you."),
  );
  expect((await rowOf("hr-bot"))?.archivedAt).toBeNull();
});

test("an agent can't unarchive a Chief of Staff (to it, ana's is not found); its owner can", async () => {
  await h.svc.create(body("boss"), human);
  const ana = await seedTestUser(h.db, "ana");
  // Archived while still a plain agent: a Chief of Staff can't be archived.
  await h.svc.archive(await refOf("boss"), human);
  await h.sql`update agents set chief_of_staff = true, reports_to = (select id from principals where handle = 'ana') where id = (select id from principals where handle = 'boss')`;
  // Vis §1: another's Chief of Staff is not found, never forbidden.
  await expect(h.svc.unarchive(await refOf("boss"), hr)).rejects.toMatchObject({
    status: 404,
    code: "agent_not_found",
  });
  expect((await rowOf("boss"))?.archivedAt).not.toBeNull();
  const owner: Actor = { kind: "human", ref: ana.ref, handle: ana.handle };
  expect(await h.svc.unarchive(await refOf("boss"), owner)).toMatchObject({ archivedAt: null });
});

test("a Chief of Staff can archive and unarchive an agent that isn't a Chief of Staff; a plain agent archiving or restoring another agent gets the CPO's text", async () => {
  await h.svc.create(body("plain"), human);
  await expect(h.svc.archive(await refOf("plain"), hr)).rejects.toThrow(
    new OrgRefusedError(
      "You can archive only your own sessions, or yourself if you are a session. Ask a human to archive @plain.",
    ),
  );
  expect(await h.svc.archive(await refOf("plain"), chief)).toMatchObject({
    archivedAt: expect.any(String),
  });
  // B3 §8.2: a non-Chief-of-Staff agent may unarchive only its own sessions.
  await expect(h.svc.unarchive(await refOf("plain"), hr)).rejects.toThrow(
    new OrgRefusedError("You can restore only your own sessions. Ask a human to restore @plain."),
  );
  expect((await rowOf("plain"))?.archivedAt).not.toBeNull();
  expect(await h.svc.unarchive(await refOf("plain"), chief)).toMatchObject({ archivedAt: null });
});

const agentFolders = () =>
  existsSync(path.join(h.home, "agents")) ? readdirSync(path.join(h.home, "agents")).sort() : [];

test("an agent can't create a local agent: from a local profile, or by picking runtime local; nothing is created", async () => {
  const before = agentFolders();
  await expect(h.svc.create(body("loc-2", "localtpl"), hr)).rejects.toThrow(
    new OrgRefusedError(LOCAL_RUNTIME_REFUSAL),
  );
  await expect(h.svc.create({ ...body("loc-3"), runner: "this-machine-host" }, hr)).rejects.toThrow(
    new OrgRefusedError(LOCAL_RUNTIME_REFUSAL),
  );
  expect(await rowOf("loc-2")).toBeUndefined();
  expect(await rowOf("loc-3")).toBeUndefined();
  expect(agentFolders()).toEqual(before);
});

test("an agent picking a runner this server lacks is told it doesn't exist, not refused as a local create", async () => {
  await expect(h.svc.create({ ...body("typo-1"), runner: "typo" }, hr)).rejects.toMatchObject({
    status: 400,
    extra: { fields: { runner: "Runner `typo` doesn't exist on this server." } },
  });
  expect(await rowOf("typo-1")).toBeUndefined();
});

test("an agent may pick This machine (Docker) at creation over a local profile", async () => {
  await h.writeProfile("bare", "harness: claude\ndescription: Bare.\n");
  await h.profiles.scan();
  expect(
    await h.svc.create({ ...body("dock-1", "localtpl"), runner: "this-machine-docker" }, hr),
  ).toMatchObject({ runner: { name: "this-machine-docker" } });
  expect(
    await h.svc.create({ ...body("dock-2", "bare"), runner: "this-machine-docker" }, hr),
  ).toMatchObject({
    runner: { name: "this-machine-docker" },
  });
});

test("an agent can't create when the profile parses local though the index says docker", async () => {
  await tpl("drifting", "docker");
  await h.profiles.scan();
  await tpl("drifting", "local"); // edited on disk, not rescanned
  await expect(h.svc.create(body("drift-1", "drifting"), hr)).rejects.toThrow(
    new OrgRefusedError(LOCAL_RUNTIME_REFUSAL),
  );
  expect(await rowOf("drift-1")).toBeUndefined();
});

test("an agent creates from a profile the policy wouldn't let it write: the profile copy is its baseline", async () => {
  await h.writeProfile(
    "rich",
    "harness: claude\ndescription: Rich.\nimage: ghcr.io/acme/agent:1\n",
    {
      "settings.json": '{ "hooks": { "Stop": [] }, "permissions": { "deny": ["Bash(rm)"] } }\n',
    },
  );
  await h.profiles.scan();
  await h.svc.create(body("rich-1", "rich"), hr);
  expect(await rowOf("rich-1")).toBeDefined();
});

// The rules only a human may pass: a regular agent is refused with today's sentence, a Chief of Staff acting for an
// enabled owner passes, and one whose owner is disabled falls back to a regular agent (read fresh, per call).
const actors = [
  ["regular agent refused", "hr-bot", false],
  ["Chief of Staff allowed", "cos-bot", true],
  ["Chief of Staff of a disabled owner refused", "cos-gone", false],
] as const;
const actorFor = async (handle: string) => agentActor(h.db, (await rowOf(handle))?.id as string);

test.each(actors)("create a local-runtime agent: %s", async (_n, who, allowed) => {
  const actor = await actorFor(who);
  const handle = `mk-${who}`;
  if (allowed) {
    // CoS spec §3.3: as its human, so a Claude local create needs no acknowledgement (Claude Code declares no localRisk).
    expect(await h.svc.create(body(handle, "localtpl"), actor)).toMatchObject({
      runner: { name: "this-machine-host" },
    });
    expect(
      await h.svc.create({ ...body(`${handle}-2`), runner: "this-machine-host" }, actor),
    ).toMatchObject({
      runner: { name: "this-machine-host" },
    });
  } else {
    await expect(h.svc.create(body(handle, "localtpl"), actor)).rejects.toThrow(
      new OrgRefusedError(LOCAL_RUNTIME_REFUSAL),
    );
    await expect(
      h.svc.create({ ...body(`${handle}-2`), runner: "this-machine-host" }, actor),
    ).rejects.toThrow(new OrgRefusedError(LOCAL_RUNTIME_REFUSAL));
    expect(await rowOf(handle)).toBeUndefined();
    expect(await rowOf(`${handle}-2`)).toBeUndefined();
  }
});

test.each(actors)("unarchive a local-runtime agent: %s", async (_n, who, allowed) => {
  const actor = await actorFor(who);
  const ref = await refOf("loc");
  await h.svc.archive(ref, human);
  if (allowed) expect(await h.svc.unarchive(ref, actor)).toMatchObject({ archivedAt: null });
  else {
    // B3 §8.2: a regular agent is refused before the local-runtime rule: it may unarchive only its own sessions.
    await expect(h.svc.unarchive(ref, actor)).rejects.toThrow(
      new OrgRefusedError(
        who === "hr-bot"
          ? "You can restore only your own sessions. Ask a human to restore @loc."
          : LOCAL_RUNTIME_REFUSAL,
      ),
    );
    expect((await rowOf("loc"))?.archivedAt).not.toBeNull();
    await h.svc.unarchive(ref, human);
  }
});

test("an agent can't edit, archive or unarchive a local agent", async () => {
  const refused = new OrgRefusedError(LOCAL_RUNTIME_REFUSAL);
  await expect(
    updateIdentity(h.svc, await refOf("loc"), { displayName: "Other" }, hr),
  ).rejects.toThrow(refused);
  await expect(h.svc.archive(await refOf("loc"), chief)).rejects.toThrow(refused);
  await h.svc.archive(await refOf("loc"), human);
  await expect(h.svc.unarchive(await refOf("loc"), chief)).rejects.toThrow(refused);
  await h.svc.unarchive(await refOf("loc"), human);
  expect((await rowOf("loc"))?.displayName).toBe("loc");
});

test("a human can create from a local profile", async () => {
  expect(await h.svc.create(body("loc-h", "localtpl"), human)).toMatchObject({
    runner: { name: "this-machine-host" },
  });
});

test("an agent actor can make a human the manager of a new agent", async () => {
  expect(await h.svc.create({ ...body("top"), reportsTo: "or" }, hr)).toMatchObject({
    reportsTo: { kind: "human", ref: expect.any(String), handle: "or" },
    depth: 0,
  });
  expect((await rowOf("top"))?.reportsTo).toBe("u-or");
});

test("an agent can be created under, and moved to, a human; an unknown or disabled handle is refused with a field error", async () => {
  await seedTestUser(h.db, "sam");
  await h.svc.create(body("under-sam"), human);
  expect(
    await updateIdentity(h.svc, await refOf("under-sam"), { reportsTo: "sam" }, human),
  ).toMatchObject({
    reportsTo: { kind: "human", ref: expect.any(String), handle: "sam" },
  });
  expect(await rowOf("under-sam")).toMatchObject({ reportsTo: "u-sam" });
  await h.sql`update users set disabled_at = now() where id = (select id from principals where handle = 'sam')`;
  const refused = {
    code: "validation_error",
    extra: { fields: { reportsTo: expect.any(String) } },
  };
  await expect(
    updateIdentity(h.svc, await refOf("under-sam"), { reportsTo: "ghost" }, human),
  ).rejects.toMatchObject(refused);
  await expect(
    updateIdentity(h.svc, await refOf("target"), { reportsTo: "sam" }, human),
  ).rejects.toMatchObject(refused);
  await expect(
    h.svc.create({ ...body("never-sam"), reportsTo: "sam" }, human),
  ).rejects.toMatchObject(refused);
  expect(await rowOf("never-sam")).toBeUndefined();
  expect((await rowOf("target"))?.reportsTo).toBe("u-or");
});

test("an agent can't report to itself, and a write that finds its human manager disabled refuses", async () => {
  await h.svc.create(body("self-mgr"), human);
  await expect(
    updateIdentity(h.svc, await refOf("self-mgr"), { reportsTo: "self-mgr" }, human),
  ).rejects.toMatchObject({
    code: "validation_error",
    extra: { fields: { reportsTo: expect.any(String) } },
  });
  // Resolution passed (the user was enabled), then a disable committed before the write: the write refuses.
  await seedTestUser(h.db, "late");
  const plan = await h.svc.planUpdate(await refOf("self-mgr"), { reportsTo: "late" }, human);
  await h.sql`update users set disabled_at = now() where id = (select id from principals where handle = 'late')`;
  await expect(h.db.transaction((tx) => plan.write(tx))).rejects.toMatchObject({
    code: "validation_error",
  });
  expect((await rowOf("self-mgr"))?.reportsTo).toBe("u-or");
});

test("model and effort come from agent.yaml, else null", async () => {
  await h.writeProfile(
    "modeled",
    "harness: claude\ndescription: Modeled.\nmodel: claude-sonnet-4-5\neffort: high\n",
  );
  await h.profiles.scan();
  await h.svc.create(body("mdl-own", "modeled"), human);
  await h.svc.create(body("mdl-none"), human);
  const shown = async (handle: string) => {
    const a = await h.svc.summary(await refOf(handle), SYSTEM);
    return { model: a.model, effort: a.effort };
  };
  expect(await shown("mdl-own")).toEqual({ model: "claude-sonnet-4-5", effort: "high" });
  expect(await shown("mdl-none")).toEqual({ model: null, effort: null });
});

test("description_by names the agent that last wrote the description; a human edit clears it", async () => {
  await updateIdentity(h.svc, await refOf("target"), { description: "by agent" }, hr);
  if (hr.kind !== "agent") throw new Error("hr is an agent");
  expect((await rowOf("target"))?.descriptionBy).toBe(hr.id);
  await updateIdentity(h.svc, await refOf("target"), { description: "by human" }, human);
  expect((await rowOf("target"))?.descriptionBy).toBeNull();
});

const orgFrames = () =>
  h.bus.publishAll.mock.calls
    .map(([m]) => m as { type: string })
    .filter((m) => m.type === "org_action");

test("an agent's create, archive and unarchive publish one org_action each, after the commit", async () => {
  await h.svc.create(body("frame-1"), hr);
  expect(await rowOf("frame-1")).toBeDefined();
  await h.svc.archive(await refOf("frame-1"), chief);
  await h.svc.unarchive(await refOf("frame-1"), chief);
  const frame1 = await refOf("frame-1");
  expect(orgFrames()).toEqual([
    {
      type: "org_action",
      action: "agent_created",
      subjectKind: "agent",
      by: hr.ref,
      subject: frame1,
    },
    {
      type: "org_action",
      action: "agent_archived",
      subjectKind: "agent",
      by: chief.ref,
      subject: frame1,
    },
    {
      type: "org_action",
      action: "agent_unarchived",
      subjectKind: "agent",
      by: chief.ref,
      subject: frame1,
    },
  ]);
});

test("a human's own create, archive and unarchive publish no org_action", async () => {
  await h.svc.create(body("frame-h"), human);
  await h.svc.archive(await refOf("frame-h"), human);
  await h.svc.unarchive(await refOf("frame-h"), human);
  expect(orgFrames()).toEqual([]);
});

test("an archive that changes nothing and a refused create publish no org_action", async () => {
  await h.svc.create(body("frame-n"), human);
  await h.svc.archive(await refOf("frame-n"), human);
  h.bus.publishAll.mockClear();
  await h.svc.archive(await refOf("frame-n"), chief); // already archived
  await expect(h.svc.create(body("loc-4", "localtpl"), hr)).rejects.toBeInstanceOf(OrgRefusedError);
  expect(orgFrames()).toEqual([]);
});

test("an agent actor's create, move and archive name it in the peer events; a human's name nobody", async () => {
  await h.svc.create({ ...body("pe-lead"), reportsTo: "or" }, human);
  await h.svc.create({ ...body("pe-dev"), reportsTo: "pe-lead" }, human);
  await h.svc.create({ ...body("pe-boss"), reportsTo: "or" }, human);
  h.peerEvents.length = 0;
  await h.svc.create({ ...body("pe-pmo"), reportsTo: "pe-lead" }, hr);
  await updateIdentity(h.svc, await refOf("pe-dev"), { reportsTo: "pe-boss" }, hr);
  await h.svc.archive(await refOf("pe-pmo"), chief);
  const [pmo, dev] = [(await rowOf("pe-pmo"))?.id, (await rowOf("pe-dev"))?.id];
  const by = `<@${hr.ref}>`;
  const byOf = (c: unknown) => (c as { by?: string }).by;
  expect(h.peerEvents.map((e) => ({ id: e.id, kind: e.change.kind, by: byOf(e.change) }))).toEqual([
    { id: pmo, kind: "joined", by },
    { id: dev, kind: "moved", by },
    { id: pmo, kind: "left", by: `<@${chief.ref}>` },
  ]);
  h.peerEvents.length = 0;
  await h.svc.create({ ...body("hm-dev"), reportsTo: "pe-lead" }, human);
  expect(h.peerEvents.map((e) => e.change)).toEqual([{ kind: "joined" }]);
});

test("changing a manager re-syncs the drive ACLs of the moved subtree", async () => {
  await h.svc.create({ ...body("acl-lead-a"), reportsTo: "or" }, human);
  await h.svc.create({ ...body("acl-lead-b"), reportsTo: "or" }, human);
  await h.svc.create({ ...body("acl-mover"), reportsTo: "acl-lead-a" }, human);
  await h.svc.create({ ...body("acl-report"), reportsTo: "acl-mover" }, human);

  await updateIdentity(h.svc, await refOf("acl-mover"), { reportsTo: "acl-lead-b" }, human);

  const user = async (handle: string, write: boolean) => ({
    principal: `user:${subjectOf((await rowOf(handle))?.id ?? "", 0)}`,
    write,
  });
  expect(h.drive.acl(agentFolder(await refOf("acl-mover")))).toEqual([
    await user("acl-mover", true),
    await user("acl-lead-b", false),
  ]);
  expect(h.drive.acl(agentFolder(await refOf("acl-report")))).toEqual([
    await user("acl-report", true),
    await user("acl-mover", false),
    await user("acl-lead-b", false),
  ]);
});

test("a create, a manager change and an unarchive wait for the drive", async () => {
  const waits = async (run: () => Promise<unknown>) => {
    const before = h.drive.waiting("setAcl");
    const release = h.drive.hold("setAcl");
    let done = false;
    const change = run().finally(() => {
      done = true;
    });
    try {
      await vi.waitFor(() => expect(h.drive.waiting("setAcl")).toBe(before + 1));
      await new Promise((r) => setTimeout(r, 50));
      expect(done).toBe(false);
    } finally {
      release();
    }
    await change;
  };
  await waits(() => h.svc.create({ ...body("wait-a"), reportsTo: "or" }, human));
  await h.svc.create({ ...body("wait-b"), reportsTo: "or" }, human);
  const ref = await refOf("wait-a");
  const id = (await rowOf("wait-a"))?.id ?? "";
  await waits(() => updateIdentity(h.svc, ref, { reportsTo: "wait-b" }, human));
  await h.svc.archive(ref, human);
  await vi.waitFor(() =>
    expect(h.drive.acl(EVERYONE)?.map((e) => e.principal)).not.toContain(
      `user:${subjectOf(id, 0)}`,
    ),
  );
  await waits(() => h.svc.unarchive(ref, human));
});

test("an agent's create stores its id as description_by; a human's create stores null", async () => {
  if (hr.kind !== "agent") throw new Error("hr is an agent");
  await h.svc.create({ ...body("by-agent"), description: "written" }, hr);
  await h.svc.create({ ...body("by-human"), description: "written" }, human);
  expect((await rowOf("by-agent"))?.descriptionBy).toBe(hr.id);
  expect((await rowOf("by-human"))?.descriptionBy).toBeNull();
  // No body description: the profile's, which a human wrote.
  await h.svc.create(body("by-profile"), hr);
  expect(await rowOf("by-profile")).toMatchObject({
    description: "dockertpl.",
    descriptionBy: null,
  });
});

test("an agent's create from a missing profile gets the human's refusal, and nothing is created", async () => {
  const human_ = await h.svc.create(body("ghost-h", "nosuch"), human).catch((e: unknown) => e);
  const agent_ = await h.svc.create(body("ghost-a", "nosuch"), hr).catch((e: unknown) => e);
  expect(human_).toBeInstanceOf(Error);
  expect((agent_ as Error).message).toBe((human_ as Error).message);
  expect((agent_ as Error).message).not.toContain("Local-runtime");
  expect(await rowOf("ghost-a")).toBeUndefined();
});

test("a rename restarts the agent and its live direct reports; a manager change restarts its reports too", async () => {
  await h.svc.create(body("lead-r"), human);
  await h.svc.create({ ...body("lead-r-rep"), reportsTo: "lead-r" }, human);
  const lead = (await rowOf("lead-r"))?.id;
  const rep = (await rowOf("lead-r-rep"))?.id;
  await updateIdentity(h.svc, await refOf("lead-r"), { handle: "lead-s" }, human);
  expect(h.runtimes.requestRestart.mock.calls.map(([id]) => id).sort()).toEqual([lead, rep].sort());
  h.runtimes.requestRestart.mockClear();
  await updateIdentity(h.svc, await refOf("lead-s"), { reportsTo: "target" }, human);
  expect(h.runtimes.requestRestart.mock.calls.map(([id]) => id).sort()).toEqual([lead, rep].sort());
});

test("a taken handle is refused before any write, with the Configure copy", async () => {
  await expect(
    h.svc.planUpdate(await refOf("target"), { handle: "hr-bot" }, human),
  ).rejects.toMatchObject({ extra: { fields: { handle: "Handle taken." } } });
});

test("a manager in the agent's own subtree is refused with the cycle copy", async () => {
  await h.svc.create(body("cyc-top"), human);
  await h.svc.create({ ...body("cyc-sub"), reportsTo: "cyc-top" }, human);
  await expect(
    updateIdentity(h.svc, await refOf("cyc-top"), { reportsTo: "cyc-sub" }, human),
  ).rejects.toMatchObject({ extra: { fields: { reportsTo: "Can't report to its own report." } } });
});

const addSession = async (
  parent: string,
  handle: string,
  name: string | null,
  displayName: string,
  firstMessage?: string,
) =>
  insertAgent(h.sql, {
    id: `id-${handle}`,
    handle,
    kind: "session",
    reportsTo: (await rowOf(parent))?.id ?? "",
    displayName,
    sessionName: name,
    ...(firstMessage !== undefined ? { firstMessage } : {}),
  });

test("an agent can't be created under, or moved under, a session", async () => {
  await h.svc.create(body("br-parent"), human);
  await addSession("br-parent", "br-parent-pricing", "pricing", "Dev agent · pricing");
  await expect(
    h.svc.create({ ...body("br-kid"), reportsTo: "br-parent-pricing" }, human),
  ).rejects.toMatchObject({ extra: { fields: { reportsTo: FIELD_MSG.chooseManager } } });
  expect(await rowOf("br-kid")).toBeUndefined();
  await expect(
    updateIdentity(h.svc, await refOf("target"), { reportsTo: "br-parent-pricing" }, human),
  ).rejects.toMatchObject({ extra: { fields: { reportsTo: FIELD_MSG.chooseManager } } });
  expect((await rowOf("target"))?.reportsTo).not.toBe((await rowOf("br-parent-pricing"))?.id);
});

test("a parent rename renames its sessions in the same transaction", async () => {
  await h.svc.create({ ...body("rn-parent"), displayName: "Old name" }, human);
  await addSession("rn-parent", "rn-parent-pricing", "pricing", "Old name · pricing");
  await addSession("rn-parent", "rn-parent-k7x2m", null, "Old name · k7x2m");
  const displayOf = async (handle: string) => (await rowOf(handle))?.displayName;
  const plan = await h.svc.planUpdate(await refOf("rn-parent"), { displayName: "New name" }, human);
  // A write that rolls back leaves the sessions' names alone: the rewrite is in the parent's transaction.
  await expect(
    h.db.transaction(async (tx) => {
      await plan.write(tx);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await displayOf("rn-parent-pricing")).toBe("Old name · pricing");
  await h.svc.writePlan(plan);
  expect(await displayOf("rn-parent")).toBe("New name");
  expect(await displayOf("rn-parent-pricing")).toBe("New name · pricing");
  expect(await displayOf("rn-parent-k7x2m")).toBe("New name · k7x2m");
});

test("a session's summary names its session, and its parent counts it in sessionCount, not in reports", async () => {
  await h.svc.create(body("sm-parent"), human);
  await h.svc.create({ ...body("sm-rep"), reportsTo: "sm-parent" }, human);
  await addSession("sm-parent", "sm-parent-long", "long", "Dev agent · long", "Look into it.");
  const [parent, session] = await h.svc.summaries(
    [await refOf("sm-parent"), await refOf("sm-parent-long")],
    SYSTEM,
  );
  expect(parent).toMatchObject({ reports: 1, sessionCount: 1, sessions: "offered" });
  expect(parent?.session).toBeUndefined();
  expect(session).toMatchObject({
    kind: "session",
    sessionCount: 0,
    sessions: "offered",
    session: {
      name: "long",
      firstLine: "Look into it.",
      parentRef: await refOf("sm-parent"),
    },
  });
  expect(session?.session?.startedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
});

test("a session's summary carries its parent's colour and avatar version, and its avatar route serves the parent's", async () => {
  await h.svc.create(body("av-parent"), human);
  await addSession("av-parent", "av-parent-pricing", "pricing", "Dev agent · pricing");
  const parentRef = await refOf("av-parent");
  const sessionRef = await refOf("av-parent-pricing");
  await h.sql`update agents set color = 5 where id = ${(await rowOf("av-parent"))?.id ?? ""}`;
  await h.drive.write(`/avatars/${parentRef}.svg`, Buffer.from("<svg/>"));
  const [parent, session] = await h.svc.summaries([parentRef, sessionRef], SYSTEM);
  expect(parent?.color).toBe(5);
  expect(parent?.avatarVersion).toMatch(/^[0-9a-f]{12}-6$/);
  expect(session?.color).toBe(5);
  expect(session?.avatarVersion).toBe(parent?.avatarVersion);
  expect((await h.svc.avatar(sessionRef, SYSTEM))?.body.toString()).toBe("<svg/>");
});

test("changing a parent's colour republishes its sessions' principals too", async () => {
  await h.svc.create(body("co-parent"), human);
  await addSession("co-parent", "co-parent-pricing", "pricing", "Dev agent · pricing");
  const parentId = (await rowOf("co-parent"))?.id ?? "";
  const sessionAgentId = (await rowOf("co-parent-pricing"))?.id ?? "";
  h.publishPrincipal.mockClear();
  await updateIdentity(h.svc, await refOf("co-parent"), { color: 4 }, human);
  const ids = h.publishPrincipal.mock.calls.map((c) => c[0]);
  expect(ids).toContain(parentId);
  expect(ids).toContain(sessionAgentId);
});

test("sessions is unavailable on a harness that can't start sessions", async () => {
  await h.svc.create(body("nb-parent"), human);
  h.defaults.sessions = false;
  try {
    const [parent] = await h.svc.summaries([await refOf("nb-parent")], SYSTEM);
    expect(parent).toMatchObject({ sessions: "unavailable" });
  } finally {
    h.defaults.sessions = true;
  }
});

test("a long first message's first line is cut at 80 characters in the summary", async () => {
  await h.svc.create(body("bl-parent"), human);
  await insertAgent(h.sql, {
    id: "id-bl-session",
    handle: "bl-parent-x",
    kind: "session",
    reportsTo: (await rowOf("bl-parent"))?.id ?? "",
    firstMessage: "x".repeat(100),
  });
  const s = await h.svc.summary(await refOf("bl-parent-x"), SYSTEM);
  expect(s.session).toMatchObject({ name: null, firstLine: `${"x".repeat(80)}…` });
});

// ---------- Kits at create: the local-kit refusal (Or §18a item 3) and an explicit empty list ----------

const writeKit = (name: string) =>
  writeKitFiles(h.db, h.home, name, { "kit.yaml": "description: A kit.\n" });
const kitsOf = async (handle: string) =>
  (
    parse(await h.doc(h.docAt(await refOf(handle), "agent.yaml"))) as {
      kits?: string[];
    }
  ).kits;

test("an agent's create_agent can't add a kit a local-runtime profile carries: Configure's refusal, nothing written", async () => {
  await writeKit("lockit");
  await writeKit("freekit");
  await tpl("lockit-local", "local", "kits: [lockit]\n");
  await tpl("lockit-docker", "docker", "kits: [lockit]\n");
  await h.profiles.scan();
  const before = agentFolders();
  // From a profile, and with no profile: the body's kit is the agent's addition.
  for (const b of [
    { ...body("lk-1"), kits: ["lockit"] },
    {
      harness: "claude" as const,
      handle: "lk-2",
      reportsTo: "or",
      credential: "work",
      kits: ["freekit", "lockit"],
    },
  ]) {
    await expect(h.svc.create(b, hr)).rejects.toMatchObject({
      code: "config_invalid",
      extra: {
        issues: [
          expect.objectContaining({
            file: "agent.yaml",
            path: `kits.${b.kits.indexOf("lockit")}`,
            message: KIT_LOCAL_REFUSAL,
          }),
        ],
      },
    });
  }
  expect(await rowOf("lk-1")).toBeUndefined();
  expect(await rowOf("lk-2")).toBeUndefined();
  expect(agentFolders()).toEqual(before);
  // A human may name it.
  await h.svc.create({ ...body("lk-h"), kits: ["lockit"] }, human);
  expect(await kitsOf("lk-h")).toEqual(["lockit"]);
  // A profile's own kits are a human's: copied, and naming them again adds nothing.
  await h.svc.create(body("lk-p", "lockit-docker"), hr);
  expect(await kitsOf("lk-p")).toEqual(["lockit"]);
  await h.svc.create({ ...body("lk-p2", "lockit-docker"), kits: ["lockit"] }, hr);
  expect(await kitsOf("lk-p2")).toEqual(["lockit"]);
  // No profile and a kit no local-runtime agent or profile carries: allowed.
  await h.svc.create(
    {
      harness: "claude",
      handle: "lk-free",
      reportsTo: "or",
      credential: "work",
      kits: ["freekit"],
    },
    hr,
  );
  expect(await kitsOf("lk-free")).toEqual(["freekit"]);
});

test("an explicit empty kits list gives an agent no kits though its profile lists some; omitted copies the profile's", async () => {
  await writeKit("lockit");
  await tpl("kitted", "docker", "kits: [lockit]\n");
  await h.profiles.scan();
  await h.svc.create({ ...body("nk-1", "kitted"), kits: [] }, human);
  expect((await kitsOf("nk-1")) ?? []).toEqual([]);
  await h.svc.create({ ...body("nk-2", "kitted"), kits: [] }, hr);
  expect((await kitsOf("nk-2")) ?? []).toEqual([]);
  await h.svc.create(body("nk-3", "kitted"), human);
  expect(await kitsOf("nk-3")).toEqual(["lockit"]);
});

// ---------- A Chief of Staff's locks hold for everyone: its owner and itself alike ----------

const LOCK = {
  reportsTo: "A Chief of Staff always reports to its owner.",
  archive: "A Chief of Staff can't be archived.",
  manages: "A Chief of Staff manages no agents.",
};
const lockAs = [
  ["a human", async () => human],
  ["a Chief of Staff", () => actorFor("cos-bot")],
] as const;

test.each(lockAs)(
  "%s can't change a Chief of Staff's manager; the row and restarts stay",
  async (_n, who) => {
    const actor = await who();
    await seedTestUser(h.db, "ana");
    const before = (await rowOf("cos-bot"))?.reportsTo;
    for (const to of ["target", "ana"]) {
      await expect(
        updateIdentity(h.svc, await refOf("cos-bot"), { reportsTo: to }, actor),
      ).rejects.toMatchObject({
        message: LOCK.reportsTo,
        extra: { fields: { reportsTo: LOCK.reportsTo } },
      });
    }
    expect((await rowOf("cos-bot"))?.reportsTo).toBe(before);
    expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
  },
);

test.each(lockAs)(
  "%s can rename a Chief of Staff; naming its owner again is no change",
  async (_n, who) => {
    const actor = await who();
    const saved = await updateIdentity(
      h.svc,
      await refOf("cos-bot"),
      { displayName: `Max ${_n}`, reportsTo: "or" },
      actor,
    );
    expect(saved).toMatchObject({
      displayName: `Max ${_n}`,
      chiefOfStaff: true,
      reportsTo: { handle: "or" },
    });
  },
);

let bystanders = 0;
const bystander = async (): Promise<Actor> => {
  const p = await seedTestUser(h.db, `bystander-${++bystanders}`);
  return { kind: "human", ref: p.ref, handle: p.handle };
};
const handleLockAs = [
  ["its owner", async () => human],
  ["the Chief of Staff itself", () => actorFor("cos-bot")],
] as const;

// Vis §1: to another human a Chief of Staff is not found, never forbidden; nothing is written either way.
test("another human changing a Chief of Staff's identity gets not found, and nothing is written", async () => {
  const actor = await bystander();
  const rowBefore = await rowOf("cos-bot");
  for (const change of [{ handle: "renamed-chief" }, { handle: "cos-bot", displayName: "Max" }]) {
    await expect(
      updateIdentity(h.svc, await refOf("cos-bot"), change, actor),
    ).rejects.toMatchObject({ status: 404, code: "agent_not_found" });
  }
  expect(await rowOf("renamed-chief")).toBeUndefined();
  expect((await rowOf("cos-bot"))?.displayName).not.toBe("Max");
  expect(await rowOf("cos-bot")).toEqual(rowBefore);
  expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
});

describe.each(handleLockAs)("a Chief of Staff's handle, changed by %s", (_n, who) => {
  test("is refused, and nothing is written", async () => {
    const actor = await who();
    const message = "A Chief of Staff's handle is built in.";
    await expect(
      updateIdentity(h.svc, await refOf("cos-bot"), { handle: "renamed-chief" }, actor),
    ).rejects.toMatchObject({ message, extra: { fields: { handle: message } } });
    expect(await rowOf("renamed-chief")).toBeUndefined();
    expect(await rowOf("cos-bot")).toBeDefined();
    expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
  });

  test("a save naming the same handle is allowed, with the description and display name editable", async () => {
    const actor = await who();
    const saved = await updateIdentity(
      h.svc,
      await refOf("cos-bot"),
      { handle: "cos-bot", displayName: "Max", description: "Keeps the org tidy." },
      actor,
    );
    expect(saved).toMatchObject({ handle: "cos-bot", displayName: "Max" });
  });
});

test.each(lockAs)("%s can't archive a Chief of Staff", async (_n, who) => {
  const actor = await who();
  await expect(h.svc.archive(await refOf("cos-bot"), actor)).rejects.toMatchObject({
    status: 409,
    message: LOCK.archive,
  });
  expect((await rowOf("cos-bot"))?.archivedAt).toBeNull();
  expect(orgFrames()).toEqual([]);
});

test.each(lockAs)(
  "%s can't make a Chief of Staff anyone's manager: create and re-manage are refused",
  async (name, who) => {
    const actor = await who();
    const refusal = { extra: { fields: { reportsTo: LOCK.manages } } };
    await expect(
      h.svc.create(
        { ...body(`under-${name.replace(/\W+/g, "-").toLowerCase()}`), reportsTo: "cos-bot" },
        actor,
      ),
    ).rejects.toMatchObject(refusal);
    expect(await rowOf(`under-${name.replace(/\W+/g, "-").toLowerCase()}`)).toBeUndefined();
    const target = await rowOf("target");
    await expect(
      updateIdentity(h.svc, await refOf("target"), { reportsTo: "cos-bot" }, actor),
    ).rejects.toMatchObject(refusal);
    // Another owner's (here a disabled one's) is not visible to this actor: no such manager (vis §1).
    await expect(
      updateIdentity(h.svc, await refOf("target"), { reportsTo: "cos-gone" }, actor),
    ).rejects.toMatchObject({ extra: { fields: { reportsTo: FIELD_MSG.chooseManager } } });
    expect((await rowOf("target"))?.reportsTo).toBe(target?.reportsTo);
  },
);
