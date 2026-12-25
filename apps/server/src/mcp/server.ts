import type { HarnessId } from "@brownie/shared";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { AgentRecord } from "../principals/principal-store.ts";

export type { McpServer };

/** A tool bound to the calling agent. Handlers re-read the caller from `tctx.http.authInfo.clientId`. */
export interface ToolRegistration {
  register(server: McpServer): void;
}

/** What a tool handler's second argument carries (verified live in S6 Task 1). */
export interface ToolContext {
  http?: { authInfo?: { clientId?: string } };
  mcpReq?: { _meta?: Record<string, unknown> };
}

export function callerOf(tctx: ToolContext): string {
  const id = tctx.http?.authInfo?.clientId;
  if (!id) throw new Error("Brownie MCP called without an authenticated agent");
  return id;
}

/**
 * Where each harness's MCP client puts its per-call id in a `tools/call` `_meta`: the id its session events give the
 * tool row, so a message the call sends links to that row. Claude Code: `claudecode/toolUseId` (its `toolu_…` id).
 * Codex 0.172.0: `callId`, equal to the `mcpToolCall` item id (seen in the T-8 end-to-end run). Never matched by text
 * or timing: a call without a well-formed id has no link.
 */
const CALL_ID_META: Record<HarnessId, { key: string; valid: RegExp }> = {
  claude: { key: "claudecode/toolUseId", valid: /^toolu_[A-Za-z0-9]{1,120}$/ },
  codex: { key: "callId", valid: /^[A-Za-z0-9_-]{1,120}$/ },
  antigravity: { key: "callId", valid: /^[A-Za-z0-9_:-]{1,200}$/ },
};

/** The calling tool row's id, read the caller's harness's way; null for an unknown harness or a malformed id. */
export function callIdOf(tctx: ToolContext, harness: HarnessId | undefined): string | null {
  if (!harness) return null;
  const { key, valid } = CALL_ID_META[harness];
  const v = tctx.mcpReq?._meta?.[key];
  return typeof v === "string" && valid.test(v) ? v : null;
}

export function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * The stateless Brownie MCP server (spec §6). Matches the listener's `mcp(req, agentId)` contract: the
 * listener has already authenticated the token, and the agent id reaches handlers as `authInfo.clientId`.
 */
export function createBrownieMcp(d: {
  version: string;
  onerror(err: Error): void;
  loadCaller(agentId: string): Promise<AgentRecord | undefined>;
  tools(caller: AgentRecord): ToolRegistration[] | Promise<ToolRegistration[]>;
}) {
  // The server is built per request, so each caller gets its own tool list (spec §7.1; verified live in Task 1).
  const handler = createMcpHandler(
    async (ctx) => {
      const id = ctx.authInfo?.clientId;
      const caller = id ? await d.loadCaller(id) : undefined;
      if (!caller) throw new Error("Brownie MCP request without a known caller"); // the listener's token hook ran first
      const server = new McpServer({ name: "brownie", version: d.version });
      for (const t of await d.tools(caller)) t.register(server);
      return server;
    },
    {
      legacy: "stateless",
      responseMode: "json",
      maxRequestBodySize: 512 * 1024,
      onerror: d.onerror,
    },
  );
  return (req: Request, agentId: string): Promise<Response> =>
    handler.fetch(req, { authInfo: { token: "-", clientId: agentId, scopes: [] } });
}
