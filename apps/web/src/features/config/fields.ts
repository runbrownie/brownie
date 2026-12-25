/**
 * The form's fixed field ids (L4): `useFieldErrors` takes a static list, and every issue path maps to one of these.
 * Paths are into the config doc (`yaml.*` for agent.yaml, `settings.*`, `mcp.mcpServers.*`): the scope reads an issue's
 * file and path into the same shape.
 */
export const CONFIG_FIELDS = [
  "displayName",
  "description",
  "runner",
  "image",
  "permissionMode",
  "model",
  "effort",
  "warmWindow",
  "credential",
  "skills",
  "kits",
  "env",
  "envSecrets",
  "maySpawn",
  "mcp",
  "codexWebSearch",
  "forbiddenCommands",
  "agyDeny",
  "browserEnabled",
  "proxyServer",
  "proxyUsername",
  "proxyPassword",
  "dockerEnabled",
] as const;
export type ConfigField = (typeof CONFIG_FIELDS)[number];

export const FIELD_PATHS: Readonly<Record<ConfigField, readonly string[]>> = {
  displayName: ["yaml", "display_name"],
  description: ["yaml", "description"],
  runner: ["yaml", "runner"],
  image: ["yaml", "image"],
  permissionMode: ["yaml", "permission_mode"],
  model: ["yaml", "model"],
  effort: ["yaml", "effort"],
  warmWindow: ["yaml", "warm_window_minutes"],
  credential: ["yaml", "credential"],
  skills: ["yaml", "skills"],
  kits: ["yaml", "kits"],
  env: ["yaml", "env"],
  envSecrets: ["yaml", "secrets"],
  maySpawn: ["yaml", "may_spawn"],
  mcp: ["mcp", "mcpServers"],
  codexWebSearch: ["codex", "web_search"],
  forbiddenCommands: ["codex", "forbidden_commands"],
  agyDeny: ["antigravity", "deny"],
  browserEnabled: ["yaml", "browser", "enabled"],
  proxyServer: ["yaml", "browser", "proxy", "server"],
  proxyUsername: ["yaml", "browser", "proxy", "username"],
  proxyPassword: ["yaml", "browser", "proxy", "password"],
  dockerEnabled: ["yaml", "docker", "enabled"],
};

const BY_PATH = new Map<string, ConfigField>(
  CONFIG_FIELDS.map((f) => [FIELD_PATHS[f].join("."), f] as const),
);

/**
 * The field an issue path belongs to, and the rest of the path under it (the item). `settings.permissions.allow.3` →
 * allow, item "3"; `mcp.mcpServers.github.env.TOKEN` → mcp, item "github.env.TOKEN". The item is the whole rest
 * because an entry name may contain dots (`ctx.io`): the field matches it against its own names. Null for a path no
 * field owns.
 */
export function fieldForPath(path: string): { field: ConfigField; item?: string } | null {
  const parts = path.split(".");
  // Field paths are two to four segments long: try the longest prefix first.
  for (const len of [4, 3, 2]) {
    if (parts.length < len) continue;
    const field = BY_PATH.get(parts.slice(0, len).join("."));
    if (!field) continue;
    return parts.length === len ? { field } : { field, item: parts.slice(len).join(".") };
  }
  return null;
}

/** The dotted path of a field, for matching conflicts and issues. */
export const fieldPath = (f: ConfigField): string => FIELD_PATHS[f].join(".");
