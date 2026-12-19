import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { httpDriveClient } from "../drive/client.ts";
import { driveIssuer } from "../drive/issuer.ts";
import { agentFolder, TEAM } from "../drive/layout.ts";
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
 * workload still holding a token of the generation before a move can't write the agent's own folder, its report's folder
 * (a manager's view) or `/team`, while the new generation's token works. Run with BROWNIE_DRIVE_TESTS=1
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

  test("a workload holding the old generation's token can no longer write anywhere it reached", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: () => tokens.admin() });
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
    await acl.syncTeam();
    const own = `${agentFolder(testRef(agent))}/notes.md`;
    const reports = `${agentFolder(testRef(report))}/notes.md`;
    const team = `${TEAM}/mv-${agent.slice(0, 8)}.md`;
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
    // rc.1 applies a rewritten ACL within about a second; a refused write is a 404 (it doesn't say the path exists).
    await expect
      .poll(() => status(old.write(own, Buffer.from("zombie"))), { timeout: 5000 })
      .toBe(404);
    expect(await status(old.write(team, Buffer.from("zombie")))).toBe(404);
    expect(await status(old.write(reports, Buffer.from("zombie")))).toBe(404);
    const now = as(agent, 1);
    expect((await now.read(own))?.body.toString()).toBe("mine");
    expect((await now.read(reports))?.body.toString()).toBe("report");
    expect((await now.read(team))?.body.toString()).toBe("team");
    await admin.removeFolder(agentFolder(testRef(agent)));
    await admin.removeFolder(agentFolder(testRef(report)));
    await admin.remove(team);
  });

  // A gap of mindmount rc.1, kept here so this turns red when it closes: reads through the API aren't filtered by ACL
  // for a workload token, so an old generation's token still reads until it expires (1 h). Writes are refused (above).
  test.fails("an old generation's token can't read the agent's folder either", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: () => tokens.admin() });
    const ref = testRef(randomUUID());
    const file = `${agentFolder(ref)}/notes.md`;
    await admin.setAcl(agentFolder(ref), [{ principal: "user:someone.g1", write: true }]);
    await admin.write(file, Buffer.from("private"));
    const stale = tokens.workload("someone", 0);
    const old = httpDriveClient({ url: url as string, token: async () => stale });
    try {
      await new Promise((r) => setTimeout(r, 1500));
      const refused = await old.read(file).then(
        () => false,
        (e) => e.status === 403 || e.status === 404,
      );
      expect(refused).toBe(true);
    } finally {
      await admin.removeFolder(agentFolder(ref));
    }
  });
});
