import path from "node:path";
import { createFakeClaude } from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { makeTestApp } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";

const fake = createFakeClaude({ scenario: "reply" });
let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
beforeAll(async () => {
  // No harness overrides: the real Claude driver, pointed at the fake executable.
  t = await makeTestApp({ env: { BROWNIE_CLAUDE_BIN: fake.bin } });
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

const sessionStarts = () =>
  fake.log().flatMap((e) => (e.kind === "start" && !e.argv.includes("--version") ? [e] : []));
const until = (pred: () => boolean | Promise<boolean>) =>
  new Promise<void>((resolve, reject) => {
    let n = 0;
    const tick = async () => {
      if (await pred()) return resolve();
      if (++n > 250) return reject(new Error("timeout"));
      setTimeout(tick, 20);
    };
    void tick();
  });

test("an agent renamed between two starts keeps its workdir and resumes its session", async () => {
  const agent = await t.seedAgent({ handle: "dev" });
  const ref = testRef(agent.id);
  const send = (body: string) =>
    t.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie },
      payload: { to: [ref], body, urgent: false },
    });
  const idle = async () =>
    (await t.app.inject({ method: "GET", url: `/api/agents/${ref}`, headers: { cookie } })).json()
      .agent.status === "idle";

  expect((await send("hello")).statusCode).toBe(202);
  await until(async () => sessionStarts().length === 1 && (await idle()));
  const events = (
    await t.app.inject({ method: "GET", url: `/api/agents/${ref}/events`, headers: { cookie } })
  ).json().events as { event: { type: string; sessionId?: string } }[];
  const sessionId = events.find((e) => e.event.type === "session_started")?.event.sessionId;
  expect(sessionId).toBeTruthy();
  // What the instructions call the agent: its handle at this start, with the ref that survives a rename.
  const named = async () =>
    (await t.drive.read(`/agents/${ref}/.claude-config/CLAUDE.md`))?.body.toString("utf8") ?? "";
  expect(await named()).toContain(`You are <@${ref}|dev>`);

  // A rename changes the principal's handle only; the ref names the agent, so the next message still reaches it.
  await t.sql`update principals set handle = 'dev-renamed' where id = ${agent.id}`;
  await t.app.close(); // a graceful stop: the next message starts a new process
  const next = await t.reopen({ env: { BROWNIE_CLAUDE_BIN: fake.bin } });
  expect(
    (
      await next.app.inject({
        method: "POST",
        url: "/api/messages",
        headers: { cookie },
        payload: { to: [ref], body: "again", urgent: false },
      })
    ).statusCode,
  ).toBe(202);
  await until(() => sessionStarts().length === 2);

  const [first, second] = sessionStarts();
  expect(first?.env.CLAUDE_CONFIG_DIR).toMatch(new RegExp(`/agents/${ref}/\\.claude-config$`));
  // The same folder, so the cwd-derived session path is the one that holds the session.
  expect(second?.env.CLAUDE_CONFIG_DIR).toBe(first?.env.CLAUDE_CONFIG_DIR);
  expect(second?.argv).toEqual(expect.arrayContaining(["--resume", sessionId as string]));
  expect(await named()).toContain(`You are <@${ref}|dev-renamed>`);
});
