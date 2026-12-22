import { z } from "zod";
import { ENV_NAME } from "./env-names.ts";
import { MSG } from "./messages.ts";
import { hostSchema, secretKeySchema } from "./names.ts";

/** Limits on config files (spec §5.1). Profiles and agents share them. */
export const CONFIG_LIMITS = {
  bytes: 256 * 1024,
  value: 32 * 1024,
  listItems: 200,
  mcpServers: 50,
} as const;

/** Constant messages only: a message never carries a value (spec §7.2). Each is at most 40 characters. */
export const CONFIG_MSG = {
  unknownField: "Unknown field.",
  envName: "Use letters, digits and underscores.",
  envValue: "Each value must be text.",
  brownieServer: "That server name is reserved.",
  tooManyServers: "At most 50 MCP servers.",
  tooManyItems: "At most 200 items.",
  valueTooLong: "At most 32 KB per value.",
} as const;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A strict object: each unknown key is a custom issue with a constant message and the key as its path, so an editor
 * can point at it. Zod's own `unrecognized_keys` issue puts the raw keys in its message, and a key can be a pasted
 * secret. Own keys only: `constructor` or `toString` is unknown too.
 */
export const strict = <T extends z.ZodRawShape>(
  shape: T,
  /** Whether a key of the shape is unknown for this value after all (a key only another harness takes). */
  foreign?: (key: string, value: Record<string, unknown>) => boolean,
) =>
  z
    .unknown()
    .superRefine((v, ctx) => {
      if (!isRecord(v)) return;
      for (const k of Object.keys(v))
        if (!Object.hasOwn(shape, k) || foreign?.(k, v))
          ctx.addIssue({ code: "custom", path: [k], message: CONFIG_MSG.unknownField });
    })
    .pipe(z.object(shape));

/** An `env:` or `secrets:` path: its names are user-written keys a pasted token could stand in for. */
const isEnvMapPath = (path: string): boolean =>
  path === "env" || path === "secrets" || path.startsWith("env.") || path.startsWith("secrets.");

/**
 * A schema issue's message as shown: `path: message`, except an unknown field, whose key stays out of the message,
 * and an `env:` or `secrets:` entry, whose path is an env name a pasted token could stand in for (spec §6: constants
 * only).
 */
export const schemaIssueMessage = (path: string, message: string): string =>
  message === CONFIG_MSG.unknownField ||
  message === MSG.secretEnvName ||
  !path ||
  isEnvMapPath(path)
    ? message
    : `${path}: ${message}`;

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/**
 * An env-map entry's issue path: the name when it passes ENV_NAME, else the map itself. A name that fails its rule may
 * be a pasted token, so it never reaches a path (and every message here is a constant).
 */
const entryPath = (name: string): string[] => (ENV_NAME.test(name) ? [name] : []);

/**
 * A map of ENV_NAME → string, checked in one refinement so no per-entry zod issue (whose path is the raw name) is ever
 * raised; `check` reports a well-named entry's value. The pipe only types the output: it runs once the refinement passed.
 */
const envNameMap = (
  badName: string,
  check: (name: string, value: string, ctx: z.RefinementCtx) => void,
  badValue: string,
) =>
  z
    .record(z.string(), z.unknown())
    .superRefine((m, ctx) => {
      const entries = Object.entries(m);
      if (entries.length > CONFIG_LIMITS.listItems)
        ctx.addIssue({ code: "custom", message: CONFIG_MSG.tooManyItems });
      let badNames = false;
      for (const [name, value] of entries) {
        if (!ENV_NAME.test(name)) badNames = true;
        else if (typeof value !== "string")
          ctx.addIssue({ code: "custom", path: [name], message: badValue });
        else check(name, value, ctx);
      }
      // Reported once, at the map itself: never at the name.
      if (badNames) ctx.addIssue({ code: "custom", message: badName });
    })
    .pipe(z.record(z.string(), z.string()));

/** `env:` of agent.yaml and profile.yaml: ENV_NAME → string, at most 200 entries, 32 KB per value. */
export const envMapSchema = envNameMap(
  CONFIG_MSG.envName,
  (name, value, ctx) => {
    if (byteLength(value) > CONFIG_LIMITS.value)
      ctx.addIssue({ code: "custom", path: entryPath(name), message: CONFIG_MSG.valueTooLong });
  },
  CONFIG_MSG.envValue,
);

/** `secrets:` of agent.yaml and profile.yaml: ENV_NAME → secret key, at most 200 entries. */
export const secretsMapSchema = envNameMap(
  MSG.secretEnvName,
  (name, key, ctx) => {
    if (!secretKeySchema.safeParse(key).success)
      ctx.addIssue({ code: "custom", path: entryPath(name), message: MSG.secretKeySyntax });
  },
  MSG.secretKeySyntax,
);

/** `git:` of agent.yaml and kit.yaml: git host -> secret key, at most 200 entries. */
export const gitMapSchema = z
  .record(hostSchema, secretKeySchema)
  .refine((m) => Object.keys(m).length <= CONFIG_LIMITS.listItems, CONFIG_MSG.tooManyItems);

/** A name set in both `env:` and `secrets:` of one layer: one issue at `secrets.<NAME>`. */
export function inLayerEnvIssues(yaml: {
  env: Record<string, string>;
  secrets: Record<string, string>;
}): { path: string[]; message: string }[] {
  return Object.keys(yaml.secrets)
    .filter((name) => Object.hasOwn(yaml.env, name))
    .map((name) => ({ path: ["secrets", name], message: MSG.inLayerEnv }));
}

/** Adds `inLayerEnvIssues` of a parsed yaml to a refinement context. */
export function addInLayerEnvIssues(
  yaml: { env: Record<string, string>; secrets: Record<string, string> },
  ctx: z.RefinementCtx,
): void {
  for (const i of inLayerEnvIssues(yaml)) ctx.addIssue({ code: "custom", ...i });
}
