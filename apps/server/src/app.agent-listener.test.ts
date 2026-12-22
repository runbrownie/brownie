import type { AgentRuntimeSpec } from "@brownie/harness";
import { afterEach, expect, test } from "vitest";
import { FakeDriver } from "./agents/testing/fake-driver.ts";
import { generatedFile } from "./drive/testing/home-drive.ts";
import { makeTestApp, runtimeOf, signUp } from "./test/helpers.ts";

let h: Awaited<ReturnType<typeof makeTestApp>> | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** The MCP URL in the start's generated `mcp.json` (in its Claude config folder, on the drive). */
const mcpUrlOf = (spec: AgentRuntimeSpec) => {
  const mcpJson = JSON.parse(generatedFile(spec.env.CLAUDE_CONFIG_DIR ?? "", "mcp.json") ?? "{}");
  return new URL(mcpJson.mcpServers.brownie.url);
};

test("spec §5.3: a boot wake starts the agent with its mcp.json pointing at an agent listener that is already listening", async () => {
  h = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  const a = await h.seedAgent({ handle: "ada" });
  const u = await signUp(h.app, { handle: "or" });
  // Written behind the first app's back: only the next boot's reconciliation can wake `ada` for it.
  await h.sql`insert into messages (id, kind, from_id, to_id, body,recipient_ids) values ('boot-1', 'message', ${u.user.id}, ${a.id}, 'wake at boot', ${[a.id]})`;
  await h.app.close();

  const probe = new FakeDriver();
  const seenAtStart: { port: number; status: number }[] = [];
  const start = probe.start.bind(probe);
  // BROWNIE_AGENT_PORT=0: had the listener not been bound before reconciliation, mcp.json would carry port 0. The
  // probe is sent from the moment Claude would connect.
  const pending: Promise<void>[] = [];
  probe.start = (spec, opts) => {
    const url = mcpUrlOf(spec);
    pending.push(
      fetch(`${url.origin}/api/status`).then((r) => {
        seenAtStart.push({ port: Number(url.port), status: r.status });
      }),
    );
    return start(spec, opts);
  };
  const next = await h.reopen({ harnesses: { claude: { driver: probe } } });
  await (await runtimeOf(next.app, "ada"))?.settled();
  await Promise.all(pending);

  expect(probe.starts).toHaveLength(1);
  expect(probe.last.spec.agentId).toBe(a.id);
  expect(seenAtStart).toEqual([{ port: next.app.agentListener.port, status: 200 }]);
  expect(mcpUrlOf(probe.last.spec).toString()).toBe(
    `http://127.0.0.1:${next.app.agentListener.port}/mcp`,
  );
});

test("the agent listener's status names this server", async () => {
  h = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  const [row] = await h.sql`select server_id from team_settings where id = 1`;
  const r = await fetch(`http://127.0.0.1:${h.app.agentListener.port}/api/status`);
  const body = (await r.json()) as { version: string; serverId: string };
  expect(body.serverId).toBe(row?.server_id);
  expect(typeof body.version).toBe("string");
});

test("POST /api/git-credential hands an agent the token its git map names for a host, and only for that host", async () => {
  h = await makeTestApp({ harnesses: { claude: { driver: new FakeDriver() } } });
  const TOKEN = "synthetic-gh-0123456789";
  await h.sql`insert into secrets (id, key, display_name, value_enc) values ('gs1', 'gh-key', 'gh', ${h.app.vault.seal(TOKEN, "secrets:gs1")})`;
  const a = await h.seedAgent({ handle: "ada", yaml: { git: { "github.com": "gh-key" } } });
  const b = await h.seedAgent({ handle: "bob" });
  const url = `http://127.0.0.1:${h.app.agentListener.port}/api/git-credential`;
  const ask = (agentId: string, body: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${h?.app.agentTokens.mint(agentId).token}`,
      },
      body: JSON.stringify(body),
    });

  const ok = await ask(a.id, { protocol: "https", host: "github.com", path: "or/repo.git" });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ username: "x-access-token", password: TOKEN });
  expect((await ask(a.id, { protocol: "https", host: "gitlab.com" })).status).toBe(404);
  expect((await ask(a.id, { protocol: "http", host: "github.com" })).status).toBe(404);
  // Another agent has no `git:` entry: the secret is not reachable through it.
  expect((await ask(b.id, { protocol: "https", host: "github.com" })).status).toBe(404);
  expect((await fetch(url, { method: "POST", body: "{}" })).status).toBe(401);
});
