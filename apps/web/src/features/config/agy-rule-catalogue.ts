import { AGY_ACTIONS } from "@brownie/shared";

export type AgyAction = (typeof AGY_ACTIONS)[number];

const GUARD = "A guard against mistakes, not a security boundary.";
const FILES_HELP = `Blocks this file, or everything in this folder. ~/ is the agent's home on its runner. ${GUARD}`;
const URL_HELP = `Blocks this domain and its subdomains. ${GUARD}`;

/**
 * Antigravity's rule actions as data (spec §16 S5, the CPO's copy): each one's plain words, the placeholder its target
 * field shows, and the help under it. The order is the picker's.
 */
export const AGY_RULE_CATALOGUE: Readonly<
  Record<AgyAction, { label: string; placeholder: string; help: string }>
> = {
  command: {
    label: "Run a command",
    placeholder: "git push",
    help: `Blocks commands that start with this; start with regex: for a pattern. ${GUARD}`,
  },
  read_file: { label: "Read a file", placeholder: "~/.ssh", help: FILES_HELP },
  write_file: { label: "Write a file", placeholder: ".github/workflows", help: FILES_HELP },
  read_url: { label: "Read a URL", placeholder: "example.com", help: URL_HELP },
  execute_url: { label: "Open a page in the browser", placeholder: "example.com", help: URL_HELP },
  download_url: { label: "Download a URL", placeholder: "example.com", help: URL_HELP },
  mcp: {
    label: "Use an MCP tool",
    placeholder: "github/delete_repo",
    help: `Blocks this tool; use server/* for all of a server's tools. ${GUARD}`,
  },
};

const SHAPE = new RegExp(`^(${AGY_ACTIONS.join("|")})\\((.+)\\)$`);

/**
 * A stored rule's action and target as typed, whether or not the target is valid (a hand-written glob still shows, with
 * its issue); undefined for a string that isn't `action(target)` at all.
 */
export function splitAgyRule(rule: string): { action: AgyAction; target: string } | undefined {
  const m = SHAPE.exec(rule);
  return m ? { action: m[1] as AgyAction, target: m[2] as string } : undefined;
}
