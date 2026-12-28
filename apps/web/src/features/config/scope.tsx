import type { ProfileIssue } from "@brownie/shared";
import {
  browserProxySchema,
  canonicalJson,
  imageRefSchema,
  modelSchema,
  parseProxyServer,
  profileDescriptionSchema,
} from "@brownie/shared";
import { createContext, type ReactNode, use, useCallback, useMemo, useRef } from "react";
import { type FieldErrors, useFieldErrors } from "@/components/forms/use-field-errors";
import type { RowNote } from "./config-list";
import { CONFIG_FIELDS, type ConfigField, FIELD_PATHS, fieldForPath } from "./fields";
import type { IdentityDraft } from "./identity";
import { CONFIG_COPY, CONFIG_FIELD_MSG } from "./messages";
import { isRec, readAt, readNumber, readString, setAt } from "./tolerant";
import { readTomlRecord, writeTomlRecord } from "./toml-record";
import type { ConfigDraft, ProjectsDraft } from "./use-config-draft";
import { readYamlRecord } from "./yaml-record";

/** Where "Show in Raw" goes: a file, and a path or line in it. */
export type RawTarget = { file?: ProfileIssue["file"]; path?: string; line?: number };

/** `host`: the agent runs, or will run with this draft, on a Host runner. */
export type ProjectsField = ProjectsDraft & { host: boolean };

export type ConfigFormProps = ConfigDraft & {
  /** A read-only page (a spawned or archived agent): every field shows its value as text (DA7), with no input. */
  readOnly?: boolean;
  /** Why the fields cannot be used yet: they are read-only and their help says so. */
  disabledReason?: string;
  /** Replaces the form's section layout (a grid with 2rem between sections), for a scope around a few fields. */
  className?: string;
  onShowRaw?: (at: RawTarget) => void;
  /** The label of the form's own group in every capability list: "This agent", or "This kit" in a kit's form. */
  ownGroup?: string;
  /** The profile or kit this form edits (absent for an agent): where its bundled skills open. */
  scopeRef?: { kind: "profile" | "kit"; name: string };
  /** An agent's identity, edited beside its files under the same draft (spec §13.3a); absent in a profile or kit form. */
  identity?: IdentityDraft | undefined;
  /** An agent's projects, edited in Identity; absent in a profile or kit form and for an archived agent. */
  projects?: ProjectsField | undefined;
  /** The fields a profile's form renders that its profile.yaml issues (rooted at `profile.`) land on. Any other
   *  profile.yaml issue is not owned: it stays in the issues block, where a refused save shows its reason. */
  profileFields?: ReadonlySet<ConfigField>;
};

/** A field's own issue, and the notes on its items (the path under the field: a list index, or an entry name and below), with their severity. */
type FieldIssues = { error?: string; warning?: string; items: Map<string, RowNote> };

/**
 * The config files as one tolerant doc for the fields: agent.yaml's mapping, settings.json, mcp.json, codex.toml and
 * antigravity.json parsed. A file that doesn't parse reads as undefined (its fields read nothing; Raw is where it gets
 * fixed).
 */
export type ConfigDocView = {
  yaml: unknown;
  settings: unknown;
  mcp: unknown;
  codex: unknown;
  antigravity: unknown;
};
type DocPart = keyof ConfigDocView;

export type ConfigScope = {
  state: ConfigDraft["state"] & {
    doc: ConfigDocView;
    /** agent.yaml as saved (the draft's own while the draft doesn't say): a pending change is judged against it. */
    savedYaml: Record<string, unknown> | undefined;
    /** Issues grouped by the field their file and path belong to. */
    byField: ReadonlyMap<ConfigField, FieldIssues>;
  };
  actions: ConfigDraft["actions"] & {
    /** Sets the value at a doc path (`yaml.model`, `settings.permissions.allow`, `mcp.mcpServers.gh`) in its file. */
    update: (path: readonly string[], next: (prev: unknown) => unknown) => void;
  };
  meta: ConfigDraft["meta"] & {
    readOnly: boolean;
    /** The page is read-only (not just a disabled reason): fields render `StaticValue`, never a disabled control. */
    asText: boolean;
    disabledReason?: string | undefined;
    fieldErrors: FieldErrors<ConfigField>;
    onShowRaw?: ((at: RawTarget) => void) | undefined;
    ownGroup: string;
    /** The skill-page group of this form's own bundled skills (`profile:dev`, `kit:k1`); undefined for an agent. */
    bundledGroup: string | undefined;
  };
  /** The agent's identity slice; undefined in a profile's or a kit's form. */
  identity: IdentityDraft | undefined;
  /** The agent's projects; undefined in a profile's or a kit's form and for an archived agent. */
  projects: ProjectsField | undefined;
};

const Scope = createContext<ConfigScope | null>(null);

export function useConfigScope(): ConfigScope {
  const s = use(Scope);
  if (!s) throw new Error("useConfigScope outside ConfigFormScope");
  return s;
}

const JSON_FILE = {
  settings: "settings.json",
  mcp: "mcp.json",
  antigravity: "antigravity.json",
} as const;
/** The doc part an issue's file is read into. */
const PART_OF: Partial<Record<ProfileIssue["file"], DocPart>> = {
  "agent.yaml": "yaml",
  "profile.yaml": "yaml",
  "kit.yaml": "yaml",
  "settings.json": "settings",
  "mcp.json": "mcp",
  "codex.toml": "codex",
  "antigravity.json": "antigravity",
};

/** The field an issue lands on (by its file and path) and the item under it; null when no field owns it. A
 *  profile.yaml issue's path starts at `profile.` (the server's validator roots it there): it lands on the field the
 *  same path names in the yaml part, but only one the form renders (`profileFields`); the rest are unowned. */
export function issueOwner(
  i: ProfileIssue,
  profileFields?: ReadonlySet<ConfigField>,
): ReturnType<typeof fieldForPath> {
  const part = PART_OF[i.file];
  if (!part || !i.path) return null;
  if (i.file !== "profile.yaml") return fieldForPath(`${part}.${i.path}`);
  if (!profileFields || !i.path.startsWith("profile.")) return null;
  const hit = fieldForPath(`${part}.${i.path.slice("profile.".length)}`);
  return hit && profileFields.has(hit.field) ? hit : null;
}

const readValue = (root: unknown, path: readonly string[]): unknown => {
  const at = readAt(root, path);
  return at.ok ? at.value : undefined;
};

/** A JSON file's value, `{}` for an empty file, undefined when it doesn't parse. */
function readJson(text: string): unknown {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
const serialize = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
/** mcp.json keeps `mcpServers` even when emptied. */
const keepMcpServers = (p: readonly string[]) => p.length === 1 && p[0] === "mcpServers";
const keepNothing = () => false;

/** Sets a path in a JSON file's text; text that doesn't parse as an object is left as is, and so is an unchanged value. */
function writeJsonAt(
  text: string,
  path: readonly string[],
  next: (prev: unknown) => unknown,
  keep: (p: readonly string[]) => boolean,
): string {
  const v = readJson(text);
  if (!isRec(v)) return text;
  const at = readAt(v, path);
  const out = setAt(v, path, next(at.ok ? at.value : undefined), keep);
  return canonicalJson(out) === canonicalJson(v) ? text : serialize(out);
}

const NUMBER_RANGE = {
  warmWindow: { min: 1, max: 1440, message: CONFIG_FIELD_MSG.warmWindowRange },
} as const;

function numberCheck(value: unknown, f: keyof typeof NUMBER_RANGE): string | undefined {
  const r = readNumber(readAt(value, FIELD_PATHS[f]));
  if (!r.ok || r.value === undefined) return undefined;
  const { min, max, message } = NUMBER_RANGE[f];
  return Number.isInteger(r.value) && r.value >= min && r.value <= max ? undefined : message;
}

function modelCheck(value: unknown): string | undefined {
  const r = readString(readAt(value, FIELD_PATHS.model));
  if (!r.ok || r.value === undefined) return undefined;
  const p = modelSchema.safeParse(r.value);
  return p.success ? undefined : p.error.issues[0]?.message;
}

/** The image field's client check: a Docker reference, or empty (the server's default image). */
function imageCheck(value: unknown): string | undefined {
  const r = readString(readAt(value, FIELD_PATHS.image));
  if (!r.ok || r.value === undefined || r.value === "") return undefined;
  const p = imageRefSchema.safeParse(r.value);
  return p.success ? undefined : p.error.issues[0]?.message;
}

/** The proxy server's one rule at a time (browser spec §8.7): the shared parser's message, or none while empty. */
function proxyServerCheck(value: unknown): string | undefined {
  const r = readString(readAt(value, FIELD_PATHS.proxyServer));
  if (!r.ok || r.value === undefined || r.value === "") return undefined;
  const p = parseProxyServer(r.value);
  return p.ok ? undefined : p.message;
}

/** The proxy username's rule: the shared schema's message for it (no @, :, quotes or spaces; 255 at most). */
function proxyUsernameCheck(value: unknown): string | undefined {
  const r = readString(readAt(value, FIELD_PATHS.proxyUsername));
  if (!r.ok || r.value === undefined || r.value === "") return undefined;
  const p = browserProxySchema.safeParse({
    server: "http://proxy.test:1",
    username: r.value,
    password: "x",
  });
  return p.success ? undefined : p.error.issues.find((i) => i.path[0] === "username")?.message;
}

/** A profile's description (spec §13.5): required, one line, 200 characters at most. A pasted line break is kept in the
 *  draft (the input can't show it), so it is refused here rather than silently joined. */
function descriptionCheck(value: unknown): string | undefined {
  const r = readString(readAt(value, FIELD_PATHS.description));
  if (!r.ok) return undefined;
  const p = profileDescriptionSchema.safeParse(r.value);
  return p.success ? undefined : p.error.issues[0]?.message;
}

/**
 * The form's one provider (spec §13.3): it takes the draft's `{ state, actions, meta }` and is the only place that knows
 * the draft is files. Sections read the files as one doc, write doc paths with `update` (or `setYaml` / `setFile`), and
 * get issues grouped by field once per change (L2) and the field errors (L4).
 */
export function ConfigFormScope({
  state,
  actions,
  meta,
  readOnly = false,
  disabledReason,
  className = "grid min-w-0 gap-8",
  onShowRaw,
  ownGroup = CONFIG_COPY.thisAgent,
  scopeRef,
  identity,
  projects,
  profileFields,
  children,
}: ConfigFormProps & { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const { files, issues } = state;
  const yamlText = files["agent.yaml"];
  const settingsText = files["settings.json"];
  const mcpText = files["mcp.json"];
  const codexText = files["codex.toml"];
  const antigravityText = files["antigravity.json"];
  // Parsed per file, so a keystroke in one file never re-parses the others.
  const yaml = useMemo(() => readYamlRecord(yamlText) ?? undefined, [yamlText]);
  const settings = useMemo(() => readJson(settingsText), [settingsText]);
  const mcp = useMemo(() => readJson(mcpText), [mcpText]);
  const codex = useMemo(() => readTomlRecord(codexText) ?? undefined, [codexText]);
  const antigravity = useMemo(() => readJson(antigravityText), [antigravityText]);
  const doc = useMemo(
    () => ({ yaml, settings, mcp, codex, antigravity }),
    [yaml, settings, mcp, codex, antigravity],
  );
  const savedYamlText = state.saved?.["agent.yaml"] ?? yamlText;
  const savedYaml = useMemo(() => readYamlRecord(savedYamlText) ?? undefined, [savedYamlText]);

  const fieldErrors = useFieldErrors<ConfigField>({
    form: root,
    checks: {
      model: () => modelCheck(doc),
      warmWindow: () => numberCheck(doc, "warmWindow"),
      image: () => imageCheck(doc),
      description: () => descriptionCheck(doc),
      proxyServer: () => proxyServerCheck(doc),
      proxyUsername: () => proxyUsernameCheck(doc),
    },
    fields: CONFIG_FIELDS,
  });

  const { setYaml, setFile } = actions;
  const update = useCallback(
    (path: readonly string[], next: (prev: unknown) => unknown) => {
      const [part, ...rest] = path;
      if (rest.length === 0) return;
      if (part === "yaml")
        setYaml((prev) => {
          const at = readAt(prev, rest);
          return setAt(prev, rest, next(at.ok ? at.value : undefined));
        });
      else if (part === "codex")
        setFile("codex.toml", (text) =>
          writeTomlRecord(text, (prev) => setAt(prev, rest, next(readValue(prev, rest)))),
        );
      else if (part === "settings" || part === "mcp" || part === "antigravity")
        setFile(JSON_FILE[part], (text) =>
          writeJsonAt(text, rest, next, part === "mcp" ? keepMcpServers : keepNothing),
        );
    },
    [setYaml, setFile],
  );

  // Issues change on a save or a refetch, not a keystroke: group them once per change.
  const byField = useMemo(() => {
    const m = new Map<ConfigField, FieldIssues>();
    for (const i of issues) {
      const hit = issueOwner(i, profileFields);
      if (!hit) continue;
      const e = m.get(hit.field) ?? { items: new Map<string, RowNote>() };
      if (hit.item !== undefined) {
        // The first issue per item wins, except that an error replaces a warning.
        const had = e.items.get(hit.item);
        if (!had || (had.severity === "warning" && i.severity === "error"))
          e.items.set(hit.item, { message: i.message, severity: i.severity });
      } else if (i.severity === "error") e.error ??= i.message;
      else e.warning ??= i.message;
      m.set(hit.field, e);
    }
    return m;
  }, [issues, profileFields]);

  const scope: ConfigScope = {
    state: { ...state, doc, savedYaml, byField },
    actions: { ...actions, update },
    meta: {
      ...meta,
      readOnly: readOnly || disabledReason !== undefined,
      asText: readOnly,
      disabledReason,
      fieldErrors,
      onShowRaw,
      ownGroup,
      bundledGroup: scopeRef && `${scopeRef.kind}:${scopeRef.name}`,
    },
    identity,
    projects,
  };
  return (
    <Scope value={scope}>
      <div ref={root} className={className}>
        {children}
      </div>
    </Scope>
  );
}

/**
 * The same scope with every field read-only, as text (`StaticValue`), never a disabled control: a Chief of Staff's
 * built-in sections and rows (CoS spec §8).
 */
export function ReadOnlyScope({ children }: { children: ReactNode }) {
  const s = useConfigScope();
  return (
    <Scope value={{ ...s, meta: { ...s.meta, readOnly: true, asText: true } }}>{children}</Scope>
  );
}

/** A field's note: a client check first, then a server issue. */
export function useFieldNote(field: ConfigField): { error?: string; warning?: string } {
  const s = useConfigScope();
  const issue = s.state.byField.get(field);
  return {
    error: s.meta.fieldErrors.errors[field] ?? issue?.error,
    warning: issue?.warning,
  };
}
