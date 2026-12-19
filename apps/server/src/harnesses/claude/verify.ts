import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type HarnessDriver, localTransport } from "@brownie/harness";
import { FIELD_MSG } from "../../field-messages.ts";
import type { VerifyResult } from "../types.ts";

const PROMPT = "Reply with the single word OK.";

/** Runs one tiny real turn with the credential under a throwaway config dir. The result carries
 *  fixed messages only: process output can echo the credential, so none of it is returned or logged. */
export async function verifyCredential(
  d: {
    driver: HarnessDriver;
    bin: string;
    serverEnv?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
  kind: string,
  value: string,
): Promise<VerifyResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "bwn-verify-"));
  // The driver passes `--mcp-config <CLAUDE_CONFIG_DIR>/mcp.json --strict-mcp-config`: the one-turn check has none.
  await writeFile(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  // Exactly PATH, HOME, CLAUDE_CONFIG_DIR and the credential variable. Nothing else from the server env.
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: dir,
    [kind === "api_key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"]: value,
  };
  const source = d.serverEnv ?? process.env;
  for (const k of ["PATH", "HOME"] as const) {
    const v = source[k];
    if (v) env[k] = v;
  }
  let code: string | undefined;
  let status: number | undefined;
  let ok = false;
  let timer: NodeJS.Timeout | undefined;
  const proc = d.driver.start(
    {
      agentId: "verify",
      ref: "verify",
      cwd: dir,
      env,
      bin: d.bin,
      model: "haiku",
      harness: { id: "claude", permissionMode: "auto" },
      mounts: [],
    },
    // On the server's own machine, as the credential form's check always ran (where it runs per runner is PR5's).
    { transport: localTransport },
  );
  // Partial messages are on for every process (U3 §11.1): drain them, nothing here reads them.
  if (proc.live) void drain(proc.live);
  const done = (async () => {
    for await (const e of proc.events) {
      if (e.type === "error" && e.code) code = e.code;
      if (e.type === "turn_end") {
        ok = !e.isError;
        status = e.apiErrorStatus;
        break;
      }
      if (e.type === "exited") break;
    }
  })();
  try {
    await proc
      .send([
        {
          id: "verify",
          from: "@brownie",
          fromKind: "system",
          kind: "message",
          urgent: false,
          body: PROMPT,
          parts: [{ id: "verify", body: PROMPT, createdAt: new Date().toISOString() }],
        },
      ])
      .catch(() => {});
    await Promise.race([
      done,
      new Promise((r) => {
        timer = setTimeout(r, d.timeoutMs ?? 60_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await proc.stop({ graceMs: 1000, termWaitMs: 5000 }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  if (ok) return { ok: true };
  if (code === "authentication_failed" || status === 401 || status === 403)
    return {
      ok: false,
      kind: "rejected",
      message: kind === "api_key" ? FIELD_MSG.apiKeyRejected : FIELD_MSG.tokenRejected,
    };
  return {
    ok: false,
    kind: "unreachable",
    message: FIELD_MSG.claudeUnreachable,
  };
}

/** Reads an iterable to its end, discarding what it yields. */
async function drain(items: AsyncIterable<unknown>) {
  for await (const _ of items) void _;
}
