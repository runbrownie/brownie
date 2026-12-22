// `bwn git-credential get|store|erase`: git's credential helper protocol (runners spec §10.4).
// `get` asks the agent listener (POST /api/git-credential) with the agent's token and prints git's key=value lines;
// `store` and `erase` do nothing. Fails closed: any refusal or error prints nothing and exits 0, so git falls through
// to its own error. Nothing here prints a token, a response body or an error message.

import type { Io } from "../commands.ts";

const TIMEOUT_MS = 10_000;

/** git's input: `key=value` lines up to a blank line or the end. */
function parseInput(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line === "") break;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

/** A line value git can read back: no line break, so a value can never smuggle in another key. */
const oneLine = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && !/[\r\n\0]/.test(v);

export async function gitCredential(args: string[], io: Io): Promise<number> {
  if (args[0] !== "get") return 0;
  const rawUrl = io.env.BROWNIE_URL;
  const token = io.env.BROWNIE_AGENT_TOKEN;
  if (!rawUrl || !token) return 0;
  const input = parseInput((await io.stdin?.()) ?? "");
  const { protocol, host, path } = input;
  if (!protocol || !host) return 0;
  try {
    const res = await io.fetch(`${rawUrl.replace(/\/+$/, "")}/api/git-credential`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ protocol, host, ...(path ? { path } : {}) }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) return 0;
    const body = (await res.json()) as { username?: unknown; password?: unknown } | null;
    if (!oneLine(body?.username) || !oneLine(body?.password)) return 0;
    io.out(`username=${body.username}`);
    io.out(`password=${body.password}`);
  } catch {
    // Unreachable, refused or malformed: nothing, and git's own error follows.
  }
  return 0;
}
