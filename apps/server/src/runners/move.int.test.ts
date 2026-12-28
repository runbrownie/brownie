import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { claudeProjectDirName } from "@brownie/harness";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { httpDriveClient } from "../drive/client.ts";
import { driveIssuer } from "../drive/issuer.ts";
import { agentFolder, claudeConfigFolder, EVERYONE } from "../drive/layout.ts";
import { DriveTokens } from "../drive/tokens.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { moveWorkload } from "./move.ts";
import { upsertThisMachineRunners } from "./runners-service.ts";
import { createFakeRunner } from "./testing/fake-runner.ts";

/**
 * Review focus 6 against a real mindmount that trusts BROWNIE_SECRET_KEY's issuer key (as `client.int.test.ts`): a
 * workload still holding a token of the generation before a move can't write or read the agent's own folder, its report's folder
 * (a manager's view) or Everyone's, while the new generation's token works. Run with BROWNIE_DRIVE_TESTS=1
 * BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret> and a pinned DATABASE_URL.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("a move against mindmount", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
    await upsertThisMachineRunners(t.db);
  });
  afterAll(() => t?.close());

  test("a move leaves a conversation folder that leads out of the agent's folder, and finishes", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const rows = await t.db.select().from(schema.runners);
    const host = createFakeRunner({
      isolation: "host",
      id: rows.find((r) => r.name === "this-machine-host")?.id as string,
    });
    const docker = createFakeRunner({
      isolation: "docker",
      id: rows.find((r) => r.name === "this-machine-docker")?.id as string,
    });
    const agent = randomUUID();
    await insertAgent(t.sql, { id: agent, handle: `ln-${agent.slice(0, 8)}` });
    await t.db
      .update(schema.agents)
      .set({ workloadRunnerId: host.id })
      .where(eq(schema.agents.id, agent));
    const folder = agentFolder(testRef(agent));
    const elsewhere = `/int-move-${agent.slice(0, 8)}`;
    const from = claudeProjectDirName(host.isolation.paths(testRef(agent)).cwd);
    const projects = `${claudeConfigFolder(testRef(agent))}/projects`;
    await admin.write(`${elsewhere}/${from}/s1.jsonl`, Buffer.from("s"));
    await admin.write(`${claudeConfigFolder(testRef(agent))}/f`, Buffer.from("f"));
    await admin.link(projects, elsewhere);
    const warnings: string[] = [];
    const [row] = await agentRecords(t.db, SYSTEM, eq(schema.agents.id, agent));
    if (!row) throw new Error("no agent");
    try {
      await moveWorkload(
        {
          from: host,
          to: docker,
          drive: admin,
          db: t.db,
          acl: new AclSync({ db: t.db, drive: admin }),
          tokens: new AgentTokens(),
          log: { info() {}, warn: (_, msg) => void warnings.push(msg), error() {} },
        },
        row,
        [],
      );
      expect(warnings).toEqual(["a conversation folder wasn't moved"]);
      expect((await admin.list(elsewhere)).map((e) => e.name)).toEqual([from]);
      expect((await admin.read(`${elsewhere}/${from}/s1.jsonl`))?.body.toString()).toBe("s");
    } finally {
      await admin.unlink(projects);
      await admin.removeFolder(folder);
      await admin.removeFolder(elsewhere);
    }
  });

  test("a workload holding the old generation's token can no longer write or read anywhere it reached", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const as = (id: string, generation: number) => {
      const token = tokens.workload(id, generation);
      return httpDriveClient({ url: url as string, token: async () => token });
    };
    const rows = await t.db.select().from(schema.runners);
    const host = createFakeRunner({
      isolation: "host",
      id: rows.find((r) => r.name === "this-machine-host")?.id as string,
    });
    const docker = createFakeRunner({
      isolation: "docker",
      id: rows.find((r) => r.name === "this-machine-docker")?.id as string,
    });
    const agent = randomUUID();
    const report = randomUUID();
    await insertAgent(t.sql, { id: agent, handle: `mv-${agent.slice(0, 8)}` });
    await insertAgent(t.sql, { id: report, handle: `rp-${report.slice(0, 8)}`, reportsTo: agent });
    await t.db
      .update(schema.agents)
      .set({ workloadRunnerId: host.id })
      .where(eq(schema.agents.id, agent));
    const acl = new AclSync({ db: t.db, drive: admin });
    await acl.syncAgent(agent);
    await acl.syncAgent(report);
    await acl.attempt([{ kind: "shared" }]);
    const own = `${agentFolder(testRef(agent))}/notes.md`;
    const reports = `${agentFolder(testRef(report))}/notes.md`;
    const team = `${EVERYONE}/mv-${agent.slice(0, 8)}.md`;
    await admin.write(reports, Buffer.from("report"));
    await admin.write(team, Buffer.from("team"));
    const old = as(agent, 0);
    await old.write(own, Buffer.from("mine"));
    expect((await old.read(reports))?.body.toString()).toBe("report");
    expect((await old.read(team))?.body.toString()).toBe("team");

    const [row] = await agentRecords(t.db, SYSTEM, eq(schema.agents.id, agent));
    if (!row) throw new Error("no agent");
    await moveWorkload(
      { from: host, to: docker, drive: admin, db: t.db, acl, tokens: new AgentTokens() },
      row,
      [],
    );

    const status = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e) => e.status as number,
      );
    // mindmount applies a rewritten ACL within about a second; a refused write is a 404 (it doesn't say the path exists).
    await expect
      .poll(() => status(old.write(own, Buffer.from("zombie"))), { timeout: 5000 })
      .toBe(404);
    expect(await status(old.write(team, Buffer.from("zombie")))).toBe(404);
    expect(await status(old.write(reports, Buffer.from("zombie")))).toBe(404);
    // A refused read, stat or list is a 404: the client resolves it to undefined (an empty list), it doesn't throw.
    // mindmount filters API reads by ACL, so the old generation sees none of what the move took from it.
    for (const p of [own, reports, team]) {
      await expect.poll(() => old.read(p), { timeout: 5000 }).toBeUndefined();
      expect(await old.stat(p)).toBeUndefined();
    }
    expect(await old.list(agentFolder(testRef(agent)))).toEqual([]);
    expect(await old.list(agentFolder(testRef(report)))).toEqual([]);
    const now = as(agent, 1);
    expect((await now.stat(own))?.name).toBe("notes.md");
    expect((await now.list(agentFolder(testRef(agent)))).map((e) => e.name)).toContain("notes.md");
    expect((await now.read(own))?.body.toString()).toBe("mine");
    expect((await now.read(reports))?.body.toString()).toBe("report");
    expect((await now.read(team))?.body.toString()).toBe("team");
    await admin.removeFolder(agentFolder(testRef(agent)));
    await admin.removeFolder(agentFolder(testRef(report)));
    await admin.remove(team);
  });
});
