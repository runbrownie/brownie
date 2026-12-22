import { parseArgs } from "node:util";
import { apiFetch, meSchema, serverIdMatchLine, statusSchema } from "@brownie/shared";
import { z } from "zod";
import { guardedFetch, isUnauthorized } from "../client.ts";
import { CLI_VERSION, type Io } from "../commands.ts";
import { readConfig, resolveTarget } from "../config-store.ts";

/** What the agent listener answers at `/api/status` (runners spec §9.3). */
const serverIdSchema = z.object({ serverId: z.string() });

/**
 * `bwn status --server-id <id>` (runners spec §9.3): exit 0, printing `ok <id>`, only when the server answering at
 * `BROWNIE_URL` is the one with this id. A different server is exit 2; no answer, or one with no id, is exit 1.
 */
async function checkServerId(expected: string, io: Io): Promise<number> {
  const { url } = resolveTarget(io.env, await readConfig(io.env));
  let serverId: string;
  try {
    const s = await apiFetch("/api/status", {
      baseUrl: url,
      schema: serverIdSchema,
      fetchImpl: guardedFetch(io.fetch, url),
    });
    serverId = s.serverId;
  } catch {
    io.err("This runner can't reach Brownie");
    return 1;
  }
  if (serverId === expected) {
    io.out(serverIdMatchLine(expected));
    return 0;
  }
  io.err("This runner reaches a different Brownie server");
  return 2;
}

export async function status(args: string[], io: Io): Promise<number> {
  // Not strict: `bwn status` ignores flags it doesn't know, as it always has.
  const { values } = parseArgs({
    args,
    options: { "server-id": { type: "string" } },
    strict: false,
  });
  const serverId = values["server-id"];
  if (typeof serverId === "string") return checkServerId(serverId, io);
  const { url, token } = resolveTarget(io.env, await readConfig(io.env));
  const fetchImpl = guardedFetch(io.fetch, url);
  const s = await apiFetch("/api/status", { baseUrl: url, schema: statusSchema, fetchImpl });
  io.out(`Server: ${url}`);
  io.out(`Server version: ${s.version}`);
  io.out(`Database: ${s.db}`);
  io.out(`CLI version: ${CLI_VERSION}`);
  if (!token) {
    io.out("Not logged in");
    return 0;
  }
  try {
    const me = await apiFetch("/api/me", { baseUrl: url, token, schema: meSchema, fetchImpl });
    io.out(`Logged in as @${me.handle}`);
  } catch (e) {
    if (!isUnauthorized(e)) throw e;
    io.out("Not logged in");
  }
  return 0;
}
