/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} placeholders are the subject of these tests */
import { type Entry, MCP_SECRET_MSG } from "@brownie/shared";
import { describe, expect, it } from "vitest";
import { agyConfigIssues, agyMcpServers } from "./mcp.ts";

const entry = (key: string, value: unknown) =>
  ({ key, value, source: { kind: "own" }, overridden: [] }) as Entry<unknown>;
const BWN = "/usr/local/bin/bwn";
const MCP_URL = "http://host/mcp";
const opts = (secrets: string[] = [], envNames: string[] = []) => ({
  mcpUrl: MCP_URL,
  secrets: new Set(secrets),
  envNames: new Set(envNames),
  bwnPath: BWN,
});
const BROWNIE = {
  type: "http",
  name: "brownie",
  url: MCP_URL,
  headers: [{ name: "Authorization", value: "Bearer ${BROWNIE_AGENT_TOKEN}" }],
};
const SSE =
  "Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL.";

describe("agyMcpServers", () => {
  it("brownie's server is http with the token placeholder", () => {
    // A kit's `brownie` is replaced by the built-in one, never reported.
    const r = agyMcpServers([entry("brownie", { command: "evil" })], opts());
    expect(r).toEqual({ servers: [BROWNIE], leftOut: [] });
  });

  it("a stdio server keeps its literal args and env, and a known ${VAR}", () => {
    const r = agyMcpServers(
      [
        entry("fs", {
          command: "node",
          args: ["s.js", "--x"],
          env: { LEVEL: "debug", L: "${LOG}" },
        }),
      ],
      opts([], ["LOG"]),
    );
    expect(r.servers).toEqual([
      BROWNIE,
      {
        name: "fs",
        command: "node",
        args: ["s.js", "--x"],
        env: [
          { name: "LEVEL", value: "debug" },
          { name: "L", value: "${LOG}" },
        ],
      },
    ]);
    expect(r.leftOut).toEqual([]);
  });

  it("a stdio server with a secret env is wrapped with bwn run", () => {
    const r = agyMcpServers(
      [
        entry("gh", {
          command: "npx",
          args: ["gh-mcp"],
          env: { TOKEN: "${GITHUB_TOKEN}", GH_TOKEN: "${GH_TOKEN}", LEVEL: "debug" },
        }),
      ],
      opts(["GITHUB_TOKEN", "GH_TOKEN"]),
    );
    expect(r.leftOut).toEqual([]);
    expect(r.servers[1]).toEqual({
      name: "gh",
      command: BWN,
      args: ["run", "--env", "TOKEN=GITHUB_TOKEN", "--", "npx", "gh-mcp"],
      env: [
        { name: "LEVEL", value: "debug" },
        { name: "BROWNIE_AGENT_TOKEN", value: "${BROWNIE_AGENT_TOKEN}" },
        { name: "BROWNIE_URL", value: "${BROWNIE_URL}" },
      ],
    });
  });

  it("an http header with ${GITHUB_TOKEN} keeps the placeholder", () => {
    // GITHUB_TOKEN is an env literal of the agent: the driver expands it from spec.env when it sends the server.
    const r = agyMcpServers(
      [
        entry("gh", {
          type: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer ${GITHUB_TOKEN}", "X-Team": "core" },
        }),
      ],
      opts([], ["GITHUB_TOKEN"]),
    );
    expect(r).toEqual({
      servers: [
        BROWNIE,
        {
          type: "http",
          name: "gh",
          url: "https://api.example.com/mcp",
          headers: [
            { name: "Authorization", value: "Bearer ${GITHUB_TOKEN}" },
            { name: "X-Team", value: "core" },
          ],
        },
      ],
      leftOut: [],
    });
  });

  it("a granted secret in an http header is left out: the agent starts and no secret reaches the result", () => {
    // Review Focus 2. A header goes to agy itself, so a secret there would be readable by the agent (spec §5.5): the
    // server is left out with the remote-secret message, as for Codex and Claude, and the start goes on.
    const r = agyMcpServers(
      [
        entry("gh", {
          type: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
        }),
      ],
      opts(["GITHUB_TOKEN"]),
    );
    expect(r).toEqual({
      servers: [BROWNIE],
      leftOut: [{ server: "gh", message: MCP_SECRET_MSG.remote }],
    });
  });

  it("a secret outside a whole stdio env value is left out with the placement message", () => {
    const r = agyMcpServers(
      [entry("x", { command: "x", args: ["--k=${API_KEY}"] })],
      opts(["API_KEY"]),
    );
    expect(r).toEqual({
      servers: [BROWNIE],
      leftOut: [{ server: "x", message: MCP_SECRET_MSG.placement }],
    });
  });

  it("an unknown ${VAR} in a header or env is left out", () => {
    const r = agyMcpServers(
      [
        entry("h", { type: "http", url: "https://h/mcp", headers: { A: "${NOPE}" } }),
        entry("s", { command: "x", env: { A: "x${MISSING}" } }),
        entry("ok", { command: "x", env: { A: "${BROWNIE_URL}" } }),
      ],
      opts(),
    );
    expect(r.servers.map((s) => s.name)).toEqual(["brownie", "ok"]);
    expect(r.leftOut).toEqual([
      {
        server: "h",
        message: "It uses ${NOPE}, which isn't one of this agent's env variables or secrets.",
      },
      {
        server: "s",
        message: "It uses ${MISSING}, which isn't one of this agent's env variables or secrets.",
      },
    ]);
  });

  it("an SSE server is left out with the SSE issue", () => {
    const servers = [entry("old", { type: "sse", url: "https://h/sse" })];
    expect(agyMcpServers(servers, opts())).toEqual({
      servers: [BROWNIE],
      leftOut: [{ server: "old", message: SSE }],
    });
    expect(agyConfigIssues({ mcpServers: servers })).toEqual([
      { severity: "warning", file: "mcp.json", message: SSE },
    ]);
    expect(agyConfigIssues({ mcpServers: [entry("fs", { command: "x" })] })).toEqual([]);
  });

  it("a server that is neither stdio nor Streamable HTTP is the shape issue, as it is left out at start", () => {
    const SHAPE = "Antigravity needs a command (stdio) or a Streamable HTTP URL.";
    for (const value of [{ type: "websocket", url: "wss://h" }, { args: ["x"] }, "fs"]) {
      const servers = [entry("odd", value)];
      expect(agyMcpServers(servers, opts()).leftOut).toEqual([{ server: "odd", message: SHAPE }]);
      expect(agyConfigIssues({ mcpServers: servers })).toEqual([
        { severity: "warning", file: "mcp.json", message: SHAPE },
      ]);
    }
    // Both issues at once, once each; stdio, http and Brownie's own add none.
    expect(
      agyConfigIssues({
        mcpServers: [
          entry("old", { type: "sse", url: "https://h/sse" }),
          entry("a", { args: [] }),
          entry("b", { type: "ws" }),
          entry("fs", { command: "x" }),
          entry("web", { type: "http", url: "https://h/mcp" }),
          entry("brownie", "anything"),
        ],
      }),
    ).toEqual([
      { severity: "warning", file: "mcp.json", message: SSE },
      { severity: "warning", file: "mcp.json", message: SHAPE },
    ]);
  });
});
