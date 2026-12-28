import {
  AGENT_CONFIG_FILES,
  type AgentConfigFile,
  canonicalJson,
  type ProfileIssue,
} from "@brownie/shared";
import type { IdentityKey } from "./identity";
import {
  BROWSER_SETTING_COPY,
  CONFIG_COPY,
  DOCKER_SETTING_COPY,
  IDENTITY_COPY,
  KITS_COPY,
  RUN_SETTINGS_COPY,
} from "./messages";
import { readYamlRecord } from "./yaml-record";

/**
 * The Configuration tab's sections in page order: their DOM ids (also the `?section=` values), their titles, and a
 * shorter `nav` name where the title is long for the 180px jump nav (the heading keeps its full title).
 */
export const CONFIG_SECTIONS = [
  { id: "identity", title: IDENTITY_COPY.title },
  { id: "run-settings", title: RUN_SETTINGS_COPY.title },
  { id: "kits", title: KITS_COPY.title },
  { id: "env", title: "Environment and secrets" },
  { id: "mcp", title: "MCP servers" },
  { id: "skills", title: "Skills" },
  { id: "browser", title: BROWSER_SETTING_COPY.title },
  { id: "docker", title: DOCKER_SETTING_COPY.title },
  { id: "permissions", title: CONFIG_COPY.permissionsTitle, nav: CONFIG_COPY.permissionsNav },
  { id: "persona", title: "Persona" },
  { id: "spawning", title: "Spawning" },
] as const;
export type SectionId = (typeof CONFIG_SECTIONS)[number]["id"];

export const isSectionId = (v: unknown): v is SectionId => CONFIG_SECTIONS.some((s) => s.id === v);

export type SectionMark = { dirty: boolean; error: boolean };
export type SectionMarks = Readonly<Record<SectionId, SectionMark>>;

/** The agent.yaml keys each section owns. */
const YAML_KEYS: Partial<Record<SectionId, readonly string[]>> = {
  "run-settings": ["runner", "image", "model", "effort", "warm_window_minutes", "credential"],
  browser: ["browser"],
  docker: ["docker"],
  kits: ["kits"],
  env: ["env", "secrets"],
  skills: ["skills"],
  permissions: ["permission_mode"],
  spawning: ["may_spawn"],
};
/** The sections a whole file belongs to, besides agent.yaml's keys. */
const FILE_SECTION: Partial<Record<AgentConfigFile, SectionId>> = {
  "mcp.json": "mcp",
  "settings.json": "permissions",
  "codex.toml": "permissions",
  "antigravity.json": "permissions",
  "persona.md": "persona",
};

/**
 * The section an issue (its file and the first segment of its path) shows under. An issue no key owns (a yaml syntax
 * error, an unknown key) falls back to its file's section, Run settings for agent.yaml.
 */
function issueSection(i: ProfileIssue): SectionId | undefined {
  if (i.file === "agent.yaml") {
    const key = i.path?.split(".")[0];
    return CONFIG_SECTIONS.find((s) => key && YAML_KEYS[s.id]?.includes(key))?.id ?? "run-settings";
  }
  return FILE_SECTION[i.file as AgentConfigFile];
}

/**
 * (Same inputs as the page's `dirty` and `errorFiles` in config-page.tsx: keep the three in step.)
 *
 * Which sections hold unsaved edits and which hold an error, from the page's one draft: the files as edited against
 * the files as saved (a yaml key by its value, a whole file by its text), the identity's changed fields and projects, and the
 * draft's error issues by the key or file they are on.
 */
export function sectionMarks(input: {
  files: Readonly<Record<AgentConfigFile, string>>;
  saved: Readonly<Record<AgentConfigFile, string>>;
  issues: readonly ProfileIssue[];
  identityChanged: readonly IdentityKey[];
  /** The agent's projects are in Identity. */
  projectsChanged?: boolean;
}): SectionMarks {
  const { files, saved, issues, identityChanged, projectsChanged } = input;
  const dirty = new Set<SectionId>();
  if (identityChanged.length > 0 || projectsChanged) dirty.add("identity");
  for (const f of AGENT_CONFIG_FILES) {
    const section = FILE_SECTION[f];
    if (section && files[f] !== saved[f]) dirty.add(section);
  }
  if (files["agent.yaml"] !== saved["agent.yaml"]) {
    const now = readYamlRecord(files["agent.yaml"]);
    const was = readYamlRecord(saved["agent.yaml"]);
    for (const s of CONFIG_SECTIONS) {
      const same = (k: string) =>
        canonicalJson(now?.[k] ?? null) === canonicalJson(was?.[k] ?? null);
      if (YAML_KEYS[s.id]?.some((k) => !same(k))) dirty.add(s.id);
    }
  }
  const errors = new Set<SectionId>();
  for (const i of issues) {
    const s = i.severity === "error" ? issueSection(i) : undefined;
    if (s) errors.add(s);
  }
  return Object.fromEntries(
    CONFIG_SECTIONS.map((s) => [s.id, { dirty: dirty.has(s.id), error: errors.has(s.id) }]),
  ) as SectionMarks;
}
