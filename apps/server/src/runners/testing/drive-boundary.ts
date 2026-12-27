import type { DriveTokens } from "../../drive/tokens.ts";

/** Runs a shell command in the agent's container as the agent. */
type AsAgent = (cmd: string) => Promise<{ stdout: string }>;

/** What every drive token starts with, whatever it says. */
export const driveTokenHeader = (tokens: DriveTokens): string =>
  tokens.workload("boundary", 0).split(".")[0] as string;

/**
 * Where the agent can read a drive token: files, and the environment and command line of every process it sees. Throws
 * when the search didn't get to its end, so an empty answer means it looked everywhere.
 */
export async function driveTokensSeen(asAgent: AsAgent, header: string): Promise<string[]> {
  // `[e]yJ…` matches a token but not the search's own command line.
  const pattern = `'[${header[0]}]${header.slice(1)}'`;
  const { stdout } = await asAgent(
    `/usr/bin/timeout 100 /bin/grep -rlsa -D skip ${pattern} /home /tmp /run /etc /var /mnt /opt /srv /root 2>/dev/null; ` +
      `[ $? -eq 124 ] || echo SEARCHED; ` +
      `for p in /proc/[0-9]*; do /bin/grep -lsa ${pattern} $p/environ $p/cmdline; done; true`,
  );
  const lines = stdout.trim().split("\n");
  if (!lines.includes("SEARCHED")) throw new Error("The search for drive tokens didn't finish.");
  return lines.filter((l) => l !== "SEARCHED");
}

/**
 * Puts a token where each part of `driveTokensSeen` looks: a file, a process's environment and another's command line.
 * Returns the places the search must name. The processes end by themselves.
 */
export async function plantDriveTokens(asAgent: AsAgent, header: string): Promise<string[]> {
  const token = `${header}.x.y`;
  const { stdout } = await asAgent(
    `echo ${token} > /home/agent/planted; ` +
      `PLANTED=${token} /bin/sleep 300 </dev/null >/dev/null 2>&1 & echo /proc/$!/environ; ` +
      `/bin/sh -c '/bin/sleep 300; :' ${token} </dev/null >/dev/null 2>&1 & echo /proc/$!/cmdline`,
  );
  const inProc = stdout.trim().split("\n");
  if (inProc.length !== 2) throw new Error("The tokens weren't planted.");
  return ["/home/agent/planted", ...inProc];
}

/**
 * The addresses, on any of the ports, where something answers the agent over HTTP. `allowed` is an address the agent may
 * reach: it is probed the same way at the same time, and no answer there throws, so an empty list means the others
 * refused and not that the agent had no network.
 */
export async function answersAgent(
  asAgent: AsAgent,
  hosts: Iterable<string>,
  ports: Iterable<string | number>,
  allowed: string,
): Promise<string[]> {
  const targets = [...new Set(hosts)].flatMap((h) =>
    [...new Set([...ports].map(String))].map((p) => `http://${h}:${p}/ready`),
  );
  const codes = await Promise.all(
    [...targets, allowed].map((t) =>
      asAgent(`/usr/bin/curl -s -o /dev/null -m 3 -w '%{http_code}' ${t}`),
    ),
  );
  // An empty answer is a probe that didn't run, never a refusal.
  if (codes.some((c) => !/^\d{3}$/.test(c.stdout.trim()))) throw new Error("A probe didn't run.");
  if (codes.at(-1)?.stdout.trim() === "000")
    throw new Error(`Nothing answered the agent at ${allowed}, which it may reach.`);
  return targets.filter((_, i) => codes[i]?.stdout.trim() !== "000");
}
