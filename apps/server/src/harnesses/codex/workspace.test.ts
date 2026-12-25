import { type Entry, MCP_SECRET_MSG } from "@brownie/shared";
import { parse } from "smol-toml";
import { beforeEach, describe, expect, it } from "vitest";
import type { Effective } from "../../agents/config-resolver.ts";
import { createFakeDrive } from "../../drive/testing/fake-drive.ts";
import { WorkspaceError } from "../../workspace/errors.ts";
import type { WorkspaceContext } from "../types.ts";
import { prepareCodexWorkspace } from "./workspace.ts";

const HOME = "/agents/dev/.codex-home";
const SKILL = "/library/src1/review";
let drive: ReturnType<typeof createFakeDrive>;

beforeEach(async () => {
  drive = createFakeDrive();
  await drive.write(`${SKILL}/SKILL.md`, Buffer.from("---\nname: review\n---\n"));
  await drive.write("/agents/dev/AGENTS.md", Buffer.from("my notes"));
});

const entry = (key: string, value: unknown) =>
  ({ key, value, source: { kind: "own" }, overridden: [] }) as Entry<unknown>;

/** A Docker runner's paths unless `host` is set (the cwd is the agent's folder on the mount). */
function ctx(
  o: {
    settings?: Record<string, unknown>;
    mcp?: Entry<unknown>[];
    env?: Entry<unknown>[];
    host?: boolean;
  } = {},
): WorkspaceContext {
  const driveRoot = o.host ? "/home/u/.brownie/drive/dev" : "/home/agent/brownie";
  return {
    drive,
    agentFolder: "/agents/dev",
    configFolder: HOME,
    driveRoot,
    cwd: o.host ? `${driveRoot}/agents/dev` : "/home/agent",
    writeGenerated: async (p, text) => {
      await drive.write(p, Buffer.from(text));
    },
    skills: [{ name: "review", dir: SKILL, own: false }],
    credential: { kind: "api_key" },
    log: { info() {} },
    handle: "dev",
    mcpUrl: "http://host/mcp",
    bwnPath: "/usr/local/bin/bwn",
    home: "/home/agent",
    effective: {
      doc: { settings: o.settings ?? {}, mcp: {} },
      config: { harness: "codex" },
      capabilities: { mcpServers: o.mcp ?? [], env: o.env ?? [] },
    } as unknown as Effective,
  };
}

const text = async (p: string) => (await drive.read(p))?.body.toString("utf8");
const names = async (p: string) => (await drive.list(p)).map((e) => e.name);

describe("prepareCodexWorkspace", () => {
  it("writes CODEX_HOME with config.toml and rules on the drive, and names it as the runner shows it", async () => {
    const p = await prepareCodexWorkspace(
      ctx({
        settings: { web_search: "disabled", forbidden_commands: [["git", "push", "--force"]] },
      }),
    );
    expect(p.env).toEqual({ CODEX_HOME: `/home/agent/brownie${HOME}` });
    expect(p.configDir).toBe(`/home/agent/brownie${HOME}`);
    expect(p.skillsDir).toBe(`/home/agent/brownie${HOME}/skills`);
    const toml = await text(`${HOME}/config.toml`);
    expect(toml).toContain('web_search = "disabled"');
    expect(toml).toContain("[mcp_servers.brownie]");
    expect(await text(`${HOME}/rules/brownie.rules`)).toContain(
      'prefix_rule(pattern=["git", "push", "--force"], decision="forbidden")\n',
    );
    expect(await text("/agents/dev/AGENTS.md")).toBe("my notes");
  });

  it("the generated rules forbid codex logout", async () => {
    for (const settings of [{}, { forbidden_commands: [["git", "push", "--force"]] }]) {
      await prepareCodexWorkspace(ctx({ settings }));
      const rules = ((await text(`${HOME}/rules/brownie.rules`)) ?? "").split("\n").filter(Boolean);
      const parsed = rules.map((l) => {
        const m = /^prefix_rule\(pattern=(\[.*\]), decision="(\w+)"\)$/.exec(l);
        return { pattern: JSON.parse(m?.[1] ?? "null") as string[], decision: m?.[2] };
      });
      expect(parsed).toContainEqual({ pattern: ["codex", "logout"], decision: "forbidden" });
    }
  });

  it("the generated rules also forbid the logout by the Codex binary's absolute path, once per path", async () => {
    await prepareCodexWorkspace(ctx({ settings: {} }), {
      bins: ["codex", "/usr/local/bin/codex", "/usr/local/bin/codex"],
    });
    const rules = (await text(`${HOME}/rules/brownie.rules`)) ?? "";
    const line = 'prefix_rule(pattern=["/usr/local/bin/codex", "logout"], decision="forbidden")\n';
    expect(rules.split(line)).toHaveLength(2);
    expect(rules).toContain('prefix_rule(pattern=["codex", "logout"], decision="forbidden")\n');
  });

  it("Codex's generated config always marks the cwd untrusted", async () => {
    for (const host of [false, true]) {
      const c = ctx({ host });
      await prepareCodexWorkspace(c);
      const toml = parse((await text(`${HOME}/config.toml`)) ?? "") as {
        projects?: Record<string, { trust_level?: string }>;
      };
      expect(toml.projects).toEqual({ [c.cwd]: { trust_level: "untrusted" } });
      expect(await text(`${HOME}/config.toml`)).not.toMatch(/=\s*"trusted"/);
    }
  });

  it("Codex forbidden prefixes gain bwn run twins in brownie.rules; codex.toml is not rewritten", async () => {
    const settings = { forbidden_commands: [["git", "push", "--force"]] };
    await prepareCodexWorkspace(ctx({ settings }));
    const rule = (p: string[]) =>
      `prefix_rule(pattern=[${p.map((t) => JSON.stringify(t)).join(", ")}], decision="forbidden")\n`;
    const g = ["git", "push", "--force"];
    const logout = [
      ["codex", "logout"],
      ["bwn", "run", "codex", "logout"],
      ["bwn", "run", "--", "codex", "logout"],
      ["/usr/local/bin/bwn", "run", "codex", "logout"],
      ["/usr/local/bin/bwn", "run", "--", "codex", "logout"],
    ];
    expect(await text(`${HOME}/rules/brownie.rules`)).toBe(
      [
        g,
        ["bwn", "run", ...g],
        ["bwn", "run", "--", ...g],
        ["/usr/local/bin/bwn", "run", ...g],
        ["/usr/local/bin/bwn", "run", "--", ...g],
        ...logout,
      ]
        .map(rule)
        .join(""),
    );
    expect(settings).toEqual({ forbidden_commands: [["git", "push", "--force"]] });
  });

  it("links skills in CODEX_HOME/skills and drops anything else there but .system", async () => {
    await drive.write(`${HOME}/skills/.system/keep`, Buffer.from("x"));
    await drive.write(`${HOME}/skills/placed/SKILL.md`, Buffer.from("x"));
    await drive.write("/library/src1/gone/SKILL.md", Buffer.from("x"));
    await drive.link(`${HOME}/skills/stale`, "/library/src1/gone");
    await prepareCodexWorkspace(ctx());
    expect(await names(`${HOME}/skills`)).toEqual([".system", "review"]);
    expect((await drive.stat(`${HOME}/skills/review`))?.linkTarget).toBe(SKILL);
    expect(await text(`${HOME}/skills/.system/keep`)).toBe("x");
  });

  it("empties CODEX_HOME/rules but for brownie.rules, and removes a placed hooks.json, at every start", async () => {
    await drive.write(`${HOME}/rules/placed.rules`, Buffer.from("x"));
    await drive.write(`${HOME}/rules/factory.rules`, Buffer.from("old"));
    await drive.write(`${HOME}/hooks.json`, Buffer.from("{}"));
    await prepareCodexWorkspace(ctx());
    expect(await names(`${HOME}/rules`)).toEqual(["brownie.rules"]);
    expect(await drive.stat(`${HOME}/hooks.json`)).toBeUndefined();
  });

  it("fails on a kit MCP server Codex can't express, writing no config.toml", async () => {
    const err = await prepareCodexWorkspace(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
      ctx({ mcp: [entry("bad", { url: "http://x", headers: { A: "x-${B}" } })] }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err.message).toBe(
      "MCP server bad in the agent's own mcp.json uses a header Codex can't express.",
    );
    expect(err.fix).toBe("config");
    expect(await drive.stat(`${HOME}/config.toml`)).toBeUndefined();
  });

  it("config.toml holds no secret value and the left-out server's notice reaches PreparedWorkspace", async () => {
    const p = await prepareCodexWorkspace(
      ctx({
        env: [entry("GH_TOKEN", { kind: "secret", key: "gh-key" })],
        mcp: [
          // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
          entry("gh", { command: "gh-mcp", env: { GITHUB_TOKEN: "${GH_TOKEN}" } }),
          entry("remote", {
            type: "http",
            url: "https://gh",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
            headers: { Authorization: "Bearer ${GH_TOKEN}" },
          }),
        ],
      }),
    );
    const toml = (await text(`${HOME}/config.toml`)) ?? "";
    expect(toml).toContain('command = "/usr/local/bin/bwn"');
    expect(toml).toContain('env_vars = [ "BROWNIE_AGENT_TOKEN", "BROWNIE_URL" ]');
    expect(toml).not.toContain("GH_TOKEN}");
    expect(toml).not.toContain("[mcp_servers.remote]");
    expect(toml).not.toContain('bearer_token_env_var = "GH_TOKEN"');
    expect(p.mcpLeftOut).toEqual([{ server: "remote", message: MCP_SECRET_MSG.remote }]);
  });
});
