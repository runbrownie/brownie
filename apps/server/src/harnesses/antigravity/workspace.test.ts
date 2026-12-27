import { type Entry, MCP_SECRET_MSG } from "@brownie/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { Effective } from "../../agents/config-resolver.ts";
import { createFakeDrive } from "../../drive/testing/fake-drive.ts";
import { WorkspaceError } from "../../workspace/errors.ts";
import type { WorkspaceContext } from "../types.ts";
import { agyDenyRules } from "./deny.ts";
import { prepareAgyWorkspace } from "./workspace.ts";

const HOME = "/agents/dev/.agy-home";
const SKILL = "/library/src1/review";
const BWN = "/usr/local/bin/bwn";
let drive: ReturnType<typeof createFakeDrive>;

beforeEach(async () => {
  drive = createFakeDrive();
  await drive.write(`${SKILL}/SKILL.md`, Buffer.from("---\nname: review\n---\n"));
});

function ctx(
  o: { deny?: string[]; credential?: string; mcp?: Entry<unknown>[]; env?: Entry<unknown>[] } = {},
): WorkspaceContext {
  return {
    drive,
    agentFolder: "/agents/dev",
    configFolder: HOME,
    driveRoot: "/home/agent/brownie",
    cwd: "/home/agent",
    writeGenerated: async (p, text) => {
      await drive.write(p, Buffer.from(text));
    },
    skills: [{ name: "review", dir: SKILL, own: false }],
    credential: { kind: o.credential ?? "google" },
    log: { info() {} },
    handle: "dev",
    mcpUrl: "http://host/mcp",
    bwnPath: BWN,
    home: "/home/agent",
    effective: {
      doc: { settings: { deny: o.deny ?? [] }, mcp: {} },
      config: { harness: "antigravity" },
      capabilities: { mcpServers: o.mcp ?? [], env: o.env ?? [] },
    } as unknown as Effective,
  };
}

const text = async (p: string) => (await drive.read(p))?.body.toString("utf8");

describe("prepareAgyWorkspace", () => {
  it("writes settings.json and hooks.json as generated, read-only files", async () => {
    const writes: string[] = [];
    const c = ctx({ deny: ["command(rm -rf /)"] });
    const inner = c.writeGenerated;
    c.writeGenerated = async (p, t) => {
      writes.push(p);
      await inner(p, t);
    };
    await prepareAgyWorkspace(c, { home: HOME });
    // AGENTS.md is DrivePrepare's, as for Codex.
    expect(writes.sort()).toEqual([
      `${HOME}/antigravity-cli/settings.json`,
      `${HOME}/config/hooks.json`,
    ]);
    expect(JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "")).toEqual({
      permissions: {
        deny: agyDenyRules(["command(rm -rf /)"], {
          home: "/home/agent",
          agyPaths: [],
          bwnPath: BWN,
        }),
      },
    });
    const deny = JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "").permissions
      .deny;
    expect(deny).toEqual(
      expect.arrayContaining([
        "command(rm -rf /)",
        "command(agy logout)",
        "command(/usr/local/bin/agy login)",
        `command(${BWN} run -- rm -rf /)`,
      ]),
    );
  });

  it("hooks.json runs <bwnPath> hook antigravity on all six events", async () => {
    await prepareAgyWorkspace(ctx(), { home: HOME });
    const cmd = { type: "command", command: `${BWN} hook antigravity` };
    const matched = [{ matcher: "*", hooks: [cmd] }];
    expect(JSON.parse((await text(`${HOME}/config/hooks.json`)) ?? "")).toEqual({
      brownie: {
        SessionStart: [cmd],
        PreToolUse: matched,
        PostToolUse: matched,
        PreInvocation: [cmd],
        PostInvocation: [cmd],
        Stop: [cmd],
      },
    });
  });

  it("a Host's ~/ rule expands to its home, and the adapter's agy paths are always denied", async () => {
    const c = { ...ctx({ deny: ["read_file(~/.ssh)"] }), home: "/Users/or" };
    await prepareAgyWorkspace(c, { home: HOME, bins: ["/Users/or/.local/bin/agy"] });
    const deny: string[] = JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "")
      .permissions.deny;
    expect(deny[0]).toBe("read_file(/Users/or/.ssh)");
    expect(deny).toContain("command(/Users/or/.local/bin/agy logout)");
  });

  it("an ssh host's ~/ rule expands to the process home and the real home", async () => {
    const c = {
      ...ctx({ deny: ["read_file(~/.ssh)"] }),
      home: "/home/u/.brownie/homes/dev",
      realHome: "/home/u",
    };
    await prepareAgyWorkspace(c, { home: HOME });
    const deny: string[] = JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "")
      .permissions.deny;
    expect(deny.slice(0, 2)).toEqual([
      "read_file(/home/u/.brownie/homes/dev/.ssh)",
      "read_file(/home/u/.ssh)",
    ]);
  });

  it("a Host's ~/ rule is one rule when there is no real home to add", async () => {
    await prepareAgyWorkspace(ctx({ deny: ["read_file(~/.ssh)"] }), { home: HOME });
    const deny: string[] = JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "")
      .permissions.deny;
    expect(deny.filter((r) => r.endsWith("/.ssh)"))).toEqual(["read_file(/home/agent/.ssh)"]);
  });

  it("an API key adds modelProvider gemini; a google credential doesn't", async () => {
    await prepareAgyWorkspace(ctx({ credential: "api_key" }), { home: HOME });
    expect(JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? "")).toEqual({
      permissions: { deny: agyDenyRules([], { home: "/home/agent", agyPaths: [], bwnPath: BWN }) },
      modelProvider: "gemini",
    });
    await prepareAgyWorkspace(ctx({ credential: "google" }), { home: HOME });
    expect(
      JSON.parse((await text(`${HOME}/antigravity-cli/settings.json`)) ?? ""),
    ).not.toHaveProperty("modelProvider");
  });

  it("a planted config/agents/x.md and mcp_config.json are emptied", async () => {
    await drive.write(`${HOME}/config/agents/x.md`, Buffer.from("x"));
    await drive.write(`${HOME}/config/plugins/p.json`, Buffer.from("x"));
    await drive.write(`${HOME}/config/rules/r.md`, Buffer.from("x"));
    await drive.write(`${HOME}/config/mcp_config.json`, Buffer.from('{"mcpServers":{"a":{}}}'));
    await prepareAgyWorkspace(ctx(), { home: HOME });
    for (const d of ["agents", "plugins", "rules"])
      expect(await drive.list(`${HOME}/config/${d}`)).toEqual([]);
    expect(await text(`${HOME}/config/mcp_config.json`)).toBe("{}");
  });

  it("skills are linked under config/skills", async () => {
    await drive.write(`${HOME}/config/skills/planted/SKILL.md`, Buffer.from("x"));
    const p = await prepareAgyWorkspace(ctx(), { home: HOME });
    const entries = await drive.list(`${HOME}/config/skills`);
    expect(entries.map((e) => [e.name, e.kind, e.linkTarget])).toEqual([["review", "link", SKILL]]);
    expect(p.skillsDir).toBe(`/home/agent/brownie${HOME}/config/skills`);
  });

  it("env names the gemini dir and the three AGY_* switches", async () => {
    const p = await prepareAgyWorkspace(ctx(), { home: HOME });
    expect(p.env).toEqual({
      BROWNIE_AGY_HOME: `/home/agent/brownie${HOME}`,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    });
    expect(p.configDir).toBe(`/home/agent/brownie${HOME}`);
    expect(p.mcpLeftOut).toEqual([]);
  });

  it("MCP servers go per session: none in mcp_config.json, a secret-header one left out", async () => {
    const own = (key: string, value: unknown) =>
      ({ key, value, source: { kind: "own" }, overridden: [] }) as Entry<unknown>;
    const secretValue = "ghp_FAKEsecretvalue";
    const logs: unknown[] = [];
    const c = ctx({
      mcp: [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a ${VAR} placeholder under test
        own("gh", { type: "http", url: "https://h/mcp", headers: { A: "Bearer ${GITHUB_TOKEN}" } }),
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a ${VAR} placeholder under test
        own("fs", { command: "node", env: { L: "${LOG}", T: "${GITHUB_TOKEN}" } }),
      ],
      env: [
        own("GITHUB_TOKEN", { kind: "secret", key: "gh" }),
        own("LOG", { kind: "literal", value: "debug" }),
      ],
    });
    c.log = { info: (...a: unknown[]) => logs.push(a) };
    const p = await prepareAgyWorkspace(c, { home: HOME });
    expect(p.sessionMcpServers?.map((s) => [s.name, "command" in s ? s.command : s.url])).toEqual([
      ["brownie", "http://host/mcp"],
      ["fs", BWN],
    ]);
    expect(p.mcpLeftOut).toEqual([{ server: "gh", message: MCP_SECRET_MSG.remote }]);
    expect(await text(`${HOME}/config/mcp_config.json`)).toBe("{}");
    // Review Focus 2: names only, never a value, in the prepared workspace or the logs.
    expect(JSON.stringify([p, logs])).not.toContain(secretValue);
    for (const f of await drive.list(`${HOME}/config`))
      if (f.kind === "file")
        expect(await text(`${HOME}/config/${f.name}`)).not.toContain(secretValue);
  });

  it("refuses a repo's hooks.json with the §3.1 copy", async () => {
    const c = { ...ctx(), cwd: "/home/agent/brownie/agents/dev" };
    await drive.write("/agents/dev/.git/HEAD", Buffer.from("ref"));
    await drive.write("/agents/dev/.agents/hooks.json", Buffer.from("{}"));
    const err = await prepareAgyWorkspace(c, { home: HOME }).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err.message).toBe(
      "Antigravity won't start: the workspace has .agents/hooks.json, which would add hooks Brownie doesn't control. Remove it, then Restart.",
    );
    expect(err.fix).toBe("config");
  });

  it("skips the repo check off the drive (Docker) and logs it once", async () => {
    const logs: [object, string][] = [];
    const c = {
      ...ctx(),
      cwd: "/home/agent/work",
      log: { info: (o: object, m: string) => logs.push([o, m]) },
    };
    await drive.write("/home/agent/work/.agents/hooks.json", Buffer.from("{}"));
    await prepareAgyWorkspace(c, { home: HOME });
    expect(logs).toEqual([
      [
        { cwd: "/home/agent/work" },
        "antigravity repo check skipped: workspace is not on the drive",
      ],
    ]);
  });

  it("a google start checks the account file, links the token and returns the file's etag", async () => {
    const key = "0123456789abcdef";
    const account = `/accounts/antigravity/${key}/.gemini/antigravity-cli/antigravity-oauth-token-unified`;
    await drive.write(account, Buffer.from("FAKE-agy-token"));
    const c = {
      ...ctx(),
      drive: drive.within(["/agents/dev"]),
      accountDrive: drive.within([`/accounts/antigravity/${key}`]),
      credential: { kind: "google", accountKey: key },
    };
    const out = await prepareAgyWorkspace(c, { home: HOME });
    expect(out.accountEtag).toBe((await drive.stat(account))?.etag);
    expect(
      await drive.stat(`${HOME}/antigravity-cli/antigravity-oauth-token-unified`),
    ).toMatchObject({ kind: "link", linkTarget: account });
    // agy's atomic rewrite left a newer plain file: the next start writes it back, and its etag is the one a later
    // refusal is weighed by (`SignInLost.raise`), so the refusal still marks the sign-in lost.
    const at = `${HOME}/antigravity-cli/antigravity-oauth-token-unified`;
    await drive.unlink(at);
    await drive.write(at, Buffer.from("FAKE-agy-token-refreshed"));
    const restored = await prepareAgyWorkspace(c, { home: HOME });
    expect((await drive.read(account))?.body.toString()).toBe("FAKE-agy-token-refreshed");
    expect(restored.accountEtag).toBe((await drive.stat(account))?.etag);
    expect(restored.accountEtag).not.toBe(out.accountEtag);
    // Moved to a key: the link goes.
    await prepareAgyWorkspace(ctx({ credential: "api_key" }), { home: HOME });
    expect(
      await drive.stat(`${HOME}/antigravity-cli/antigravity-oauth-token-unified`),
    ).toBeUndefined();
  });
});
