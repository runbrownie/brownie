// Live smoke for S3 (spec §13.3). Needs Postgres (pnpm compose up -d) and CLAUDE_CODE_OAUTH_TOKEN in the env;
// the token is stored as the test agent's credential (the server itself never reads it).
// Uses the real runtime, driver and Postgres store; bypasses only HTTP and auth. Model: haiku.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDb, MIGRATIONS_DIR, migrate } from "@brownie/db";
import { createTestDatabase } from "@brownie/db/testing";
import { createClaudeDriver } from "@brownie/harness";
import type { AnyEvent } from "@brownie/shared";
import { AgentRuntime } from "../src/agents/agent-runtime.ts";
import { ConfigReadModel } from "../src/agents/config-read-model.ts";
import { ConfigResolver } from "../src/agents/config-resolver.ts";
import { AgentConfigStore } from "../src/agents/config-store.ts";
import { EventBus } from "../src/agents/event-bus.ts";
import { EventStore } from "../src/agents/event-store.ts";
import { PolicyInputs } from "../src/agents/policy-inputs.ts";
import { createPrepareStart } from "../src/agents/start.ts";
import { RecordingSlots } from "../src/agents/testing/slots.ts";
import { loadConfig } from "../src/config.ts";
import { ConfigDocuments } from "../src/config-docs/documents.ts";
import { Vault } from "../src/crypto/vault.ts";
import { DrivePrepare } from "../src/drive/prepare.ts";
import { createFakeDrive } from "../src/drive/testing/fake-drive.ts";
import { createClaudeAdapter } from "../src/harnesses/claude/index.ts";
import { createHarnessRegistry } from "../src/harnesses/registry.ts";
import { KitIndex } from "../src/kits/kit-index.ts";
import { LibraryIndex } from "../src/library/library-index.ts";
import { AgentTokens } from "../src/mcp/tokens.ts";
import { Neighborhood } from "../src/messaging/neighborhood.ts";
import { ProfileIndex } from "../src/profiles/profile-index.ts";
import { thisMachineTestRunners } from "../src/runners/testing/this-machine.ts";
import { seedTestAgent } from "../src/test/helpers.ts";
import { principalSql } from "../src/test/principals.ts";
import { KeyedMutex } from "../src/workspace/lock.ts";

const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
if (!token) {
  console.error("Set CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) first.");
  process.exit(1);
}
// ---------- output (always redacted, before any truncation) ----------
const redact = (s: string) =>
  s
    .split(token)
    .join("[redacted]")
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_*-]{16,}/g, "[redacted]");
const tdb = await createTestDatabase();
await migrate(tdb.url, MIGRATIONS_DIR);
const { db, sql, close } = createDb(tdb.url);
const config = loadConfig({
  ...process.env,
  DATABASE_URL: tdb.url,
  BROWNIE_SECRET_KEY: "s".repeat(40),
});
const home = mkdtempSync(path.join(tmpdir(), "bwn-smoke-"));
await sql.unsafe(principalSql("smoke", "human", "smoke"));
await sql`insert into users (id, name, email) values ('smoke', 'Smoke', 'smoke@example.invalid')`;
const vault = new Vault(config.secretKey);
const lock = new KeyedMutex();
// The smoke run has no mindmount: the trees go to an in-memory drive.
const drive = createFakeDrive();
const configs = new AgentConfigStore({
  db,
  docs: new ConfigDocuments(db),
  drive,
  lock,
});
const library = new LibraryIndex({
  db,
  readModel: new ConfigReadModel({ db, configs }),
  hostClaudeDir: config.hostClaudeDir,
  drive,
  profiles: () => profiles,
});
// This machine's two runners, ready (the start reads the agent's runner and its status).
const runners = thisMachineTestRunners();
const policy = new PolicyInputs({ runners });
const kits = new KitIndex({
  db,
  drive,
  library,
  readModel: new ConfigReadModel({ db, configs }),
  policy,
});
await kits.ensureDefault();
const profiles: ProfileIndex = new ProfileIndex({
  db,
  drive,
  config,
  library,
  policy,
  runners,
  configs,
  kits,
});
const agent = await seedTestAgent(
  { db, vault, lock, home },
  {
    yaml: { model: "haiku" },
    ...(process.env.CLAUDE_CODE_OAUTH_TOKEN
      ? { credentialValue: process.env.CLAUDE_CODE_OAUTH_TOKEN }
      : {}),
  },
);
const logLine = (o: unknown) => redact(typeof o === "string" ? o : JSON.stringify(o));
const log = {
  debug() {},
  info: (o: unknown) => console.log(logLine(o)),
  warn: (o: unknown) => console.warn(logLine(o)),
  error: (o: unknown) => console.error(logLine(o)),
};
const claudeDriver = createClaudeDriver({ log });
const harnesses = createHarnessRegistry([
  createClaudeAdapter({
    bins: config.harnessBins.claude,
    driver: claudeDriver,
    verifyDriver: claudeDriver,
  }),
]);
// The start's generated files go to the same in-memory drive: a real Claude run needs a mounted drive to read them.
const prepare = new DrivePrepare({
  drive,
  aclDrive: drive,
  library,
  harnesses,
  generatedAcl: async () => [],
  rewriteAcl: () => {},
  onUnansweredAcl: () => {},
  hasSharedFolder: async () => false,
  listReachedShared: async () => false,
});
const prepareStart = createPrepareStart({
  db,
  config,
  harnesses,
  vault,
  prepare,
  runners,
  resolver: new ConfigResolver({
    configs,
    library,
    kits,
    serverImage: config.defaultImage,
    warmWindowMinutes: () => 70,
  }),
  lock,
  neighborhood: new Neighborhood(db),
});
const store = new EventStore(db);
const bus = new EventBus();
const all: AnyEvent[] = [];
bus.subscribe("dev", (m) => {
  if (m.type === "session_event") {
    all.push(m.event.event);
    print(m.event.event);
  }
});
function print(e: AnyEvent) {
  const brief =
    e.type === "assistant_text"
      ? redact(e.text).slice(0, 80)
      : e.type === "turn_end"
        ? redact(`${e.terminalReason ?? ""} ${e.originKind ?? ""} ${e.command ?? ""}`)
        : "";
  console.log(`  · ${e.type} ${brief}`);
}
const make = () =>
  new AgentRuntime({
    agent,
    store,
    bus,
    harnesses,
    // A lone agent: no spawner, so no running config to read (I2 §6.2).
    prepareStart,
    tokens: new AgentTokens(),
    log,
    slots: new RecordingSlots(),
    forward: async () => {}, // a lone agent: nothing to forward to
  });
let rt = make();
await rt.init();
const send = async (body: string, urgent = false) => {
  const row = await store.createMessage({
    from: { userId: "smoke" },
    toAgentId: rt.agent.id,
    recipientIds: [rt.agent.id],
    body,
    urgent,
  });
  return rt.deliver(row, { sender: "human", fromLabel: "@smoke" });
};
const waitFor = async (pred: (e: AnyEvent) => boolean, from: number, ms = 120_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = all.slice(from).find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out");
};
const step = async (name: string, fn: () => Promise<void>) => {
  console.log(`\n▶ ${name}`);
  await fn();
  console.log(`✓ ${name}`);
};
const isEnd = (e: AnyEvent) => e.type === "turn_end" && !e.originKind;

try {
  await step("send and reply", async () => {
    const from = all.length;
    await send("Remember the word HERON. Reply with just OK.");
    await waitFor(isEnd, from);
  });
  await step("compact shows a manual marker with token counts", async () => {
    const from = all.length;
    await rt.compact({ by: "<@smoke>" });
    const c = await waitFor((e) => e.type === "compacted", from);
    if (c.type !== "compacted" || c.trigger !== "manual" || !c.preTokens || !c.postTokens)
      throw new Error(JSON.stringify(c));
    await waitFor((e) => e.type === "turn_end" && e.command === "compact", from);
  });
  await step("urgent mid-tool interrupts a foreground sleep", async () => {
    const from = all.length;
    await send("Run the Bash command `sleep 20` in the foreground, then reply DONE.");
    await waitFor((e) => e.type === "tool_call", from);
    await send("Urgent: stop and reply with just URGENT1.", true);
    await waitFor((e) => e.type === "turn_end" && e.isError, from);
    await waitFor((e) => e.type === "assistant_text" && e.text.includes("URGENT1"), from);
  });
  await step("urgent mid-generation", async () => {
    const from = all.length;
    await send("Write a 600-word essay about herons. No tools.");
    await waitFor((e) => e.type === "turn_started", from);
    await new Promise((r) => setTimeout(r, 1500));
    await send("Urgent: stop and reply with just URGENT2.", true);
    const ended = await waitFor((e) => e.type === "turn_end", from);
    console.log(redact(`  interrupted turn ended with: ${JSON.stringify(ended)}`)); // record terminalReason in the PR
    await waitFor((e) => e.type === "assistant_text" && e.text.includes("URGENT2"), from);
  });
  await step(
    "urgent just after a natural result (stray interrupt on an idle process)",
    async () => {
      const from = all.length;
      await send("Reply with just PING.");
      await waitFor(isEnd, from);
      await send("Urgent: reply with just URGENT3.", true);
      await waitFor((e) => e.type === "assistant_text" && e.text.includes("URGENT3"), from);
    },
  );
  await step("stop, start again with --resume, and remember", async () => {
    await rt.stop();
    rt = make();
    await rt.init();
    const from = all.length;
    await send("What word did I ask you to remember? Reply with one word.");
    const started = await waitFor((e) => e.type === "process_started", from);
    if (started.type !== "process_started" || !started.resumed) throw new Error("not resumed");
    await waitFor((e) => e.type === "assistant_text" && /HERON/i.test(e.text), from);
  });
  console.log("\nSmoke passed.");
} finally {
  await rt.stop().catch(() => {});
  await close();
  await tdb.drop();
}
