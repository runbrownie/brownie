import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig, PLACEHOLDER_SECRET } from "./config.ts";

const ok = { DATABASE_URL: "postgres://u:p@localhost:5432/db", BROWNIE_SECRET_KEY: "x".repeat(32) };

describe("loadConfig", () => {
  test("applies defaults", () => {
    const c = loadConfig(ok);
    expect(c).toMatchObject({
      port: 3000,
      host: "127.0.0.1",
      logLevel: "info",
      publicUrl: "http://localhost:3000",
      publicOrigin: "http://localhost:3000",
      devWebOrigin: "http://localhost:5173",
      isProduction: false,
    });
  });
  test("PUBLIC_URL defaults follow PORT", () => {
    const c = loadConfig({ ...ok, PORT: "4000" });
    expect(c.publicUrl).toBe("http://localhost:4000");
  });
  test("BROWNIE_SECRET_KEY is required", () => {
    const { BROWNIE_SECRET_KEY: _omit, ...okWithout } = ok;
    expect(() => loadConfig(okWithout)).toThrow(/BROWNIE_SECRET_KEY/);
  });
  test("S5 defaults", () => {
    const c = loadConfig(ok);
    expect(c.allowHostRunners).toBe(false);
    expect(c.defaultImage).toBe("ghcr.io/runbrownie/brownie/base:main");
    expect(c.browserImage).toBe("ghcr.io/runbrownie/brownie/browser:main");
    expect(c.harnessBins.claude).toEqual({ host: "claude", docker: "/usr/local/bin/claude" });
    expect(c.harnessBins.codex).toEqual({ host: "codex", docker: "/usr/local/bin/codex" });
    expect(c.harnessBins.antigravity).toEqual({ host: "agy", docker: "/usr/local/bin/agy" });
    expect(c.cliBundle).toMatch(/apps\/cli\/dist\/bwn\.js$/);
    expect(path.isAbsolute(c.cliBundle)).toBe(true);
  });
  test("PORT=65535 without BROWNIE_AGENT_PORT, and hostnames in BROWNIE_AGENT_HOST, are config errors", () => {
    expect(() => loadConfig({ ...ok, PORT: "65535" })).toThrow(/BROWNIE_AGENT_PORT/);
    expect(loadConfig({ ...ok, PORT: "65535", BROWNIE_AGENT_PORT: "65000" }).agentPort).toBe(65000);
    expect(() => loadConfig({ ...ok, BROWNIE_AGENT_HOST: "127.0.0.1,my-host" })).toThrow(
      /must be an IP address/,
    );
  });
  test("agent listener settings", () => {
    const c = loadConfig({ ...ok, PORT: "4000" });
    expect(c.agentPort).toBe(4001);
    expect(c.agentHosts).toBeUndefined();
    const o = loadConfig({
      ...ok,
      BROWNIE_AGENT_PORT: "0",
      BROWNIE_AGENT_HOST: "127.0.0.1, 10.0.0.5",
    });
    expect(o.agentPort).toBe(0);
    expect(o.agentHosts).toEqual(["127.0.0.1", "10.0.0.5"]);
    // BROWNIE_AGENT_URL is gone: Docker agents reach Brownie through the relay (runners spec §9.2).
    expect(o).not.toHaveProperty("agentUrl");
  });
  test("BROWNIE_SSH_MAX_SESSIONS defaults to 8 and must be an integer of 3 or more", () => {
    expect(loadConfig(ok).sshMaxSessions).toBe(8);
    expect(loadConfig({ ...ok, BROWNIE_SSH_MAX_SESSIONS: "30" }).sshMaxSessions).toBe(30);
    for (const bad of ["2", "0", "-1", "4.5", "many"])
      expect(() => loadConfig({ ...ok, BROWNIE_SSH_MAX_SESSIONS: bad })).toThrow(
        /BROWNIE_SSH_MAX_SESSIONS/,
      );
  });
  test("BROWNIE_AGENT_SUBNETS defaults to 10.213.0.0/16 and must be an IPv4 CIDR of /28 or wider", () => {
    expect(loadConfig(ok).agentSubnets).toBe("10.213.0.0/16");
    expect(loadConfig({ ...ok, BROWNIE_AGENT_SUBNETS: "172.30.0.0/28" }).agentSubnets).toBe(
      "172.30.0.0/28",
    );
    for (const bad of ["10.213.0.0/29", "10.213.0.1/16", "fd00::/48", "10.213.0.0", "x/16"])
      expect(() => loadConfig({ ...ok, BROWNIE_AGENT_SUBNETS: bad })).toThrow(
        /BROWNIE_AGENT_SUBNETS/,
      );
  });
  test("BROWNIE_DRIVE_URL must be an http(s) URL", () => {
    expect(loadConfig(ok).driveUrl).toBe("http://127.0.0.1:7070");
    expect(loadConfig({ ...ok, BROWNIE_DRIVE_URL: "http://drive:7070" }).driveUrl).toBe(
      "http://drive:7070",
    );
    expect(() => loadConfig({ ...ok, BROWNIE_DRIVE_URL: "ftp://x" })).toThrow(/BROWNIE_DRIVE_URL/);
  });
  test("BROWNIE_DRIVE_SOCKET defaults next to the run files and can be set", () => {
    const xdg = mkdtempSync(path.join(os.tmpdir(), "bwn-xdg-"));
    const fallback = path.join(
      os.tmpdir(),
      `brownie-${process.getuid?.() ?? "user"}`,
      "drive.sock",
    );
    expect(loadConfig({ ...ok, XDG_RUNTIME_DIR: xdg }).driveSocket).toBe(
      path.join(xdg, "brownie", "drive.sock"),
    );
    // An XDG_RUNTIME_DIR that isn't a private folder of ours is passed over for the temp folder.
    expect(loadConfig({ ...ok, XDG_RUNTIME_DIR: path.join(xdg, "missing") }).driveSocket).toBe(
      fallback,
    );
    expect(loadConfig(ok).driveSocket).toBe(fallback);
    expect(loadConfig({ ...ok, BROWNIE_DRIVE_SOCKET: "/srv/d.sock" }).driveSocket).toBe(
      "/srv/d.sock",
    );
  });
  test("BROWNIE_AGENT_SOCKET defaults next to the run files and can be set", () => {
    const xdg = mkdtempSync(path.join(os.tmpdir(), "bwn-xdg-"));
    expect(loadConfig({ ...ok, XDG_RUNTIME_DIR: xdg }).agentSocket).toBe(
      path.join(xdg, "brownie", "agent.sock"),
    );
    expect(loadConfig(ok).agentSocket).toBe(
      path.join(os.tmpdir(), `brownie-${process.getuid?.() ?? "user"}`, "agent.sock"),
    );
    expect(loadConfig({ ...ok, BROWNIE_AGENT_SOCKET: "/srv/a.sock" }).agentSocket).toBe(
      "/srv/a.sock",
    );
  });
  test("BROWNIE_AGENT_PORT can't be PORT (unless 0, any free port)", () => {
    expect(() => loadConfig({ ...ok, PORT: "4000", BROWNIE_AGENT_PORT: "4000" })).toThrow(
      /BROWNIE_AGENT_PORT must differ from PORT/,
    );
    expect(loadConfig({ ...ok, PORT: "4000", BROWNIE_AGENT_PORT: "0" }).agentPort).toBe(0);
  });
  test("BROWNIE_ALLOW_HOST_RUNNERS only accepts true/false", () => {
    expect(loadConfig({ ...ok, BROWNIE_ALLOW_HOST_RUNNERS: "true" }).allowHostRunners).toBe(true);
    expect(() => loadConfig({ ...ok, BROWNIE_ALLOW_HOST_RUNNERS: "yes" })).toThrow(ConfigError);
  });
  test("reports every problem at once", () => {
    let err: unknown;
    try {
      loadConfig({ BROWNIE_SECRET_KEY: "short", PORT: "nope", PUBLIC_URL: "ftp://x" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    const msg = (err as ConfigError).issues.join("\n");
    expect(msg).toMatch(/DATABASE_URL/);
    expect(msg).toMatch(/BROWNIE_SECRET_KEY/);
    expect(msg).toMatch(/PORT/);
    expect(msg).toMatch(/PUBLIC_URL/);
  });
  test("rejects the .env.example placeholder with a hint", () => {
    expect(() => loadConfig({ ...ok, BROWNIE_SECRET_KEY: PLACEHOLDER_SECRET })).toThrow(
      /openssl rand -base64 32/,
    );
  });
  test("empty strings count as unset", () => {
    const c = loadConfig({
      ...ok,
      PORT: "",
      PUBLIC_URL: "",
      HOST: "",
      LOG_LEVEL: "",
      BROWNIE_HOME: "",
      DEV_WEB_ORIGIN: "",
      NODE_ENV: "",
    });
    expect(c).toMatchObject({
      port: 3000,
      publicUrl: "http://localhost:3000",
      host: "127.0.0.1",
      logLevel: "info",
      devWebOrigin: "http://localhost:5173",
      isProduction: false,
    });
    expect(() => loadConfig({ ...ok, DATABASE_URL: "" })).toThrow(/DATABASE_URL is required/);
  });
  test("PORT must be 1-65535", () => {
    expect(() => loadConfig({ ...ok, PORT: "0" })).toThrow(/PORT/);
    expect(() => loadConfig({ ...ok, PORT: "65536" })).toThrow(/PORT/);
    expect(loadConfig({ ...ok, PORT: "1" }).port).toBe(1);
  });
  test("production flag", () => {
    expect(loadConfig({ ...ok, NODE_ENV: "production" }).isProduction).toBe(true);
  });
  test("host Claude dir defaults to ~/.claude and expands ~", () => {
    const c = loadConfig({ DATABASE_URL: "x", BROWNIE_SECRET_KEY: "k".repeat(40) });
    expect(c.hostClaudeDir).toBe(path.join(os.homedir(), ".claude"));
    expect(
      loadConfig({
        DATABASE_URL: "x",
        BROWNIE_SECRET_KEY: "k".repeat(40),
        BROWNIE_HOST_CLAUDE_DIR: "~/c",
      }).hostClaudeDir,
    ).toBe(path.join(os.homedir(), "c"));
    expect("claudeToken" in c).toBe(false);
  });
  test("GitHub base URL defaults to github.com; a file:// fixture is accepted", () => {
    expect(loadConfig(ok).githubUrl).toBe("https://github.com");
    expect(loadConfig({ ...ok, BROWNIE_GITHUB_URL: "file:///tmp/fixtures/" }).githubUrl).toBe(
      "file:///tmp/fixtures",
    );
    expect(() => loadConfig({ ...ok, BROWNIE_GITHUB_URL: "ftp://x" })).toThrow(
      /BROWNIE_GITHUB_URL/,
    );
  });
  test.each(["https://u:tok@github.com", "https://tok@github.com"])(
    "a GitHub base URL with credentials (%s) is refused at boot",
    (url) => {
      expect(() => loadConfig({ ...ok, BROWNIE_GITHUB_URL: url })).toThrow(
        /BROWNIE_GITHUB_URL.*username or password/s,
      );
    },
  );
});

describe("BROWNIE_TIMEZONE", () => {
  test("unset: the server's resolved zone, or UTC", () => {
    expect(loadConfig(ok).teamTimezone).toBe(
      new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );
  });
  test("a valid IANA name is used", () => {
    expect(loadConfig({ ...ok, BROWNIE_TIMEZONE: "Europe/Berlin" }).teamTimezone).toBe(
      "Europe/Berlin",
    );
  });
  test("an unknown zone is a boot error with the zone sentence", () => {
    expect(() => loadConfig({ ...ok, BROWNIE_TIMEZONE: "Mars/Base" })).toThrow(
      /BROWNIE_TIMEZONE Unknown time zone 'Mars\/Base'; use an IANA name such as Europe\/Berlin\./,
    );
  });
  test("empty means not set", () => {
    expect(loadConfig({ ...ok, BROWNIE_TIMEZONE: "" }).teamTimezone).toBe(
      loadConfig(ok).teamTimezone,
    );
  });
});

describe("BROWNIE_CLIENT_ORIGINS", () => {
  function issuesOf(env: Record<string, string>): string[] {
    try {
      loadConfig(env);
    } catch (e) {
      if (e instanceof ConfigError) return e.issues;
      throw e;
    }
    throw new Error("loadConfig did not throw");
  }

  test.each([
    [undefined, ["https://web.runbrownie.com"]],
    ["none", []],
    ["https://a.example, https://b.example:8443", ["https://a.example", "https://b.example:8443"]],
    ["https://web.runbrownie.com/", ["https://web.runbrownie.com"]],
    ["https://App.Example.com", ["https://app.example.com"]],
    ["https://b.example:443", ["https://b.example"]],
    ["https://a.example,, https://b.example,", ["https://a.example", "https://b.example"]],
    ["https://a.example, https://A.example:443/", ["https://a.example"]],
  ])("%s reads as %j", (value, expected) => {
    const env = value === undefined ? ok : { ...ok, BROWNIE_CLIENT_ORIGINS: value };
    expect(loadConfig(env).clientOrigins).toEqual(expected);
  });

  test.each([
    "http://a.example",
    "https://a.example/path",
    "https://a.example/?q=1",
    "https://a.example/#x",
    "https://u:p@a.example",
    "https://*.example",
    "https://*",
    "not a url",
    "https://a.example, none",
    " , ",
  ])("%j is refused at boot", (value) => {
    expect(issuesOf({ ...ok, BROWNIE_CLIENT_ORIGINS: value }).join("\n")).toMatch(
      /BROWNIE_CLIENT_ORIGINS/,
    );
  });

  test("outside production http://localhost:5174 is accepted", () => {
    expect(
      loadConfig({ ...ok, BROWNIE_CLIENT_ORIGINS: "http://localhost:5174" }).clientOrigins,
    ).toEqual(["http://localhost:5174"]);
  });

  test("in production http://localhost:5174 is refused", () => {
    expect(
      issuesOf({
        ...ok,
        NODE_ENV: "production",
        BROWNIE_CLIENT_ORIGINS: "http://localhost:5174",
      }).join("\n"),
    ).toMatch(/BROWNIE_CLIENT_ORIGINS.*must be an https: origin/);
  });

  test("outside production http://localhost needs an explicit port", () => {
    expect(issuesOf({ ...ok, BROWNIE_CLIENT_ORIGINS: "http://localhost" }).join("\n")).toMatch(
      /BROWNIE_CLIENT_ORIGINS.*http:\/\/localhost:<port>/,
    );
  });

  test("outside production only localhost may use http", () => {
    expect(issuesOf({ ...ok, BROWNIE_CLIENT_ORIGINS: "http://127.0.0.1:5174" }).join("\n")).toMatch(
      /BROWNIE_CLIENT_ORIGINS/,
    );
  });
});
