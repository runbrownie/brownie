import { NO_SERVER, WRONG_SERVER } from "../agents/start.ts";
import type { Runner, RunnerCheck } from "./types.ts";

/** The check row's fix, from the runner page's copy (docs/designs/runners.md C4). */
const SERVER_ADDRESS_FIX = "Check the server address below.";

/**
 * The server-address row (runners spec §9.3, run on add and on each runner check): the runner's isolation asks
 * whether this server answers where its agents reach it. A different server or no answer fails the row with the same
 * words as a failed start; a probe that couldn't run counts as no answer.
 */
export async function serverAddressCheck(
  runner: Runner,
  d: { serverId: string; image: string },
): Promise<RunnerCheck> {
  const id = "server-address";
  let probe: Awaited<ReturnType<Runner["isolation"]["probeServer"]>>;
  try {
    probe = await runner.isolation.probeServer(d);
  } catch {
    probe = "unreachable";
  }
  if (probe === "match") return { id, status: "ok", title: "Server address" };
  return {
    id,
    status: "failed",
    title: `${probe === "different" ? WRONG_SERVER : NO_SERVER}.`,
    fix: SERVER_ADDRESS_FIX,
  };
}
