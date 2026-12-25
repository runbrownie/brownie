import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type HarnessId, teamZoneDefault, zoneSchema } from "@brownie/shared";
import { z } from "zod";
import { DEFAULT_CLIENT_ORIGIN } from "./auth/origins.ts";
import { expandHome } from "./host-path.ts";
import { DEFAULT_SSH_MAX_SESSIONS, MIN_CHANNEL_CAP } from "./runners/connection/channel-gate.ts";
import { runtimeRootPath } from "./runtime-dir.ts";
import { BROWNIE_IMAGE_TAG } from "./version.ts";

export const PLACEHOLDER_SECRET = "change-me-to-a-random-string-of-32-chars-or-more";

export interface Config {
  databaseUrl: string;
  secretKey: string;
  publicUrl: string;
  publicOrigin: string;
  devWebOrigin: string;
  /** `BROWNIE_CLIENT_ORIGINS` as origins: the Brownie apps allowed to call and frame this server (spec §4.1). */
  clientOrigins: string[];
  port: number;
  host: string;
  logLevel: string;
  isProduction: boolean;
  /** `BROWNIE_HOST_CLAUDE_DIR` resolved: the Claude folder; skills are read from `<dir>/skills` (see `hostSkillsDirOf`). */
  hostClaudeDir: string;
  /** `BROWNIE_GITHUB_URL`: the GitHub base for Library adds; tests and the evidence pass point it at a fixture. */
  githubUrl: string;
  allowHostRunners: boolean;
  /**
   * The tag of Brownie's own images in effect: `BROWNIE_IMAGE_TAG` when set, else the build's (`version.ts`). It
   * makes both default images, and `main` turns on the startup refresh of the moving `:main` images.
   */
  imageTag: string;
  defaultImage: string;
  /** The built-in browser's image (BROWNIE_BROWSER_IMAGE). */
  browserImage: string;
  /** The Docker relay's image (BROWNIE_RELAY_IMAGE). */
  relayImage: string;
  /** Each harness's binary: on the host (`BROWNIE_<ID>_BIN`) and in the image (`BROWNIE_DOCKER_<ID>_BIN`). */
  harnessBins: Record<HarnessId, { host: string; docker: string }>;
  /** `BROWNIE_CLI_BUNDLE`: the CLI bundle the Host `bwn` launcher points at (Docker images carry their own). */
  cliBundle: string;
  /** `BROWNIE_DRIVE_URL`: the mindmount drive server. */
  driveUrl: string;
  /**
   * `BROWNIE_DRIVE_SOCKET`: the unix socket the server pipes to the drive for Docker runners' relay (default
   * `$XDG_RUNTIME_DIR/brownie/drive.sock` when that folder is usable, else `<os.tmpdir()>/brownie-<uid>/drive.sock`).
   */
  driveSocket: string;
  /**
   * `BROWNIE_AGENT_SOCKET`: the unix socket the agent listener also answers on, for Docker runners' relay (runners spec
   * §9.2; default `$XDG_RUNTIME_DIR/brownie/agent.sock` when that folder is usable, else
   * `<os.tmpdir()>/brownie-<uid>/agent.sock`).
   */
  agentSocket: string;
  /** `BROWNIE_MINDMOUNT_BIN`: the `mindmount` binary a Host runner's drive mount starts. */
  mindmountBin: string;
  agentPort: number;
  /** `BROWNIE_AGENT_HOST`: replaces the default bind list when set. */
  agentHosts: string[] | undefined;
  /** `BROWNIE_AGENT_SUBNETS`: the IPv4 range each Docker agent's own network takes a /28 from (runners spec §9.4). */
  agentSubnets: string;
  /** `BROWNIE_TIMEZONE` (S9): the zone agent-created schedules default to, named in the generated CLAUDE.md. */
  teamTimezone: string;
  /** `BROWNIE_SSH_MAX_SESSIONS`: the exec sessions an SSH runner's connection runs at once; more wait (`ChannelGate`). */
  sshMaxSessions: number;
}

const DEFAULT_CLI_BUNDLE = fileURLToPath(new URL("../../../apps/cli/dist/bwn.js", import.meta.url));

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** An IPv4 CIDR whose prefix is /28 or wider and whose address is the range's own first address. */
export function isAgentSubnetPool(v: string): boolean {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(v);
  if (!m || isIP(m[1] as string) !== 4) return false;
  const prefix = Number(m[2]);
  if (prefix > 28) return false;
  const addr = (m[1] as string).split(".").reduce((a, o) => a * 256 + Number(o), 0);
  return prefix === 0 || addr % 2 ** (32 - prefix) === 0;
}

const httpUrl = z.url({ protocol: /^https?$/, message: "must be an http(s) URL" });

const envSchema = z.object({
  DATABASE_URL: z.string({ message: "is required" }).min(1, "is required"),
  BROWNIE_SECRET_KEY: z
    .string({ message: "is required" })
    .min(32, "must be at least 32 characters")
    .refine(
      (v) => v !== PLACEHOLDER_SECRET,
      "is still the .env.example placeholder; generate one with `openssl rand -base64 32`",
    ),
  PUBLIC_URL: httpUrl.optional(),
  DEV_WEB_ORIGIN: httpUrl.default("http://localhost:5173"),
  PORT: z.coerce.number({ message: "must be a port number" }).int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("127.0.0.1"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  NODE_ENV: z.string().optional(),
  BROWNIE_CLAUDE_BIN: z.string().min(1).default("claude"),
  BROWNIE_CODEX_BIN: z.string().min(1).default("codex"),
  BROWNIE_AGY_BIN: z.string().min(1).default("agy"),
  BROWNIE_HOST_CLAUDE_DIR: z.string().min(1).default("~/.claude"),
  BROWNIE_GITHUB_URL: z
    .url({ protocol: /^(https?|file)$/, message: "must be an http(s) or file URL" })
    .refine((u) => {
      const { username, password } = new URL(u);
      return !username && !password;
    }, "must not contain a username or password")
    .default("https://github.com"),
  BROWNIE_ALLOW_HOST_RUNNERS: z.enum(["true", "false"]).default("false"),
  // A Docker tag: up to 128 word characters, dots and dashes, not starting with a dot or dash.
  BROWNIE_IMAGE_TAG: z
    .string()
    .regex(/^[\w][\w.-]{0,127}$/, "must be a Docker image tag (for example main or 0.0.3)")
    .optional(),
  // Both default to Brownie's own image at the tag in effect (BROWNIE_IMAGE_TAG, else the build's).
  BROWNIE_DEFAULT_IMAGE: z.string().min(1).optional(),
  BROWNIE_BROWSER_IMAGE: z.string().min(1).optional(),
  BROWNIE_RELAY_IMAGE: z.string().min(1).optional(),
  // The base image's paths (images/base/README.md): programs in a container run by absolute path.
  BROWNIE_DOCKER_CLAUDE_BIN: z.string().min(1).default("/usr/local/bin/claude"),
  BROWNIE_DOCKER_CODEX_BIN: z.string().min(1).default("/usr/local/bin/codex"),
  BROWNIE_DOCKER_AGY_BIN: z.string().min(1).default("/usr/local/bin/agy"),
  BROWNIE_CLI_BUNDLE: z.string().min(1).default(DEFAULT_CLI_BUNDLE),
  BROWNIE_DRIVE_URL: httpUrl.default("http://127.0.0.1:7070"),
  BROWNIE_DRIVE_SOCKET: z.string().min(1).optional(),
  BROWNIE_AGENT_SOCKET: z.string().min(1).optional(),
  BROWNIE_MINDMOUNT_BIN: z.string().min(1).default("mindmount"),
  BROWNIE_AGENT_PORT: z.coerce
    .number({ message: "must be a port number" })
    .int()
    .min(0)
    .max(65535)
    .optional(),
  BROWNIE_AGENT_HOST: z.string().optional(),
  BROWNIE_AGENT_SUBNETS: z
    .string()
    .default("10.213.0.0/16")
    .refine(isAgentSubnetPool, "must be an IPv4 CIDR of /28 or wider, like 10.213.0.0/16"),
  BROWNIE_TIMEZONE: zoneSchema.optional(),
  // Two sessions are kept for short commands, so one is left for a long one only from 3 (`ChannelGate`).
  BROWNIE_SSH_MAX_SESSIONS: z.coerce
    .number({ message: "must be an integer of 3 or more" })
    .int("must be an integer of 3 or more")
    .min(MIN_CHANNEL_CAP, "must be an integer of 3 or more")
    .default(DEFAULT_SSH_MAX_SESSIONS),
  // "none", or a comma list; each entry is checked in loadConfig, which knows NODE_ENV.
  BROWNIE_CLIENT_ORIGINS: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined
        ? undefined
        : v.trim() === "none"
          ? ("none" as const)
          : v
              .split(",")
              .map((o) => o.trim())
              .filter(Boolean),
    ),
});

/**
 * One BROWNIE_CLIENT_ORIGINS entry as an origin, or the reason it is refused: an `https:` URL with no path, query,
 * fragment or credentials; outside production `http://localhost:<port>` too, for local shell development.
 */
function parseClientOrigin(entry: string, isProduction: boolean): string | { problem: string } {
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    return { problem: "is not a URL" };
  }
  const localDev =
    !isProduction && u.protocol === "http:" && u.hostname === "localhost" && u.port !== "";
  if (u.protocol !== "https:" && !localDev) {
    return {
      problem: isProduction
        ? "must be an https: origin"
        : "must be an https: origin (or http://localhost:<port> outside production)",
    };
  }
  // Strict hostname: better-auth matches `*` in trustedOrigins as a wildcard, so none may get through.
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(u.hostname)) {
    return { problem: "must have a plain hostname (no wildcards)" };
  }
  if (u.username || u.password) return { problem: "must not contain a username or password" };
  if (u.pathname !== "/" || u.search || u.hash || /[?#]/.test(entry)) {
    return { problem: "must be an origin, with no path, query or fragment" };
  }
  return u.origin;
}

/** Where host skills are read from: `<BROWNIE_HOST_CLAUDE_DIR>/skills` (I5 §5.2). */
export function hostSkillsDirOf(c: Pick<Config, "hostClaudeDir">): string {
  return path.join(c.hostClaudeDir, "skills");
}

/** The drive socket's default: next to the other run files, in the server's runtime folder (`runtimeRootPath`). */
function defaultDriveSocket(env: NodeJS.ProcessEnv): string {
  return path.join(runtimeRootPath(env), "drive.sock");
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // `PORT=` in .env or the shell means "not set", not "port 0".
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = envSchema.safeParse(set);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`));
  }
  const e = parsed.data;
  const publicUrl = (e.PUBLIC_URL ?? `http://localhost:${e.PORT}`).replace(/\/$/, "");
  const agentPort = e.BROWNIE_AGENT_PORT ?? e.PORT + 1;
  const issues: string[] = [];
  if (agentPort !== 0 && agentPort === e.PORT) {
    issues.push(
      "BROWNIE_AGENT_PORT must differ from PORT (the agent listener is a separate server); set another port, or 0 for any free one",
    );
  }
  if (agentPort > 65535) {
    issues.push(
      "BROWNIE_AGENT_PORT defaults to PORT + 1, which is above 65535; set BROWNIE_AGENT_PORT",
    );
  }
  const agentHosts = e.BROWNIE_AGENT_HOST?.split(",")
    .map((h) => h.trim())
    .filter(Boolean);
  for (const h of agentHosts ?? []) {
    if (!isIP(h)) {
      issues.push(
        `BROWNIE_AGENT_HOST entry "${h}" must be an IP address (hostnames can't be matched to a source range)`,
      );
    }
  }
  const isProduction = e.NODE_ENV === "production";
  const clientOrigins: string[] = [];
  if (e.BROWNIE_CLIENT_ORIGINS === undefined) {
    clientOrigins.push(DEFAULT_CLIENT_ORIGIN);
  } else if (e.BROWNIE_CLIENT_ORIGINS !== "none") {
    if (e.BROWNIE_CLIENT_ORIGINS.length === 0) {
      issues.push(
        "BROWNIE_CLIENT_ORIGINS lists no origins; set it to none to allow no Brownie app",
      );
    }
    for (const entry of e.BROWNIE_CLIENT_ORIGINS) {
      const origin = parseClientOrigin(entry, isProduction);
      if (typeof origin === "string") {
        if (!clientOrigins.includes(origin)) clientOrigins.push(origin);
      } else {
        issues.push(`BROWNIE_CLIENT_ORIGINS entry "${entry}" ${origin.problem}`);
      }
    }
  }
  if (issues.length) throw new ConfigError(issues);
  const imageTag = e.BROWNIE_IMAGE_TAG ?? BROWNIE_IMAGE_TAG;
  return {
    databaseUrl: e.DATABASE_URL,
    secretKey: e.BROWNIE_SECRET_KEY,
    publicUrl,
    publicOrigin: new URL(publicUrl).origin,
    devWebOrigin: new URL(e.DEV_WEB_ORIGIN).origin,
    clientOrigins,
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    isProduction,
    hostClaudeDir: path.resolve(expandHome(e.BROWNIE_HOST_CLAUDE_DIR)),
    githubUrl: e.BROWNIE_GITHUB_URL.replace(/\/$/, ""),
    allowHostRunners: e.BROWNIE_ALLOW_HOST_RUNNERS === "true",
    imageTag,
    defaultImage: e.BROWNIE_DEFAULT_IMAGE ?? `ghcr.io/usebrownie/brownie/base:${imageTag}`,
    browserImage: e.BROWNIE_BROWSER_IMAGE ?? `ghcr.io/usebrownie/brownie/browser:${imageTag}`,
    relayImage: e.BROWNIE_RELAY_IMAGE ?? `ghcr.io/usebrownie/brownie/relay:${imageTag}`,
    harnessBins: {
      claude: { host: e.BROWNIE_CLAUDE_BIN, docker: e.BROWNIE_DOCKER_CLAUDE_BIN },
      codex: { host: e.BROWNIE_CODEX_BIN, docker: e.BROWNIE_DOCKER_CODEX_BIN },
      antigravity: { host: e.BROWNIE_AGY_BIN, docker: e.BROWNIE_DOCKER_AGY_BIN },
    },
    cliBundle: path.resolve(e.BROWNIE_CLI_BUNDLE),
    driveUrl: e.BROWNIE_DRIVE_URL.replace(/\/$/, ""),
    driveSocket: path.resolve(e.BROWNIE_DRIVE_SOCKET ?? defaultDriveSocket(env)),
    mindmountBin: e.BROWNIE_MINDMOUNT_BIN,
    agentSocket: path.resolve(
      e.BROWNIE_AGENT_SOCKET ?? path.join(runtimeRootPath(env), "agent.sock"),
    ),
    agentPort,
    agentHosts: agentHosts?.length ? agentHosts : undefined,
    agentSubnets: e.BROWNIE_AGENT_SUBNETS,
    teamTimezone: e.BROWNIE_TIMEZONE ?? teamZoneDefault(),
    sshMaxSessions: e.BROWNIE_SSH_MAX_SESSIONS,
  };
}
