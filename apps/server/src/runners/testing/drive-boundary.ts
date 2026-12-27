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

/** The addresses, on any of the ports, where something answers the agent over HTTP. */
export async function answersAgent(
  asAgent: AsAgent,
  hosts: Iterable<string>,
  ports: readonly (string | number)[],
): Promise<string[]> {
  const targets = [...hosts].flatMap((h) => ports.map((p) => `http://${h}:${p}/ready`));
  const codes = await Promise.all(
    targets.map((t) => asAgent(`/usr/bin/curl -s -o /dev/null -m 3 -w '%{http_code}' ${t}`)),
  );
  // An empty answer is a probe that didn't run, never a refusal.
  if (codes.some((c) => !/^\d{3}$/.test(c.stdout.trim()))) throw new Error("A probe didn't run.");
  return targets.filter((_, i) => codes[i]?.stdout.trim() !== "000");
}
