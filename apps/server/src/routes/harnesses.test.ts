import { afterEach, expect, test } from "vitest";
import { makeTestApp, signUp } from "../test/helpers.ts";

let h: Awaited<ReturnType<typeof makeTestApp>> | undefined;
afterEach(() => h?.close());

const harnessesOf = async (app: Awaited<ReturnType<typeof makeTestApp>>["app"]) => {
  const or = await signUp(app, { handle: "or" });
  const res = await app.inject({
    method: "GET",
    url: "/api/harnesses",
    headers: { cookie: or.cookie },
  });
  return { res, or };
};

test("401 without a session", async () => {
  h = await makeTestApp();
  expect((await h.app.inject({ method: "GET", url: "/api/harnesses" })).statusCode).toBe(401);
});

test("an installed harness is listed with its label, capabilities and credential kinds", async () => {
  h = await makeTestApp();
  const { res } = await harnessesOf(h.app);
  expect(res.statusCode).toBe(200);
  const [claude, codex, antigravity] = res.json().harnesses;
  expect(res.json().harnesses).toHaveLength(3);
  expect(claude).toMatchObject({
    id: "claude",
    label: "Claude Code",
    installed: true,
    credentialKinds: ["oauth_token", "api_key"],
  });
  expect(claude).not.toHaveProperty("runtimes");
  expect(claude.harnessCapabilities.crons).toBe(true);
  // The test app's BROWNIE_CODEX_BIN names a missing file: Codex is listed, not installed.
  expect(codex).toMatchObject({
    id: "codex",
    label: "Codex",
    installed: false,
    credentialKinds: ["api_key"],
  });
  expect(codex.harnessCapabilities.slashCommands).toBe(false);
  expect(codex.localRisk).toBe("codex-local");
  expect(claude).not.toHaveProperty("localRisk");
  // The test app's BROWNIE_AGY_BIN names a missing file too.
  expect(antigravity).toMatchObject({ id: "antigravity", label: "Antigravity", installed: false });
});

test("a harness whose binary doesn't run is reported not installed", async () => {
  h = await makeTestApp({ env: { BROWNIE_CLAUDE_BIN: "/nonexistent/claude" } });
  const { res, or } = await harnessesOf(h.app);
  expect(res.statusCode).toBe(200);
  expect(res.json().harnesses[0]).toMatchObject({ id: "claude", installed: false });
  const created = await h.app.inject({
    method: "POST",
    url: "/api/agents",
    headers: { cookie: or.cookie },
    payload: { handle: "dev", harness: "claude", reportsTo: await h.refOf("or") },
  });
  expect(created.statusCode).toBe(409);
  expect(created.json().error.message).toBe("Claude Code isn't installed on this server.");
});

test("GET /api/harnesses/:id/models needs a session, 404s an unknown harness, and lists a harness's models", async () => {
  h = await makeTestApp();
  expect(
    (await h.app.inject({ method: "GET", url: "/api/harnesses/claude/models" })).statusCode,
  ).toBe(401);
  const or = await signUp(h.app, { handle: "or" });
  const get = (id: string) =>
    h?.app.inject({
      method: "GET",
      url: `/api/harnesses/${id}/models`,
      headers: { cookie: or.cookie },
    });
  expect((await get("nope"))?.statusCode).toBe(404);
  const ok = await get("claude");
  expect(ok?.statusCode).toBe(200);
  expect(ok?.json().models.map((m: { id: string }) => m.id)).toContain("sonnet");
});
