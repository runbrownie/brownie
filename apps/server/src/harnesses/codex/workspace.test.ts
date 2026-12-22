import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Entry, MCP_SECRET_MSG } from "@brownie/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Effective } from "../../agents/config-resolver.ts";
import { SafeFs, WorkspaceError } from "../../workspace/safe-fs.ts";
import type { CredentialFile, WorkspaceContext } from "../types.ts";
import { prepareCodexWorkspace } from "./workspace.ts";

const REFUSAL = (file: string) =>
  `Remove .codex/${file} from the workspace. Codex settings come from Configure.`;
let root: string;
let workdir: string;
let skillDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-ws-")));
  workdir = path.join(root, "workspace");
  skillDir = path.join(root, "lib", "review");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(workdir, "AGENTS.md"), "my notes");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const entry = (key: string, value: unknown) =>
  ({ key, value, source: { kind: "own" }, overridden: [] }) as Entry<unknown>;

function ctx(
  o: {
    settings?: Record<string, unknown>;
    mcp?: Entry<unknown>[];
    env?: Entry<unknown>[];
    checkOnly?: boolean;
    /** Whether the workload runs from an image (a Docker runner); default true. */
    fromImage?: boolean;
    credentialFiles?: CredentialFile[];
  } = {},
): WorkspaceContext {
  const base = {
    workdir,
    processDir: path.join(workdir, ".codex-home"),
    safe: new SafeFs(workdir),
    skills: [{ name: "review", dir: skillDir }],
    bundled: [],
    skillPrefixes: [path.join(root, "lib")],
  };
  if (o.checkOnly) return { ...base, checkOnly: true };
  return {
    ...base,
    handle: "dev",
    grants: [],
    mcpUrl: "http://host/mcp",
    bwnPath: "/opt/brownie/bin/bwn",
    credentialFiles: o.credentialFiles ?? [],
    fromImage: o.fromImage ?? true,
    effective: {
      doc: { settings: o.settings ?? {}, mcp: {} },
      config: { harness: "codex" },
      capabilities: { mcpServers: o.mcp ?? [], env: o.env ?? [] },
    } as unknown as Effective,
  };
}

const home = () => path.join(workdir, ".codex-home");

describe("prepareCodexWorkspace", () => {
  it("writes CODEX_HOME with config.toml and rules, and names it in env", async () => {
    const p = await prepareCodexWorkspace(
      ctx({
        settings: { web_search: "disabled", forbidden_commands: [["git", "push", "--force"]] },
      }),
    );
    expect(p.env).toEqual({ CODEX_HOME: home() });
    expect(p.configDir).toBe(home());
    expect(lstatSync(home()).mode & 0o777).toBe(0o700);
    const toml = readFileSync(path.join(home(), "config.toml"), "utf8");
    expect(toml).toContain('web_search = "disabled"');
    expect(toml).toContain("[mcp_servers.brownie]");
    expect(readFileSync(path.join(home(), "rules", "brownie.rules"), "utf8")).toContain(
      'prefix_rule(pattern=["git", "push", "--force"], decision="forbidden")\n',
    );
    expect(readFileSync(path.join(workdir, "AGENTS.md"), "utf8")).toBe("my notes");
  });

  it("Host and Docker get the same config.toml and rules for the same settings and bwn path (spec §13.1)", async () => {
    const settings = { web_search: "disabled", forbidden_commands: [["rm", "-rf"], ["sudo"]] };
    const read = () => ({
      toml: readFileSync(path.join(home(), "config.toml"), "utf8"),
      rules: readFileSync(path.join(home(), "rules", "brownie.rules"), "utf8"),
    });
    await prepareCodexWorkspace(ctx({ settings, fromImage: true }));
    const docker = read();
    await prepareCodexWorkspace(ctx({ settings, fromImage: false }));
    expect(read()).toEqual(docker);
    expect(docker.toml).toContain('sandbox_mode = "danger-full-access"');
    expect(docker.toml).toContain('approval_policy = "never"');
    expect(docker.rules).toContain('prefix_rule(pattern=["rm", "-rf"], decision="forbidden")\n');
    expect(docker.rules).toContain('prefix_rule(pattern=["sudo"], decision="forbidden")\n');
  });

  it("Codex forbidden prefixes gain bwn run twins in brownie.rules; codex.toml is not rewritten", async () => {
    const settings = { forbidden_commands: [["git", "push", "--force"]] };
    const c = ctx({ settings });
    await prepareCodexWorkspace(c);
    const rule = (p: string[]) =>
      `prefix_rule(pattern=[${p.map((t) => JSON.stringify(t)).join(", ")}], decision="forbidden")\n`;
    const g = ["git", "push", "--force"];
    expect(readFileSync(path.join(home(), "rules", "brownie.rules"), "utf8")).toBe(
      [
        g,
        ["bwn", "run", ...g],
        ["bwn", "run", "--", ...g],
        ["/opt/brownie/bin/bwn", "run", ...g],
        ["/opt/brownie/bin/bwn", "run", "--", ...g],
      ]
        .map(rule)
        .join(""),
    );
    expect(settings).toEqual({ forbidden_commands: [["git", "push", "--force"]] });
  });

  it("a local start never touches the host user's home (no $HOME/.agents/skills scrub)", async () => {
    const fakeHome = path.join(root, "host-home");
    const planted = path.join(fakeHome, ".agents", "skills", "mine");
    mkdirSync(planted, { recursive: true });
    writeFileSync(path.join(planted, "SKILL.md"), "keep");
    const was = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      await prepareCodexWorkspace(ctx({ fromImage: false }));
    } finally {
      if (was === undefined) delete process.env.HOME;
      else process.env.HOME = was;
    }
    expect(readFileSync(path.join(planted, "SKILL.md"), "utf8")).toBe("keep");
    expect(readdirSync(path.join(fakeHome, ".agents", "skills"))).toEqual(["mine"]);
  });

  it("links skills at .agents/skills and empties .codex-home/skills except .system", async () => {
    mkdirSync(path.join(home(), "skills", ".system"), { recursive: true });
    mkdirSync(path.join(home(), "skills", "planted"), { recursive: true });
    writeFileSync(path.join(home(), "skills", "planted", "SKILL.md"), "x");
    writeFileSync(path.join(home(), "skills", ".system", "keep"), "x");
    const p = await prepareCodexWorkspace(ctx());
    expect(p.skillsDir).toBe(path.join(workdir, ".agents", "skills"));
    expect(readlinkSync(path.join(workdir, ".agents", "skills", "review"))).toBe(skillDir);
    expect(readdirSync(path.join(home(), "skills"))).toEqual([".system"]);
    expect(existsSync(path.join(home(), "skills", ".system", "keep"))).toBe(true);

    symlinkSync(path.join(root, "lib", "gone"), path.join(workdir, ".agents", "skills", "stale"));
    await prepareCodexWorkspace(ctx());
    expect(readdirSync(path.join(workdir, ".agents", "skills"))).toEqual(["review"]);
  });

  it("empties .codex-home/rules but for brownie.rules, and removes a planted hooks.json, at every start", async () => {
    mkdirSync(path.join(home(), "rules"), { recursive: true });
    writeFileSync(path.join(home(), "rules", "planted.rules"), "x");
    writeFileSync(path.join(home(), "rules", "factory.rules"), "old");
    writeFileSync(path.join(home(), "hooks.json"), "{}");
    await prepareCodexWorkspace(ctx());
    expect(readdirSync(path.join(home(), "rules"))).toEqual(["brownie.rules"]);
    expect(existsSync(path.join(home(), "hooks.json"))).toBe(false);
  });

  it.each([
    ["config.toml", (d: string) => writeFileSync(path.join(d, "config.toml"), "")],
    ["hooks.json", (d: string) => writeFileSync(path.join(d, "hooks.json"), "{}")],
    ["rules", (d: string) => mkdirSync(path.join(d, "rules"))],
  ])("refuses a workspace .codex/%s", async (name, make) => {
    mkdirSync(path.join(workdir, ".codex"));
    make(path.join(workdir, ".codex"));
    const err = await prepareCodexWorkspace(ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceError);
    expect(err.message).toBe(REFUSAL(name));
    expect(existsSync(path.join(home(), "config.toml"))).toBe(false);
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
    expect(existsSync(path.join(home(), "config.toml"))).toBe(false);
  });

  it("writes no secret value into config.toml", async () => {
    await prepareCodexWorkspace(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
      ctx({ mcp: [entry("gh", { command: "gh-mcp", env: { GH_TOKEN: "${GH_TOKEN}" } })] }),
    );
    const toml = readFileSync(path.join(home(), "config.toml"), "utf8");
    expect(toml).toContain('env_vars = [ "GH_TOKEN" ]');
    expect(toml).not.toMatch(/sk-/);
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
    const toml = readFileSync(path.join(home(), "config.toml"), "utf8");
    expect(toml).toContain('command = "/opt/brownie/bin/bwn"');
    expect(toml).toContain('env_vars = [ "BROWNIE_AGENT_TOKEN", "BROWNIE_URL" ]');
    expect(toml).not.toContain("GH_TOKEN}");
    expect(toml).not.toContain("[mcp_servers.remote]");
    expect(toml).not.toContain('bearer_token_env_var = "GH_TOKEN"');
    expect(p.mcpLeftOut).toEqual([{ server: "remote", message: MCP_SECRET_MSG.remote }]);
  });

  it("with checkOnly checks the skill links and writes nothing", async () => {
    mkdirSync(path.join(workdir, ".agents", "skills"), { recursive: true });
    writeFileSync(path.join(workdir, ".agents", "skills", "review"), "not a link");
    await expect(prepareCodexWorkspace(ctx({ checkOnly: true }))).rejects.toThrow(/isn't a link/);
    rmSync(path.join(workdir, ".agents"), { recursive: true });
    await prepareCodexWorkspace(ctx({ checkOnly: true }));
    expect(existsSync(home())).toBe(false);
    expect(existsSync(path.join(workdir, ".agents", "skills", "review"))).toBe(false);
  });

  describe("the credential file (spec §8.1)", () => {
    let keyFile: string;
    beforeEach(() => {
      keyFile = path.join(root, "state", "codex-auth.json");
      mkdirSync(path.dirname(keyFile), { recursive: true });
      writeFileSync(keyFile, "");
    });
    const files = () => [
      { hostPath: keyFile, mountTarget: path.join(home(), "auth.json"), readOnly: true },
    ];

    it("Docker: leaves an empty regular file at the mount target, never the key", async () => {
      writeFileSync(keyFile, "sk-test-FAKE");
      await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
      const target = path.join(home(), "auth.json");
      expect(lstatSync(target).isFile()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("");
    });

    it("Docker: a regular file with content at the mount target is emptied on every start", async () => {
      mkdirSync(home(), { recursive: true });
      const target = path.join(home(), "auth.json");
      for (const left of ["sk-test-FAKE-left", "x"]) {
        writeFileSync(target, left);
        await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
        expect(readFileSync(target, "utf8")).toBe("");
      }
    });

    it("Docker: a link left at the target by a local run is replaced by the empty file", async () => {
      mkdirSync(home(), { recursive: true });
      symlinkSync(keyFile, path.join(home(), "auth.json"));
      await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
      expect(lstatSync(path.join(home(), "auth.json")).isSymbolicLink()).toBe(false);
    });

    it("local: auth.json is a symlink to the key file", async () => {
      await prepareCodexWorkspace(ctx({ fromImage: false, credentialFiles: files() }));
      expect(readlinkSync(path.join(home(), "auth.json"))).toBe(keyFile);
    });

    it("local: a regular file a Docker run left is replaced by the link", async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(path.join(home(), "auth.json"), "");
      await prepareCodexWorkspace(ctx({ fromImage: false, credentialFiles: files() }));
      expect(readlinkSync(path.join(home(), "auth.json"))).toBe(keyFile);
    });

    it("no credential files: no auth.json at all", async () => {
      await prepareCodexWorkspace(ctx());
      expect(existsSync(path.join(home(), "auth.json"))).toBe(false);
    });
  });

  describe("the workspace's key folder (spec §8.1, B1)", () => {
    let keys: string;
    beforeEach(() => {
      keys = path.join(root, "state", "workspaces", "own", "keys");
      mkdirSync(keys, { recursive: true });
      writeFileSync(path.join(keys, "own.json"), "sk-test-FAKE");
    });
    const mount = () => path.join(workdir, ".bwn-keys");
    const files = (): CredentialFile[] => [
      {
        hostPath: keys,
        mountTarget: mount(),
        readOnly: true,
        keys: { file: "own.json", link: path.join(home(), "auth.json") },
      },
    ];

    it("Docker: auth.json links to this process's file through the mount; the mount point is an empty folder", async () => {
      await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
      expect(readlinkSync(path.join(home(), "auth.json"))).toBe(path.join(mount(), "own.json"));
      expect(lstatSync(mount()).isDirectory()).toBe(true);
      expect(readdirSync(mount())).toEqual([]);
      // Nothing of the key is in the workspace: on the host the link resolves to nothing.
      expect(existsSync(path.join(home(), "auth.json"))).toBe(false);
    });

    it("Docker: a file or a link the agent left at auth.json or .bwn-keys is replaced", async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(path.join(home(), "auth.json"), "sk-test-FAKE-left");
      symlinkSync(keys, mount());
      await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
      expect(readlinkSync(path.join(home(), "auth.json"))).toBe(path.join(mount(), "own.json"));
      expect(lstatSync(mount()).isSymbolicLink()).toBe(false);
      expect(lstatSync(mount()).isDirectory()).toBe(true);
      rmSync(mount(), { recursive: true });
      writeFileSync(mount(), "x");
      await prepareCodexWorkspace(ctx({ credentialFiles: files() }));
      expect(lstatSync(mount()).isDirectory()).toBe(true);
      expect(readFileSync(path.join(keys, "own.json"), "utf8")).toBe("sk-test-FAKE");
    });

    it("local: auth.json links to the key file on the host, and no mount point is made", async () => {
      mkdirSync(home(), { recursive: true });
      writeFileSync(path.join(home(), "auth.json"), "");
      await prepareCodexWorkspace(ctx({ fromImage: false, credentialFiles: files() }));
      expect(readlinkSync(path.join(home(), "auth.json"))).toBe(path.join(keys, "own.json"));
      expect(existsSync(mount())).toBe(false);
    });

    it("a key file name that isn't one segment, or a link outside the workspace, is refused", async () => {
      const [f] = files();
      if (!f?.keys) throw new Error("no key folder");
      await expect(
        prepareCodexWorkspace(
          ctx({ credentialFiles: [{ ...f, keys: { ...f.keys, file: "../x" } }] }),
        ),
      ).rejects.toThrow(WorkspaceError);
      await expect(
        prepareCodexWorkspace(
          ctx({
            credentialFiles: [{ ...f, keys: { ...f.keys, link: path.join(root, "auth.json") } }],
          }),
        ),
      ).rejects.toThrow(WorkspaceError);
    });
  });
});
