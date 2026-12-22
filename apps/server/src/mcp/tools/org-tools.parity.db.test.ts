import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { createFakeClaude } from "@brownie/harness/testing";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { writeKitFiles } from "../../kits/testing/kit-files.ts";
import { makeFixtureRepo } from "../../library/testing/fixture-repo.ts";
import { writeProfileFiles } from "../../profiles/testing/profile-files.ts";
import { secretValue } from "../../secrets/secret-service.ts";
import { makeTestApp, TEST_ORIGIN } from "../../test/helpers.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

/**
 * The org tools for projects, team settings and credential removal, as a Chief of Staff, against what the human
 * routes answer: the same effects and the same refusal sentences, and never a credential value.
 */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T;
let url: string;
let chiefToken: string;
let plainToken: string;
const NEW_TOOLS = [
  "create_project",
  "update_project",
  "delete_project",
  "get_team_settings",
  "update_team_settings",
  "delete_credential",
  "add_skill_source",
  "update_skill_source",
  "remove_skill_source",
  "rename_secret",
  "delete_secret",
];
let ghTmp: string;
let cookies: { owner: string; "other human": string };
const C_HANDLE = "or-chief-of-staff";
const LABEL = "Or's Chief of Staff";
const CRED_VALUE = "sk-ant-oat01-PARITY-VALUE";

const folder = () => realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-parity-")));
const as = (who: keyof typeof cookies, method: string, u: string, payload?: unknown) =>
  t.app.inject({
    method: method as "GET",
    url: u,
    ...(payload ? { payload: payload as object } : {}),
    headers: { cookie: cookies[who], origin: TEST_ORIGIN },
  });
const tool = async (name: string, args: object = {}) => {
  const r = await callTool(url, chiefToken, name, args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
const projects = async () =>
  (
    (await as("owner", "GET", "/api/projects")).json() as {
      projects: { name: string; hostPath: string }[];
    }
  ).projects;

beforeAll(async () => {
  ghTmp = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-parity-gh-")));
  t = await makeTestApp({
    env: {
      BROWNIE_CLAUDE_BIN: createFakeClaude({ scenario: "reply" }).bin,
      BROWNIE_GITHUB_URL: `file://${ghTmp}/gh`,
    },
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const o = await t.signUpUser({ handle: "or", name: "Or Levi" });
  const b = await t.signUpUser({ handle: "bea", name: "Bea Stone" });
  cookies = { owner: o.cookie, "other human": b.cookie };
  for (const name of ["shared", "spare", "hidden-cred"]) {
    const id = randomUUID();
    await t.db.insert(schema.credentials).values({
      id,
      name,
      harness: "claude",
      kind: "oauth_token",
      valueEnc: t.app.vault.seal(CRED_VALUE, `credentials:${id}`),
    });
  }
  const c = await t.seedAgent({ handle: C_HANDLE, reportsTo: o.user.id });
  await t.db.update(schema.agents).set({ chiefOfStaff: true }).where(eq(schema.agents.id, c.id));
  await t.seedAgent({ handle: "bea-dev", reportsTo: b.user.id, yaml: { credential: "shared" } });
  for (const name of ["held-by-dev", "held-by-chief"])
    await t.db.insert(schema.projects).values({ id: randomUUID(), name, hostPath: folder() });
  await t.seedAgent({
    handle: "bea-holder",
    reportsTo: b.user.id,
    yaml: { projects: ["held-by-dev"] },
  });
  chiefToken = t.app.agentTokens.mint(c.id).token;
  const plain = await t.seedAgent({ handle: "plain-dev", reportsTo: o.user.id });
  plainToken = t.app.agentTokens.mint(plain.id).token;
  // A Chief of Staff of the OTHER human: the owner can't see it, so a refusal names it by its label only.
  const hidden = await t.seedAgent({
    handle: "bea-hidden-chief",
    reportsTo: b.user.id,
    yaml: {
      credential: "hidden-cred",
      projects: ["held-by-chief"],
      skills: ["hidden-used-s", "gh-drop-s"],
      secrets: { TOK_A: "delete-me", TOK_B: "counted" },
    },
  });
  await t.db
    .update(schema.agents)
    .set({ chiefOfStaff: true })
    .where(eq(schema.agents.id, hidden.id));
});
afterAll(async () => t.close());

describe("projects", () => {
  test("create, update and delete change what the REST list returns", async () => {
    const a = folder();
    const created = await tool("create_project", { name: "site", host_path: a });
    expect(created.err).toBe(false);
    expect((await projects()).map((p) => p.name)).toContain("site");
    const b = folder();
    expect((await tool("update_project", { name: "site", host_path: b })).err).toBe(false);
    expect((await projects()).find((p) => p.name === "site")?.hostPath).toBe(b);
    expect((await tool("delete_project", { name: "site" })).json).toEqual({
      name: "site",
      deleted: true,
    });
    expect((await projects()).map((p) => p.name)).not.toContain("site");
  });

  test("a duplicate name is refused with the REST sentence", async () => {
    const dir = folder();
    expect((await tool("create_project", { name: "dup", host_path: dir })).err).toBe(false);
    const rest = await as("owner", "POST", "/api/projects", { name: "dup", hostPath: folder() });
    expect(rest.statusCode).toBe(409);
    const r = await tool("create_project", { name: "dup", host_path: folder() });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toBe("A project named dup already exists.");
  });

  test("delete_project is refused while an agent holds it, with the REST sentence", async () => {
    const rest = await as("owner", "DELETE", "/api/projects/held-by-dev");
    expect(rest.statusCode).toBe(409);
    const r = await tool("delete_project", { name: "held-by-dev" });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toContain("@bea-holder");
    expect((await projects()).map((p) => p.name)).toContain("held-by-dev");
  });

  test("delete_project names a hidden Chief of Staff holder by its label only", async () => {
    const r = await tool("delete_project", { name: "held-by-chief" });
    expect(r.err).toBe(true);
    expect(r.text).toBe("Granted to: Bea's Chief of Staff.");
    expect(r.text).not.toContain("bea-hidden-chief");
    expect(r.text).not.toContain(await t.refOf("bea-hidden-chief"));
    expect((await projects()).map((p) => p.name)).toContain("held-by-chief");
  });

  test("a missing project is refused like REST", async () => {
    const r = await tool("delete_project", { name: "ghost" });
    expect(r.err).toBe(true);
    expect(r.text).toBe((await as("owner", "DELETE", "/api/projects/ghost")).json().error.message);
  });
});

describe("team settings", () => {
  test("get and update agree with the REST GET", async () => {
    const r = await tool("update_team_settings", {
      patch: { warmWindowMinutes: 91, loopGuardMessages: 12 },
    });
    expect(r.err).toBe(false);
    const rest = (await as("owner", "GET", "/api/settings/team")).json();
    expect(rest).toMatchObject({ warmWindowMinutes: 91, loopGuardMessages: 12 });
    const got = await tool("get_team_settings");
    expect(got.json).toMatchObject({ warmWindowMinutes: 91, loopGuardMessages: 12 });
    expect(r.json).toMatchObject({ warmWindowMinutes: 91, loopGuardMessages: 12 });
  });

  test("an out-of-range value is refused with the REST range sentence and changes nothing", async () => {
    const rest = await as("owner", "PATCH", "/api/settings/team", { warmWindowMinutes: 0 });
    expect(rest.statusCode).toBe(400);
    const r = await tool("update_team_settings", { patch: { warmWindowMinutes: 0 } });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toMatch(/^Enter a whole number from \d+ to \d+\.$/);
    expect((await as("owner", "GET", "/api/settings/team")).json().warmWindowMinutes).toBe(91);
  });

  test("an unknown key (allowLocalRuntime included) is refused with the REST sentence", async () => {
    const rest = await as("owner", "PATCH", "/api/settings/team", { allowLocalRuntime: true });
    expect(rest.statusCode).toBe(400);
    const r = await tool("update_team_settings", { patch: { allowLocalRuntime: true } });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
  });

  test.each([
    ["owner", `@${C_HANDLE}`],
    ["other human", LABEL],
  ] as const)("updatedBy for the %s after the Chief of Staff's change", async (who, label) => {
    expect((await tool("update_team_settings", { patch: { loopGuardMessages: 13 } })).err).toBe(
      false,
    );
    const res = await as(who, "GET", "/api/settings/team");
    expect(res.json().updatedBy).toBe(label);
    if (who === "other human") expect(res.body).not.toContain(C_HANDLE);
  });

  test("a human's later change is stamped by the human for both viewers", async () => {
    const res = await as("other human", "PATCH", "/api/settings/team", {
      loopGuardMessages: 14,
    });
    expect(res.statusCode).toBe(200);
    for (const who of ["owner", "other human"] as const)
      expect((await as(who, "GET", "/api/settings/team")).json().updatedBy).toBe("@bea");
  });
});

describe("credentials", () => {
  test("delete_credential refuses one in use with the REST used-by sentence", async () => {
    const rest = await as("owner", "DELETE", "/api/credentials/shared");
    expect(rest.statusCode).toBe(409);
    const r = await tool("delete_credential", { name: "shared" });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toContain("bea-dev");
    expect(r.text).not.toContain(CRED_VALUE);
  });

  test("delete_credential names a hidden carrier by its owner's label only, never its handle", async () => {
    const rest = await as("owner", "DELETE", "/api/credentials/hidden-cred");
    expect(rest.statusCode).toBe(409);
    const r = await tool("delete_credential", { name: "hidden-cred" });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toMatch(/Carried by: Bea's Chief of Staff\./);
    expect(r.text).not.toContain("bea-hidden-chief");
    expect(r.text).not.toContain(await t.refOf("bea-hidden-chief"));
  });

  test("delete_credential removes an unused one; no result carries a value", async () => {
    const r = await tool("delete_credential", { name: "spare" });
    expect(r.json).toEqual({ name: "spare", deleted: true });
    expect(r.text).not.toContain(CRED_VALUE);
    const list = await as("owner", "GET", "/api/credentials");
    expect(list.json().credentials.map((c: { name: string }) => c.name)).not.toContain("spare");
    expect(list.body).not.toContain(CRED_VALUE);
  });

  test("results of every tool here are free of the credential value", async () => {
    const SENTINEL = "SENTINEL-NOT-A-SECRET-98765";
    const dir = folder();
    for (const [n, a] of [
      ["create_project", { name: SENTINEL, host_path: dir }],
      ["update_project", { name: SENTINEL, host_path: folder() }],
      ["get_team_settings", {}],
      ["delete_credential", { name: "nope" }],
      ["list_org_resources", {}],
    ] as const)
      expect((await tool(n, a)).text).not.toContain(CRED_VALUE);
    // Nothing a caller passes in lands in a credential's stored value.
    const rows = await t.db.select().from(schema.credentials);
    for (const r of rows)
      expect((r.valueEnc ?? Buffer.alloc(0)).toString("utf8")).not.toContain(SENTINEL);
    await tool("delete_project", { name: SENTINEL });
  });
});

describe("a plain agent", () => {
  test("is not offered the new tools and cannot call them", async () => {
    const list = (await mcpCall(url, plainToken, "tools/list", {})).json.result.tools as {
      name: string;
    }[];
    for (const n of NEW_TOOLS) expect(list.map((x) => x.name)).not.toContain(n);
    for (const n of NEW_TOOLS) {
      const r = await mcpCall(url, plainToken, "tools/call", { name: n, arguments: {} });
      expect(r.json?.result, n).toBeUndefined();
      expect(r.json?.error?.message ?? "", n).toContain(n);
    }
  });
});

const md = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: about ${name}\n${extra}---\n# ${name}\n`;
/** A folder of skill folders outside Brownie's own. */
const skillsFolder = (...names: string[]) => {
  const root = folder();
  for (const n of names) {
    mkdirSync(path.join(root, n));
    writeFileSync(path.join(root, n, "SKILL.md"), md(n));
  }
  return root;
};
const listed = async () =>
  ((await tool("list_library")).json.skills as { name: string; source_id?: string }[]) ?? [];
const restGroups = async () =>
  ((await as("owner", "GET", "/api/library/skills")).json() as { groups: { group: string }[] })
    .groups;

describe("skill sources", () => {
  test("adding a folder source makes its skills appear in list_library and the REST Library", async () => {
    const root = skillsFolder("alpha-s", "beta-s");
    const r = await tool("add_skill_source", { kind: "folder", path: root, skills: ["alpha-s"] });
    expect(r.err, r.text).toBe(false);
    expect(r.json).toMatchObject({ kind: "folder", state: "ready", skills: ["alpha-s"] });
    expect(r.text).not.toContain(root);
    const row = (await listed()).find((s) => s.name === "alpha-s");
    expect(row?.source_id).toBe(r.json.id);
    expect((await listed()).map((s) => s.name)).not.toContain("beta-s");
    expect((await restGroups()).map((g) => g.group)).toContain(`source:${r.json.id}`);
  });

  test("a taken name and a bad path are refused with the REST sentences", async () => {
    const root = skillsFolder("dup-s");
    expect(
      (await tool("add_skill_source", { kind: "folder", path: root, skills: ["dup-s"] })).err,
    ).toBe(false);
    const body = { kind: "folder", path: root, skills: ["dup-s"] };
    const rest = await as("owner", "POST", "/api/library/sources", body);
    expect(rest.statusCode).toBe(409);
    const r = await tool("add_skill_source", body);
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    const bad = await tool("add_skill_source", { kind: "folder", path: "code/web", skills: ["x"] });
    expect(bad.err).toBe(true);
    expect(bad.text).toBe("Start with / or ~/.");
  });

  test("a GitHub source is previewed and added in one call, then updated to the newer commit", async () => {
    const repo = path.join(ghTmp, "gh", "acme", "skills-repo.git");
    const first = { "gh-skill/SKILL.md": md("gh-skill") };
    const { shas } = await makeFixtureRepo(repo, {
      commits: [first, { "gh-skill/SKILL.md": md("gh-skill", "x: 1\n") }],
      branches: { old: 0 },
    });
    const r = await tool("add_skill_source", {
      kind: "github",
      repo: "acme/skills-repo",
      branch: "old",
      skills: ["gh-skill"],
    });
    expect(r.err, r.text).toBe(false);
    expect(r.json).toMatchObject({ kind: "github", repo: "acme/skills-repo", state: "ready" });
    expect(r.json.pin).toBe(shas[0]?.slice(0, 7));
    expect((await listed()).map((s) => s.name)).toContain("gh-skill");
    await t.db
      .update(schema.skillSources)
      .set({ branch: "main" })
      .where(eq(schema.skillSources.id, r.json.id));
    const u = await tool("update_skill_source", { id: r.json.id });
    expect(u.err, u.text).toBe(false);
    expect(u.json.pin).toBe(shas[1]?.slice(0, 7));
  });

  test("a bad repo is refused with the REST sentence", async () => {
    const rest = await as("owner", "POST", "/api/library/sources/preview", {
      kind: "github",
      repo: "https://u:t@github.com/a/b",
    });
    expect(rest.statusCode).toBe(400);
    const r = await tool("add_skill_source", {
      kind: "github",
      repo: "https://u:t@github.com/a/b",
      skills: ["x"],
    });
    expect(r.err).toBe(true);
    expect(r.text).toBe("Use owner/repo or a github.com URL.");
  });

  test("update_skill_source with nothing newer is refused with the REST sentence", async () => {
    const root = skillsFolder("static-s");
    const added = await tool("add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["static-s"],
    });
    const rest = await as("owner", "POST", `/api/library/sources/${added.json.id}/update`, {
      commit: "a".repeat(40),
    });
    expect(rest.statusCode).toBe(409);
    const r = await tool("update_skill_source", { id: added.json.id });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
  });

  test("remove_skill_source takes a source out of list_library; an unknown id is a REST 404", async () => {
    const root = skillsFolder("gone-s");
    const added = await tool("add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["gone-s"],
    });
    const r = await tool("remove_skill_source", { id: added.json.id });
    expect(r.json).toMatchObject({ id: added.json.id, removed: true });
    expect((await listed()).map((s) => s.name)).not.toContain("gone-s");
    const rest = await as("owner", "DELETE", `/api/library/sources/${added.json.id}`);
    const again = await tool("remove_skill_source", { id: added.json.id });
    expect(again.err).toBe(true);
    expect(again.text).toBe(rest.json().error.message);
  });

  test("removal refuses while a carried skill is in use, with the REST sentence", async () => {
    const root = skillsFolder("used-s");
    const added = await tool("add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["used-s"],
    });
    const b = (
      await t.db.select().from(schema.principals).where(eq(schema.principals.handle, "bea"))
    )[0];
    await t.seedAgent({
      handle: "bea-skill-user",
      reportsTo: b?.id as string,
      yaml: { skills: ["used-s"] },
    });
    const rest = await as("owner", "DELETE", `/api/library/sources/${added.json.id}`);
    expect(rest.statusCode).toBe(409);
    const r = await tool("remove_skill_source", { id: added.json.id });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
    expect(r.text).toBe("Used by @bea-skill-user.");
    expect((await listed()).map((s) => s.name)).toContain("used-s");
  });

  test("a hidden Chief of Staff carrier is named by its owner's label only", async () => {
    const root = skillsFolder("hidden-used-s");
    const added = await tool("add_skill_source", {
      kind: "folder",
      path: root,
      skills: ["hidden-used-s"],
    });
    const r = await tool("remove_skill_source", { id: added.json.id });
    expect(r.err).toBe(true);
    expect(r.text).toBe("Used by Bea's Chief of Staff.");
    expect(r.text).not.toContain("bea-hidden-chief");
    expect(r.text).not.toContain(await t.refOf("bea-hidden-chief"));
  });

  test("update_skill_source refuses an update that drops a skill a hidden Chief of Staff uses, naming it by label only", async () => {
    const repo = path.join(ghTmp, "gh", "acme", "drop-repo.git");
    const both = { "gh-drop-s/SKILL.md": md("gh-drop-s"), "gh-keep-s/SKILL.md": md("gh-keep-s") };
    const { shas } = await makeFixtureRepo(repo, {
      commits: [both, { "gh-keep-s/SKILL.md": md("gh-keep-s", "x: 1\n") }],
      branches: { old: 0 },
    });
    const added = await tool("add_skill_source", {
      kind: "github",
      repo: "acme/drop-repo",
      branch: "old",
      skills: ["gh-drop-s", "gh-keep-s"],
    });
    expect(added.err, added.text).toBe(false);
    await t.db
      .update(schema.skillSources)
      .set({ branch: "main" })
      .where(eq(schema.skillSources.id, added.json.id));
    const r = await tool("update_skill_source", { id: added.json.id });
    expect(r.err).toBe(true);
    expect(r.text).toBe("Update would remove skill gh-drop-s, used by Bea's Chief of Staff.");
    expect(r.text).not.toContain("bea-hidden-chief");
    expect(r.text).not.toContain(await t.refOf("bea-hidden-chief"));
    const rest = await as("owner", "POST", `/api/library/sources/${added.json.id}/update`, {
      commit: shas[1],
    });
    expect(rest.statusCode).toBe(409);
    expect(r.text).toBe(rest.json().error.message);
    // Nothing moved: the source is still on the first commit and still carries both skills.
    expect((await listed()).map((x) => x.name)).toEqual(
      expect.arrayContaining(["gh-drop-s", "gh-keep-s"]),
    );
    const [row] = await t.db
      .select()
      .from(schema.skillSources)
      .where(eq(schema.skillSources.id, added.json.id));
    expect(row?.commit).toBe(shas[0]);
  });
});

describe("secrets", () => {
  const VALUE = "real-secret-value-4242";
  const keyOf = (s: { key: string }) => s.key;
  const secrets = async () =>
    (
      (await as("owner", "GET", "/api/secrets")).json() as {
        secrets: { key: string; displayName: string }[];
      }
    ).secrets;
  const create = async (key: string) =>
    expect(
      (
        await as("owner", "POST", "/api/secrets", {
          key,
          displayName: `Label ${key}`,
          value: VALUE,
        })
      ).statusCode,
    ).toBe(201);

  test("rename_secret changes the label like REST PATCH, restarts nobody and keeps the value", async () => {
    await create("rename-me");
    await t.seedAgent({
      handle: "bea-rename-user",
      reportsTo: (
        await t.db.select().from(schema.principals).where(eq(schema.principals.handle, "bea"))
      )[0]?.id as string,
      yaml: { secrets: { TOK: "rename-me" } },
    });
    const restart = vi.spyOn(t.app.runtimes, "requestRestart");
    const r = await tool("rename_secret", { key: "rename-me", display_name: "Renamed" });
    expect(r.json).toEqual({ key: "rename-me", display_name: "Renamed" });
    expect((await secrets()).find((s) => s.key === "rename-me")?.displayName).toBe("Renamed");
    expect(restart).not.toHaveBeenCalled();
    restart.mockRestore();
    expect(await secretValue(t.db, t.app.vault, "rename-me")).toBe(VALUE);
    expect(r.text).not.toContain(VALUE);
  });

  test("rename of a missing key is the REST sentence", async () => {
    const rest = await as("owner", "PATCH", "/api/secrets/nope-key", { displayName: "X" });
    expect(rest.statusCode).toBe(404);
    const r = await tool("rename_secret", { key: "nope-key", display_name: "X" });
    expect(r.err).toBe(true);
    expect(r.text).toBe(rest.json().error.message);
  });

  test("delete_secret restarts every user (a hidden Chief of Staff too) and removes it from GET", async () => {
    await create("delete-me");
    const bea = (
      await t.db.select().from(schema.principals).where(eq(schema.principals.handle, "bea"))
    )[0];
    const user = await t.seedAgent({
      handle: "bea-del-user",
      reportsTo: bea?.id as string,
      yaml: { secrets: { TOK: "delete-me" } },
    });
    const chief = (
      await t.db
        .select()
        .from(schema.principals)
        .where(eq(schema.principals.handle, "bea-hidden-chief"))
    )[0] as { id: string };
    const restart = vi
      .spyOn(t.app.runtimes, "requestRestart")
      .mockResolvedValue(undefined as never);
    const r = await tool("delete_secret", { key: "delete-me" });
    expect(r.json).toEqual({ key: "delete-me", deleted: true });
    expect(restart.mock.calls.map((c) => c[0]).sort()).toEqual([user.id, chief.id].sort());
    restart.mockRestore();
    expect((await secrets()).map(keyOf)).not.toContain("delete-me");
    expect(await secretValue(t.db, t.app.vault, "delete-me")).toBeUndefined();
    expect(r.text).not.toContain(VALUE);
    const rest = await as("owner", "DELETE", "/api/secrets/delete-me");
    expect(rest.statusCode).toBe(404);
    const again = await tool("delete_secret", { key: "delete-me" });
    expect(again.err).toBe(true);
    expect(again.text).toBe(rest.json().error.message);
  });

  test("list_org_resources used_by counts the agents the Chief of Staff's owner can see", async () => {
    await create("counted");
    const bea = (
      await t.db.select().from(schema.principals).where(eq(schema.principals.handle, "bea"))
    )[0];
    await t.seedAgent({
      handle: "bea-count-user",
      reportsTo: bea?.id as string,
      yaml: { secrets: { TOK: "counted" } },
    });
    const res = (await tool("list_org_resources")).json.secrets as {
      key: string;
      used_by: number;
    }[];
    expect(res.find((s) => s.key === "counted")?.used_by).toBe(1);
  });
});

describe("no tool can set a secret value", () => {
  type Prop = {
    type?: string;
    enum?: unknown[];
    anyOf?: Prop[];
    items?: Prop;
  };
  type Tool = { name: string; inputSchema: { properties?: Record<string, Prop> } };
  const BASE = "sentinel-baseline-value";
  let tools: Tool[];
  /** The org tools: what a Chief of Staff lists and a plain agent doesn't (the shared tools have their own schemas). */
  let orgNames: Set<string>;
  let sourceId: string;
  /** Every decrypted secret and credential value, read before the calls: no tool result may hold any of them. */
  let values: string[];
  /**
   * A sentinel the name and key validators take (NAME_PATTERN, /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/), so a call reaches
   * the service instead of stopping at the schema.
   */
  const sentinelOf = (pass: string, i: number) => `${pass}${i}-${randomUUID().slice(0, 8)}`;
  const argFor = (p: Prop, sentinel: string, real?: string): unknown => {
    if (p.enum) return p.enum[0];
    if (p.anyOf)
      return argFor(
        p.anyOf.find((x) => x.type === "string" || x.type === "array") ?? (p.anyOf[0] as Prop),
        sentinel,
        real,
      );
    if (p.type === "string") return real ?? sentinel;
    if (p.type === "array") return [argFor(p.items ?? { type: "string" }, sentinel, real)];
    if (p.type === "boolean") return true;
    if (p.type === "number" || p.type === "integer") return 1;
    if (p.type === "object") return { [sentinel]: sentinel };
    return real ?? sentinel;
  };
  /** The real key, name, target or id an argument names, for the pass aimed at what exists; undefined for the rest. */
  const realFor = (tool: string, prop: string): string | undefined => {
    const byTool = () => {
      if (tool.includes("profile")) return "real-prof";
      if (tool.includes("kit")) return "real-kit";
      if (tool.includes("project")) return "held-by-dev";
      if (tool.includes("credential")) return "shared";
      if (tool.includes("secret")) return "s-one";
      return undefined;
    };
    switch (prop) {
      case "key":
        return "s-one";
      case "target":
      case "from_agent":
        return "plain-dev";
      case "reports_to":
        return "@or";
      case "id":
        return sourceId;
      case "credential":
        return "shared";
      case "profile":
      case "may_spawn":
        return "real-prof";
      case "kits":
        return "real-kit";
      case "projects":
        return "held-by-dev";
      case "name":
      case "from":
        return byTool();
      default:
        return undefined;
    }
  };
  /** Every secret row as stored: the sealed value and the label, by key. */
  const snapshot = async () =>
    new Map(
      (await t.db.select().from(schema.secrets)).map((r) => [
        r.key,
        { value: Buffer.from(r.valueEnc).toString("hex"), label: r.displayName },
      ]),
    );
  type Snap = Awaited<ReturnType<typeof snapshot>>;
  /** The rows are those of `before` (less `deleted`), each with its sealed value; a label changes only when renamed. */
  const expectUnchanged = (before: Snap, after: Snap, renamed: Set<string>, deleted: string[]) => {
    expect([...after.keys()].sort()).toEqual(
      [...before.keys()].filter((k) => !deleted.includes(k)).sort(),
    );
    for (const [key, row] of after) {
      expect(row.value, `${key}'s sealed value`).toBe(before.get(key)?.value);
      if (!renamed.has(key)) expect(row.label, `${key}'s label`).toBe(before.get(key)?.label);
    }
  };
  const call = async (name: string, args: object) =>
    (await callTool(url, chiefToken, name, args)).content?.[0]?.text ?? "";
  /** No result holds a stored value; no stored value holds a sentinel. */
  const expectClean = async (results: { name: string; text: string }[], sentinels: string[]) => {
    for (const r of results) for (const v of values) expect(r.text, r.name).not.toContain(v);
    for (const row of await t.db.select().from(schema.secrets)) {
      const value = await secretValue(t.db, t.app.vault, row.key);
      for (const s of sentinels) expect(value, `${row.key} holds ${s}`).not.toContain(s);
    }
  };

  beforeAll(async () => {
    for (const key of ["s-one", "s-two", "s-three"])
      expect(
        (await as("owner", "POST", "/api/secrets", { key, displayName: `S ${key}`, value: BASE }))
          .statusCode,
      ).toBe(201);
    await writeProfileFiles(t.db, t.brownieHome, "real-prof", {
      "profile.yaml":
        "description: Real\nharness: claude\nrunner: this-machine-docker\nsecrets: { TOK: s-one }\n",
      "AGENTS.md": "# real\n",
    });
    await t.app.profiles.scan();
    await writeKitFiles(t.db, t.brownieHome, "real-kit", {
      "kit.yaml": "description: Real.\nsecrets: { TOK2: s-two }\n",
    });
    await t.app.kits.scan();
    const added = await tool("add_skill_source", {
      kind: "folder",
      path: skillsFolder("real-s"),
      skills: ["real-s"],
    });
    expect(added.err, added.text).toBe(false);
    sourceId = added.json.id;
    tools = (await mcpCall(url, chiefToken, "tools/list", {})).json.result.tools as Tool[];
    for (const n of NEW_TOOLS) expect(tools.map((x) => x.name)).toContain(n);
    const plain = new Set(
      ((await mcpCall(url, plainToken, "tools/list", {})).json.result.tools as Tool[]).map(
        (x) => x.name,
      ),
    );
    orgNames = new Set(tools.map((x) => x.name).filter((n) => !plain.has(n)));
    expect(orgNames).toContain("create_profile");
    const secretValues = await Promise.all(
      (await t.db.select().from(schema.secrets)).map((r) => secretValue(t.db, t.app.vault, r.key)),
    );
    // A credential without a stored value (a keychain-backed kind) has nothing to leak.
    const credValues = (await t.db.select().from(schema.credentials)).map((c) =>
      c.valueEnc ? t.app.vault.open(c.valueEnc, `credentials:${c.id}`) : undefined,
    );
    values = [...new Set([...secretValues, ...credValues].filter((v): v is string => Boolean(v)))];
    expect(values).toEqual(expect.arrayContaining([BASE, "real-secret-value-4242", CRED_VALUE]));
  });

  test("every org tool, with a name-shaped sentinel in each string argument, leaves every stored secret as it was", async () => {
    const before = await snapshot();
    const sentinels: string[] = [];
    const results: { name: string; text: string; sentinel: string }[] = [];
    for (const [i, tl] of tools.entries()) {
      const sentinel = sentinelOf("s", i);
      sentinels.push(sentinel);
      const args: Record<string, unknown> = Object.fromEntries(
        Object.entries(tl.inputSchema.properties ?? {}).map(([k, p]) => [k, argFor(p, sentinel)]),
      );
      // create_profile takes one source, and a copy no credential: past the schema to the service.
      if (tl.name === "create_profile") {
        delete args.from_agent;
        delete args.credential;
      }
      results.push({ name: tl.name, text: await call(tl.name, args), sentinel });
    }
    expectUnchanged(before, await snapshot(), new Set(), []);
    await expectClean(results, sentinels);
    // Secret tools echo nothing the caller sent beyond the label they set.
    for (const r of results.filter(
      (x) => x.name === "delete_secret" || x.name === "list_org_resources",
    ))
      expect(r.text, r.name).not.toContain(r.sentinel);
  });

  test("every org tool aimed at real keys, names, targets and ids, with sentinels elsewhere, rewrites no secret value", async () => {
    const before = await snapshot();
    const sentinels: string[] = [];
    const results: { name: string; text: string }[] = [];
    const renamed = new Set<string>();
    // delete_secret runs on its own below: here every row must survive. The other removals go last, so the tools
    // before them still find what they name.
    const last = (n: string) => /^(delete|remove|archive)_/.test(n);
    const order = tools
      .filter((x) => x.name !== "delete_secret")
      .sort((a, b) => Number(last(a.name)) - Number(last(b.name)));
    for (const [i, tl] of order.entries()) {
      const sentinel = sentinelOf("r", i);
      sentinels.push(sentinel);
      const args: Record<string, unknown> = Object.fromEntries(
        Object.entries(tl.inputSchema.properties ?? {}).map(([k, p]) => [
          k,
          argFor(p, sentinel, realFor(tl.name, k)),
        ]),
      );
      // create_profile takes one source, and a copy no credential: the copy of the real profile reaches the service.
      if (tl.name === "create_profile") {
        delete args.from_agent;
        delete args.credential;
      }
      if (tl.name === "rename_secret") renamed.add(String(args.key));
      results.push({ name: tl.name, text: await call(tl.name, args) });
    }
    // Every live secret's key through rename_secret: it may relabel, never rewrite a value.
    for (const [i, key] of [...before.keys()].entries()) {
      const sentinel = sentinelOf("k", i);
      sentinels.push(sentinel);
      renamed.add(key);
      results.push({
        name: "rename_secret",
        text: await call("rename_secret", { key, display_name: sentinel }),
      });
    }
    // Every org tool call reached its service: none stopped at the schema as an MCP invalid-params error.
    expect(
      results
        .filter((r) => orgNames.has(r.name) && /Input validation error|-32602/.test(r.text))
        .map((r) => `${r.name}: ${r.text}`),
    ).toEqual([]);
    expectUnchanged(before, await snapshot(), renamed, []);
    await expectClean(results, sentinels);
    expect(await secretValue(t.db, t.app.vault, "s-one")).toBe(BASE);
  });

  test("delete_secret on a real key removes that row only; every other row keeps its sealed value and label", async () => {
    const before = await snapshot();
    const sentinel = sentinelOf("d", 0);
    const props = tools.find((x) => x.name === "delete_secret")?.inputSchema.properties ?? {};
    const args = Object.fromEntries(
      Object.entries(props).map(([k, p]) => [
        k,
        argFor(p, sentinel, k === "key" ? "s-three" : undefined),
      ]),
    );
    const text = await call("delete_secret", args);
    expect(JSON.parse(text)).toEqual({ key: "s-three", deleted: true });
    expectUnchanged(before, await snapshot(), new Set(), ["s-three"]);
    await expectClean([{ name: "delete_secret", text }], [sentinel]);
  });
});
