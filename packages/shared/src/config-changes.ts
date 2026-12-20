import type { Capabilities, Entry, EnvValue } from "./capabilities.ts";
import type { ConfigDoc } from "./config.ts";
import { canonicalJson } from "./config-merge.ts";

/**
 * Secret-safe change lines (spec §7.2). Values appear only for model, effort, image, permission mode, the Browser setting's on/off, the
 * credential's name, numbers, profile and secret names, and permission rules; env vars, MCP servers and unknown settings keys show a name and a kind.
 */

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);
const rec = (v: unknown): Rec => (isRec(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** One line only: a value with a newline would split a notice. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ");
const shown = (v: unknown): string =>
  typeof v === "string" || typeof v === "number"
    ? oneLine(String(v))
    : v === undefined
      ? "default"
      : "set";

const SCALARS: readonly (readonly [key: string, label: string, unit?: string])[] = [
  ["model", "model"],
  ["effort", "effort"],
  ["warm_window_minutes", "warm window", " min"],
  ["image", "image"],
  ["runner", "runner"],
  ["permission_mode", "permission mode"],
  ["credential", "credential"],
];

/** `withValue` lists show the item (a name or a rule); a trust note shows nothing. */
function listLines(
  a: unknown,
  b: unknown,
  label: string,
  opts: { value?: "plain" | "code" | "none"; prefix?: boolean } = {},
): string[] {
  const { value = "plain", prefix = false } = opts;
  const side = (v: unknown) => new Map(list(v).map((x) => [canonicalJson(x), x] as const));
  const before = side(a);
  const after = side(b);
  const render = (x: unknown): string => {
    if (value === "none" || typeof x !== "string") return "";
    return value === "code" ? ` \`${oneLine(x)}\`` : ` ${oneLine(x)}`;
  };
  const out: string[] = [];
  for (const [k, x] of after)
    if (!before.has(k))
      out.push(prefix ? `${label}: added${render(x)}` : `added ${label}${render(x)}`);
  for (const [k, x] of before)
    if (!after.has(k))
      out.push(prefix ? `${label}: removed${render(x)}` : `removed ${label}${render(x)}`);
  return out;
}

/** Names that differ between two records: only the name and the kind of change, never a value. */
function namedLines(a: Rec, b: Rec, label: string): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(b)) {
    if (!Object.hasOwn(a, k)) out.push(`${label} ${oneLine(k)} added`);
    else if (canonicalJson(a[k]) !== canonicalJson(v)) out.push(`${label} ${oneLine(k)} changed`);
  }
  for (const k of Object.keys(a))
    if (!Object.hasOwn(b, k)) out.push(`${label} ${oneLine(k)} removed`);
  return out;
}

/** Secret lines by env name: added, removed, or assigned another key. Neither the key nor its value is shown. */
function secretLines(a: Rec, b: Rec): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(b)) {
    if (!Object.hasOwn(a, k)) out.push(`added secret ${oneLine(k)}`);
    else if (canonicalJson(a[k]) !== canonicalJson(v))
      out.push(`secret ${oneLine(k)} now uses another key`);
  }
  for (const k of Object.keys(a))
    if (!Object.hasOwn(b, k)) out.push(`removed secret ${oneLine(k)}`);
  return out;
}

const withoutKeys = (r: Rec, keys: readonly string[]): Rec =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));

const PERMISSION_LISTS = ["allow", "deny"] as const;
const AUTO_LISTS = ["environment", "soft_deny", "hard_deny"] as const;

/** What the Library resolved a config's skills to (spec §8.1): name → ref. */
export interface Library {
  /** name → "host" | "folder" | "github:<sha>" | "missing" */
  skills: Record<string, string>;
}

/** An effective doc with what the Library resolved it to, and the persona: the unit `describeChanges` compares. */
export interface ConfigSnapshot {
  doc: ConfigDoc;
  library: Library;
  /** The agent's `persona.md` (null: absent); undefined when a side doesn't know it, which compares as unchanged. */
  persona?: string | null;
  /** What the layers (`default`, the kits, the agent's own) merged to; undefined on a side compares none. */
  capabilities?: Capabilities;
}

const MISSING = "missing";
const short = (sha: string): string => sha.slice(0, 7);
const SOURCE_LABEL: Record<string, string> = {
  host: "the host",
  folder: "a folder",
  github: "GitHub",
};
const kindOfRef = (ref: string): string => ref.split(":", 1)[0] ?? ref;

function skillLines(a: Record<string, string>, b: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [name, before] of Object.entries(a)) {
    const after = b[name];
    // Only names both sides resolved: a skill that is listed or dropped is the doc's line, and one that
    // can't be resolved fails its own start, so it is no reason to restart a running agent.
    if (after === undefined || after === before || before === MISSING || after === MISSING)
      continue;
    if (kindOfRef(before) !== kindOfRef(after)) {
      out.push(
        `skill ${oneLine(name)} now from ${SOURCE_LABEL[kindOfRef(after)] ?? "another source"}`,
      );
    } else if (after.startsWith("github:")) {
      out.push(
        `skill ${oneLine(name)} updated ${short(before.slice(7))} → ${short(after.slice(7))}`,
      );
    }
  }
  return out;
}

/** The line of the Browser setting turned off: the config restart that applies it removes the container (spec §4.6). */
export const BROWSER_TURNED_OFF = "browser: on → off";
/** The line of the Browser setting turned on: an `off` the last remove left reads sleeping again (spec §4.1). */
export const BROWSER_TURNED_ON = "browser: off → on";
/** The line of the Docker inside setting turned off. */
export const DOCKER_TURNED_OFF = "docker inside: on → off";
/** The line of the Docker inside setting turned on. */
export const DOCKER_TURNED_ON = "docker inside: off → on";

const RUNNER_LINE = /^runner: (.+) → (.+)$/;
/**
 * The runner names of a change list's runner line ("runner: this-machine-docker → gpu-box", the `runner` scalar's):
 * the move a pending restart applies (runners spec §6.6). "default" stands for a side that names none.
 */
export function runnerChangeOf(lines: readonly string[]): { from: string; to: string } | undefined {
  for (const line of lines) {
    const m = RUNNER_LINE.exec(line);
    if (m?.[1] && m[2]) return { from: m[1], to: m[2] };
  }
  return undefined;
}

/** A proxy line (added, removed, changed): the config restart that applies it sleeps the browser (spec §9). */
export const isBrowserProxyChange = (line: string): boolean => line.startsWith("browser proxy ");

/** The Browser setting (spec §9): on/off by value; the proxy by kind only, so no host, username or secret name shows. */
function browserLines(a: Rec, b: Rec): string[] {
  const out: string[] = [];
  const onOff = (r: Rec) => (r.enabled === true ? "on" : "off");
  if (onOff(a) !== onOff(b)) out.push(`browser: ${onOff(a)} → ${onOff(b)}`);
  const pa = a.proxy;
  const pb = b.proxy;
  if (pa === undefined && pb !== undefined) out.push("browser proxy added");
  else if (pa !== undefined && pb === undefined) out.push("browser proxy removed");
  else if (canonicalJson(pa) !== canonicalJson(pb)) out.push("browser proxy changed");
  return out;
}

/** The Docker inside setting on/off by value: only the switch shows, never the data folder or the request. */
function dockerLines(a: Rec, b: Rec): string[] {
  const on = (r: Rec) => r.enabled === true;
  if (on(a) === on(b)) return [];
  return [on(b) ? DOCKER_TURNED_ON : DOCKER_TURNED_OFF];
}

/**
 * The doc-only part of `describeChanges`: what two merged docs differ in. The web's pre-save summary uses it, since
 * the browser has no Library. One line per change, sorted.
 */
export function describeDocChanges(a: ConfigDoc, b: ConfigDoc): string[] {
  const out: string[] = [];
  const ta = rec(a.yaml);
  const tb = rec(b.yaml);

  for (const [key, label, unit = ""] of SCALARS)
    if (canonicalJson(ta[key]) !== canonicalJson(tb[key]))
      out.push(`${label}: ${shown(ta[key])} → ${shown(tb[key])}${unit}`);

  out.push(...browserLines(rec(ta.browser), rec(tb.browser)));
  out.push(...dockerLines(rec(ta.docker), rec(tb.docker)));
  out.push(...listLines(ta.skills, tb.skills, "skill"));
  out.push(...secretLines(rec(ta.secrets), rec(tb.secrets)));
  out.push(...listLines(ta.may_spawn, tb.may_spawn, "may spawn", { prefix: true }));

  const sa = rec(a.settings);
  const sb = rec(b.settings);
  const pa = rec(sa.permissions);
  const pb = rec(sb.permissions);
  out.push(...listLines(pa.allow, pb.allow, "allow rule", { value: "code" }));
  out.push(...listLines(pa.deny, pb.deny, "deny rule", { value: "code" }));
  const ma = rec(sa.autoMode);
  const mb = rec(sb.autoMode);
  out.push(...listLines(ma.environment, mb.environment, "trust note", { value: "none" }));
  out.push(...listLines(ma.soft_deny, mb.soft_deny, "deny rule", { value: "code" }));
  out.push(...listLines(ma.hard_deny, mb.hard_deny, "deny rule", { value: "code" }));

  out.push(...namedLines(rec(ta.env), rec(tb.env), "env"));
  out.push(...namedLines(rec(a.mcp?.mcpServers), rec(b.mcp?.mcpServers), "MCP server"));

  // Every other settings key, and what is left of `permissions` and `autoMode` after their lists above.
  const rest = (s: Rec, p: Rec, m: Rec): Rec => ({
    ...withoutKeys(s, ["permissions", "autoMode"]),
    permissions: withoutKeys(p, PERMISSION_LISTS),
    autoMode: withoutKeys(m, AUTO_LISTS),
  });
  const ra = rest(sa, pa, ma);
  const rb = rest(sb, pb, mb);
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of keys) {
    const empty = (v: unknown) => isRec(v) && Object.keys(v).length === 0;
    const va = empty(ra[k]) ? undefined : ra[k];
    const vb = empty(rb[k]) ? undefined : rb[k];
    if (canonicalJson(va) !== canonicalJson(vb)) out.push(`settings key ${oneLine(k)} changed`);
  }

  return out.sort();
}

/**
 * The lines of one capability kind, in the doc lines' wording: keys only, never a value (a secret's key included).
 * A key the agent's own layer wins on either side is left out: the doc's lines name that change.
 */
function capabilityLines<V>(
  a: Entry<V>[],
  b: Entry<V>[],
  line: (key: string, x: V | undefined, y: V | undefined) => string | undefined,
): string[] {
  const before = new Map(a.map((e) => [e.key, e]));
  const after = new Map(b.map((e) => [e.key, e]));
  const out: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const x = before.get(key);
    const y = after.get(key);
    if (x?.source.kind === "own" || y?.source.kind === "own") continue;
    if (x && y && canonicalJson(x.value) === canonicalJson(y.value)) continue;
    const l = line(oneLine(key), x?.value, y?.value);
    if (l) out.push(l);
  }
  return out;
}

const envLine = (k: string, x: EnvValue | undefined, y: EnvValue | undefined) => {
  if (!x) return y?.kind === "secret" ? `added secret ${k}` : `env ${k} added`;
  if (!y) return x.kind === "secret" ? `removed secret ${k}` : `env ${k} removed`;
  return x.kind === "secret" && y.kind === "secret"
    ? `secret ${k} now uses another key`
    : `env ${k} changed`;
};
const namedLine = (label: string) => (k: string, x: unknown, y: unknown) =>
  `${label} ${k} ${x === undefined ? "added" : y === undefined ? "removed" : "changed"}`;
const listLine = (label: string) => (k: string, x: unknown, y: unknown) =>
  x === undefined
    ? `added ${label} ${k}`
    : y === undefined
      ? `removed ${label} ${k}`
      : `${label} ${k} now from another source`;

/**
 * What the kits change of what a running agent gets (spec §7.2): env and secret names, MCP servers and skills whose
 * winning value isn't the agent's own on either side. A change of winning source alone is no line.
 */
function capabilityChangeLines(a: Capabilities, b: Capabilities): string[] {
  return [
    ...capabilityLines(a.env, b.env, envLine),
    ...capabilityLines(a.mcpServers, b.mcpServers, namedLine("MCP server")),
    ...capabilityLines(a.skills, b.skills, listLine("skill")),
  ];
}

/**
 * One line per change between two effective configs, sorted (spec §8.2): the doc's lines, what the Library
 * resolved differently (a skill update), a persona change and what the kits changed (when both sides carry
 * capabilities). `[]` when nothing a running agent sees changed.
 */
export function describeChanges(a: ConfigSnapshot, b: ConfigSnapshot): string[] {
  const persona =
    a.persona !== undefined && b.persona !== undefined && a.persona !== b.persona
      ? ["persona changed"]
      : [];
  return [
    ...describeDocChanges(a.doc, b.doc),
    ...skillLines(a.library.skills, b.library.skills),
    ...persona,
    ...(a.capabilities && b.capabilities
      ? capabilityChangeLines(a.capabilities, b.capabilities)
      : []),
  ].sort();
}

/** The settings whose lines read "<label>: <from> → <to>", by that "<label>:" key, with the unit the new value carries. */
const ARROW_UNITS = new Map<string, string>([
  ...SCALARS.map(([, label, unit = ""]) => [`${label}:`, unit] as const),
  ["browser:", ""],
  ["docker inside:", ""],
]);

/**
 * A known setting's arrow line, split at its one " → ": `key` names the setting ("model:" or "skill x updated"). Any
 * other line, or one whose value holds an arrow, is undefined, so it is never composed.
 */
function arrowOf(line: string): { key: string; from: string; to: string } | undefined {
  const parts = line.split(" → ");
  if (parts.length !== 2) return undefined;
  const [left = "", to = ""] = parts;
  const skill = /^(skill .+ updated) (\S+)$/.exec(left);
  if (skill && /^\S+$/.test(to)) return { key: skill[1] ?? "", from: skill[2] ?? "", to };
  const colon = left.indexOf(": ");
  const key = colon >= 0 ? left.slice(0, colon + 1) : "";
  if (!ARROW_UNITS.has(key)) return undefined;
  return { key, from: left.slice(colon + 2), to };
}

/** A value as written, without the unit its setting puts after a new value (" min"), so a change back compares. */
const withoutUnit = (key: string, v: string): string => {
  const unit = ARROW_UNITS.get(key);
  return unit && v.endsWith(unit) ? v.slice(0, -unit.length) : v;
};

/**
 * For a removal line, the addition it undoes and whether a line is about the same thing ("env K changed" between
 * "env K added" and "env K removed"). Undefined for any other line, and for lines that name no single thing: a trust
 * note names no note, and "deny rule" labels three lists.
 */
function undoing(line: string): { addition: string; about: (l: string) => boolean } | undefined {
  if (/^removed (trust note|deny rule)\b/.test(line)) return undefined;
  let m = /^removed (.+)$/.exec(line);
  if (m) {
    const what = m[1] ?? "";
    // "removed secret K" ↔ "secret K now uses another key"; "removed skill x" ↔ "skill x now from …", "… updated …".
    return { addition: `added ${what}`, about: (l) => l.startsWith(`${what} `) };
  }
  m = /^(.+): removed(.*)$/.exec(line);
  if (m) return { addition: `${m[1]}: added${m[2]}`, about: () => false };
  m = /^(.+) removed$/.exec(line);
  if (m) {
    const what = m[1] ?? "";
    return { addition: `${what} added`, about: (l) => l === `${what} changed` };
  }
  return undefined;
}

/**
 * The change lines of a pending notice and a newer one, merged into their net change (#360), sorted, each once. Two
 * changes of one value compose ("a → b" then "b → c" is "a → c") and drop when they land back where they started; an
 * addition followed by its removal drops. A removal followed by an addition stays, since what came back may differ.
 */
export function mergeChangeLines(
  pending: readonly string[],
  incoming: readonly string[],
): string[] {
  let out = [...pending];
  for (const line of incoming) {
    const arrow = arrowOf(line);
    if (arrow) {
      const i = out.findIndex((l) => arrowOf(l)?.key === arrow.key);
      const before = i >= 0 ? arrowOf(out[i] ?? "") : undefined;
      if (before) {
        out.splice(i, 1);
        if (withoutUnit(arrow.key, arrow.to) !== withoutUnit(arrow.key, before.from))
          out.push(`${arrow.key} ${before.from} → ${arrow.to}`);
        continue;
      }
    }
    const undo = undoing(line);
    if (undo && out.includes(undo.addition)) {
      out = out.filter((l) => l !== undo.addition && !undo.about(l));
      continue;
    }
    out.push(line);
  }
  return [...new Set(out)].sort();
}

type Kind = { test: RegExp; label: string; plural?: string };
/** Collections show a count ("2 rules"); scalars show only their name. */
const KINDS: readonly Kind[] = [
  { test: /^(added|removed) skill /, label: "skill", plural: "skills" },
  { test: /^skill \S+ (updated|now from) /, label: "skill", plural: "skills" },
  {
    test: /^(added|removed) secret |^secret .* now uses another key$/,
    label: "secret",
    plural: "secrets",
  },
  { test: /^(added|removed) (allow|deny) rule/, label: "rule", plural: "rules" },
  { test: /^(added|removed) trust note/, label: "trust note", plural: "trust notes" },
  { test: /^(added|removed) bundled skill /, label: "bundled skill", plural: "bundled skills" },
  { test: /^may spawn: /, label: "may spawn" },
  { test: /^persona changed$/, label: "persona" },
  { test: /^env /, label: "env var", plural: "env vars" },
  { test: /^MCP server /, label: "MCP server", plural: "MCP servers" },
  { test: /^settings key /, label: "settings key", plural: "settings keys" },
  { test: /^browser proxy /, label: "browser proxy" },
  { test: /^docker inside: /, label: "docker inside" },
];

/** The pending-restart line a credential replace adds: the agent restarts to run on the new value. */
export const CREDENTIAL_CHANGED = "credential changed";

const kindOf = (line: string): string =>
  KINDS.find((k) => k.test.test(line))?.label ?? line.split(": ", 1)[0] ?? line;

/** "model, 1 skill, 2 rules and 3 more": at most three kinds, in line order, then the count of the rest. */
export function summarizeChanges(lines: string[]): string {
  const counts = new Map<string, number>();
  for (const l of lines) counts.set(kindOf(l), (counts.get(kindOf(l)) ?? 0) + 1);
  const parts = [...counts].map(([label, n]) => {
    const kind = KINDS.find((k) => k.label === label);
    return kind?.plural ? `${n} ${n === 1 ? label : kind.plural}` : label;
  });
  const shownParts = parts.slice(0, 3).join(", ");
  const more = parts.length - 3;
  return more > 0 ? `${shownParts} and ${more} more` : shownParts;
}
