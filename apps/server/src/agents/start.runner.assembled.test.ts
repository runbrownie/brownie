import { createFakeClaude } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { ConnectionState } from "../runners/types.ts";
import { makeTestApp } from "../test/helpers.ts";

/**
 * Runners spec §6.4 through the real start path (REST message → runtime → prepareStart → error event, lastError): an
 * agent whose runner isn't ready never starts, and is left errored with "<runner> is unreachable", its label written with the error. There is no failover.
 */
const fake = createFakeClaude({ scenario: "reply" });
let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;

beforeAll(async () => {
  t = await makeTestApp({ env: { BROWNIE_CLAUDE_BIN: fake.bin } });
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

const until = async (pred: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 250; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};
const get = async (url: string) => {
  const res = await t.app.inject({ method: "GET", url, headers: { cookie } });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body);
};
const sessionStarts = () =>
  fake.log().filter((e) => e.kind === "start" && !e.argv.includes("--version"));

test("waking an agent whose runner isn't ready fails naming the unreachable runner", async () => {
  const agent = await t.seedAgent({ handle: "on-host" });
  // This machine's Connection drops, as an SSH runner's would (the Connection is the boundary).
  const connection = t.app.runners.get("this-machine-host")?.connection as {
    state: ConnectionState;
  };
  const was = connection.state;
  connection.state = { state: "unreachable", reason: "connection lost" };
  try {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie },
      payload: { to: [agent.ref], body: "hello", urgent: false },
    });
    expect(res.statusCode).toBe(202);
    const agentUrl = `/api/agents/${agent.ref}`;
    await until(async () => (await get(agentUrl)).agent.status === "errored");
    expect((await get(agentUrl)).agent.lastError).toBe("This machine (Host) is unreachable");
    const errors = (
      (await get(`${agentUrl}/events`)).events as { event: { type: string; message?: string } }[]
    )
      .map((e) => e.event)
      .filter((e) => e.type === "error");
    expect(errors.map((e) => e.message)).toEqual(["This machine (Host) is unreachable"]);
    expect(sessionStarts()).toEqual([]);
  } finally {
    connection.state = was;
  }
});
