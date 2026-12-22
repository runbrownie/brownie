import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import type { AgentSummary, HarnessId } from "@brownie/shared";
import { afterEach, expect, test } from "vitest";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { makeTestApp } from "../test/helpers.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ChiefOfStaffService } from "./chief-of-staff-service.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** The harness create hands to the agent service, for a body naming `credential` and no harness. */
async function harnessCreated(credentials: Record<string, HarnessId>, credential: string) {
  t = await makeTestApp();
  for (const [name, harness] of Object.entries(credentials)) {
    const id = randomUUID();
    await t.db.insert(schema.credentials).values({
      id,
      name,
      harness,
      kind: harness === "codex" ? "api_key" : "oauth_token",
      valueEnc: t.app.vault.seal("tok", `credentials:${id}`),
    });
  }
  let harness: string | undefined;
  const service = new ChiefOfStaffService({
    agents: {
      create: async (b) => {
        harness = b.harness;
        return {} as AgentSummary;
      },
    },
    db: t.db,
    lock: new KeyedMutex(),
    // Only Claude is installed.
    harnesses: { installed: (id) => id === "claude", get: () => ({}) as never },
    runners: thisMachineTestRunners({ allowHostRunners: () => false }),
    teamDefaultRunner: () => undefined,
  });
  const { user } = await t.signUpUser({ handle: "or" });
  await service.create(user, { displayName: "Chief of Staff", credential });
  return harness;
}

test.each([
  ["codex-work", "codex"],
  ["claude-work", "claude"],
] as const)(
  "with no harness in the body, %s creates a %s Chief of Staff",
  async (name, harness) => {
    expect(await harnessCreated({ "codex-work": "codex", "claude-work": "claude" }, name)).toBe(
      harness,
    );
  },
);
