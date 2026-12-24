import type { AcpMcpServer } from "@brownie/harness";
import {
  ENV_REFERENCE,
  MCP_SECRET_MSG,
  type McpSecretPlan,
  type ProfileIssue,
  planMcpSecrets,
} from "@brownie/shared";
import type { EffectiveMcp } from "../codex/mcp.ts";

type LeftOut = { server: string; message: string };

/** CPO copy (spec §9): agy offers only stdio and Streamable HTTP MCP servers (F§2: `mcpCapabilities: {http: true}`). */
export const AGY_SSE_MSG =
  "Antigravity can't use SSE MCP servers. Use a command (stdio) or a Streamable HTTP URL.";

/** What `bwn` reads to reach Brownie: a wrapped server's env carries both as placeholders the driver fills in. */
const BWN_ENV_VARS = ["BROWNIE_AGENT_TOKEN", "BROWNIE_URL"];

const unknownVarMsg = (name: string) =>
  `It uses \${${name}}, which isn't one of this agent's env variables or secrets.`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const pairs = (v: unknown): { name: string; value: string }[] =>
  isObj(v)
    ? Object.entries(v)
        .filter((e): e is [string, string] => typeof e[1] === "string")
        .map(([name, value]) => ({ name, value }))
    : [];

const isSse = (v: unknown) => isObj(v) && v.type === "sse";

/** CPO copy (spec §9): a server that is neither stdio (a command) nor Streamable HTTP (a url), nor SSE. */
const AGY_SHAPE_MSG = "Antigravity needs a command (stdio) or a Streamable HTTP URL.";
/**
 * A server agy can't run by its shape alone (not SSE, which has its own copy): not an object, a `type` other than stdio
 * or http, or neither a `command` nor a `url`. `translate` leaves these out.
 */
const isUnrunnable = (v: unknown) =>
  !isSse(v) &&
  (!isObj(v) ||
    (v.type !== undefined && v.type !== "stdio" && v.type !== "http") ||
    (typeof v.url !== "string" && typeof v.command !== "string"));

/** The first `${VAR}` in `values` the driver couldn't fill in from the agent's env. */
const firstUnknown = (values: string[], known: ReadonlySet<string>): string | undefined => {
  for (const v of values)
    for (const m of v.matchAll(ENV_REFERENCE)) if (!known.has(m[1] as string)) return m[1];
  return undefined;
};

function translate(
  name: string,
  v: Record<string, unknown>,
  plan: Exclude<McpSecretPlan, { kind: "refused" }>,
  bwnPath: string,
): AcpMcpServer | undefined {
  if (v.type !== undefined && v.type !== "stdio" && v.type !== "http") return undefined;
  if (typeof v.url === "string" && plan.kind === "plain")
    return { type: "http", name, url: v.url, headers: pairs(v.headers) };
  if (typeof v.command !== "string") return undefined;
  const args = Array.isArray(v.args) ? v.args.map(String) : [];
  if (plan.kind === "plain") return { name, command: v.command, args, env: pairs(v.env) };
  // `wrap` (planMcpSecrets): the secret entries go, `bwn run` injects every granted secret by name.
  const drop = new Set(plan.dropEnv);
  return {
    name,
    command: bwnPath,
    args: [
      "run",
      ...plan.aliases.flatMap(([t, s]) => ["--env", `${t}=${s}`]),
      "--",
      v.command,
      ...args,
    ],
    env: [
      ...pairs(v.env).filter((e) => !drop.has(e.name) && !BWN_ENV_VARS.includes(e.name)),
      ...BWN_ENV_VARS.map((n) => ({ name: n, value: `\${${n}}` })),
    ],
  };
}

/**
 * The effective MCP servers as ACP's per-session `mcpServers` (spec §9), passed on every new, resume and fork. The
 * secret classifier runs first (spec §5.5), as for Codex: a stdio server whose env names a granted secret as a whole
 * value runs under `bwn run`, and a secret anywhere else (a remote server's header or url, an arg) leaves the server
 * out; the agent still starts and the start posts it. Header and env values keep their `${VAR}` placeholders, which
 * the driver fills in from the agent's env when it sends them, so no secret value is ever here: only names. A `${VAR}`
 * the agent's env doesn't hold (not one of `envNames`, `secrets` or Brownie's own) and an SSE server are left out too.
 * Brownie's own server comes first, over HTTP with the agent token's placeholder; a server of that name from a kit is
 * replaced.
 */
export function agyMcpServers(
  effective: EffectiveMcp,
  o: {
    mcpUrl: string;
    secrets: ReadonlySet<string>;
    bwnPath: string;
    /** The agent's env literals (the effective env's non-secret names): a `${VAR}` naming one is filled in too. */
    envNames?: ReadonlySet<string>;
  },
): { servers: AcpMcpServer[]; leftOut: LeftOut[] } {
  const servers: AcpMcpServer[] = [
    {
      type: "http",
      name: "brownie",
      url: o.mcpUrl,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a placeholder the driver fills in, not a template
      headers: [{ name: "Authorization", value: "Bearer ${BROWNIE_AGENT_TOKEN}" }],
    },
  ];
  const leftOut: LeftOut[] = [];
  const known = new Set([...(o.envNames ?? []), ...o.secrets, ...BWN_ENV_VARS]);
  for (const e of effective) {
    if (e.key === "brownie") continue;
    const plan = planMcpSecrets(e.value, o.secrets);
    if (plan.kind === "refused") {
      leftOut.push({ server: e.key, message: MCP_SECRET_MSG[plan.reason] });
      continue;
    }
    if (isSse(e.value)) {
      leftOut.push({ server: e.key, message: AGY_SSE_MSG });
      continue;
    }
    const s = isObj(e.value) ? translate(e.key, e.value, plan, o.bwnPath) : undefined;
    if (!s) {
      leftOut.push({ server: e.key, message: AGY_SHAPE_MSG });
      continue;
    }
    // Only header and env values are filled in by the driver; a secret's own name in a wrapped server's env is gone.
    const unknown = firstUnknown(
      ("type" in s ? s.headers : s.env).map((p) => p.value),
      known,
    );
    if (unknown) {
      leftOut.push({ server: e.key, message: unknownVarMsg(unknown) });
      continue;
    }
    servers.push(s);
  }
  return { servers, leftOut };
}

/**
 * Configure's view of what Antigravity can't run (spec §9): an SSE server, and one that is neither stdio nor Streamable
 * HTTP, each left out at start. A server left out for a secret is the config validators' own warning, for every harness.
 */
export function agyConfigIssues(effective: { mcpServers: EffectiveMcp }): ProfileIssue[] {
  const others = effective.mcpServers.filter((e) => e.key !== "brownie");
  const issues: ProfileIssue[] = [];
  if (others.some((e) => isSse(e.value)))
    issues.push({ severity: "warning", file: "mcp.json", message: AGY_SSE_MSG });
  if (others.some((e) => isUnrunnable(e.value)))
    issues.push({ severity: "warning", file: "mcp.json", message: AGY_SHAPE_MSG });
  return issues;
}
