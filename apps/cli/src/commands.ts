import { readFileSync } from "node:fs";
import type { Writable } from "node:stream";
import { gitCredential } from "./commands/git-credential.ts";
import { help } from "./commands/help.ts";
import { hook } from "./commands/hook.ts";
import { login } from "./commands/login.ts";
import { logout } from "./commands/logout.ts";
import { runCommand } from "./commands/run.ts";
import { status } from "./commands/status.ts";
import { RunError } from "./run/fetch-secrets.ts";

declare const __BROWNIE_VERSION__: string | undefined;
// Injected by esbuild in the bundle; read from the root package.json when running from source.
export const CLI_VERSION: string =
  typeof __BROWNIE_VERSION__ === "string"
    ? __BROWNIE_VERSION__
    : (
        JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
          version: string;
        }
      ).version;

export interface Io {
  out(s: string): void;
  err(s: string): void;
  ask(q: string, def?: string): Promise<string>;
  askHidden(q: string): Promise<string>;
  env: Record<string, string | undefined>;
  /** Everything the process's stdin holds, read to its end: git's credential helper input. */
  stdin?: () => Promise<string>;
  fetch: typeof fetch;
  /** The process's own streams and signals, for `bwn run`. */
  proc?: {
    stdout: Writable;
    stderr: Writable;
    stdinIsTTY: boolean;
    /** Registers a signal handler; returns the function that removes it. */
    onSignal(sig: NodeJS.Signals, fn: () => void): () => void;
  };
}

export interface Command {
  name: string;
  summary: string;
  run(args: string[], io: Io): Promise<number>;
}

/** The command table: the seam for future commands. */
export const COMMANDS: Command[] = [
  {
    name: "login",
    summary: "Log in to a Brownie server: bwn login [--url <url>]",
    run: login,
  },
  { name: "logout", summary: "Log out and forget the stored token", run: logout },
  { name: "status", summary: "Show server, version and login state", run: status },
  {
    name: "run",
    summary:
      "Run a command with this agent's secrets: bwn run [--env TARGET=NAME]... [--] <command> [args...]",
    run: runCommand,
  },
  {
    name: "git-credential",
    summary: "Git's credential helper: bwn git-credential get|store|erase",
    run: gitCredential,
  },
  { name: "hook", summary: "Forward a harness hook to Brownie (used by Antigravity).", run: hook },
  { name: "help", summary: "Show this help", run: async (_a, io) => help(io) },
];

export async function run(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "--version" || name === "-v") {
    io.out(CLI_VERSION);
    return 0;
  }
  if (!name || name === "--help" || name === "-h") return help(io);
  const cmd = COMMANDS.find((c) => c.name === name);
  if (!cmd) {
    io.err(`Unknown command: ${name}\n`);
    help(io);
    return 1;
  }
  try {
    return await cmd.run(rest, io);
  } catch (e) {
    // A RunError's message already starts with "bwn run"; its code is bwn run's own exit status.
    if (e instanceof RunError) {
      io.err(e.message);
      return e.code;
    }
    // UnreachableError and parseArgs errors carry a plain, user-facing message.
    io.err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}
