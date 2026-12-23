import { z } from "zod";
import { isHostPathShape } from "./host.ts";
import { MSG } from "./messages.ts";
import { hostSkillSchema } from "./names.ts";

const hasControl = (s: string): boolean =>
  [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** `owner/repo` or `https://github.com/owner/repo[.git]`, with no userinfo, query or fragment. */
const REPO_FORM =
  /^(?:https:\/\/github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

/** Normalises a GitHub repo to lower-case `owner` and `repo`, or returns null when the input isn't one. */
export function normalizeRepo(input: string): { owner: string; repo: string } | null {
  const m = REPO_FORM.exec(input);
  if (!m) return null;
  const repo = (m[2] ?? "").replace(/\.git$/, "").toLowerCase();
  if (repo === "" || repo === "." || repo === "..") return null;
  return { owner: (m[1] ?? "").toLowerCase(), repo };
}

/**
 * A repo subpath: "" is the repo root. Returns the path without a trailing slash, or null for a path
 * that is absolute or has an empty, `.` or `..` segment, a backslash or a control character.
 */
export function normalizeSubpath(input: string): string | null {
  if (input === "") return "";
  if (input.startsWith("/") || input.includes("\\") || hasControl(input)) return null;
  const trimmed = input.endsWith("/") ? input.slice(0, -1) : input;
  if (trimmed.split("/").some((p) => p === "" || p === "." || p === "..")) return null;
  return trimmed;
}

/** git's `check-ref-format` rules for a branch name, in TypeScript. */
export function checkBranchName(b: string): boolean {
  if (b === "" || b === "@" || b.startsWith("-") || b.includes("..") || b.includes("@{"))
    return false;
  if (hasControl(b) || /[ ~^:?*[\\]/.test(b)) return false;
  if (b.startsWith("/") || b.endsWith("/") || b.includes("//") || b.endsWith(".")) return false;
  return b.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Cuts text to at most `max` graphemes, counting the trailing "…", on grapheme boundaries. Short
 * text comes back unchanged.
 */
export function cutGraphemes(s: string, max: number): string {
  const parts = [...graphemes.segment(s)].map((p) => p.segment);
  if (parts.length <= max) return s;
  return max <= 0 ? "" : `${parts.slice(0, max - 1).join("")}…`;
}

/** A row's state, by the spec §10.2 precedence (the first one is the winner). Each has a word and an icon. */
export const ROW_STATE_ORDER = [
  "adding",
  "checking",
  "missing",
  "unusable",
  "check_failed",
  "update",
  "hidden",
] as const;

export type RowState = (typeof ROW_STATE_ORDER)[number];

/** The one state a row shows when it holds several (spec §10.2). */
export function rowStateOf(states: readonly RowState[]): RowState | undefined {
  return ROW_STATE_ORDER.find((s) => states.includes(s));
}

// Request bodies (spec §9.2). Field messages are the server's short forms (spec §10.4).

const folderPath = z.string().refine(isHostPathShape, MSG.hostPathStart);
const repoField = z.string().refine((r) => normalizeRepo(r) !== null, MSG.repoFormat);
const subpathField = z.string().refine((p) => normalizeSubpath(p) !== null, MSG.subpathNotFolder);
const branchField = z.string().refine(checkBranchName, MSG.branchMissing);
const skillNames = z.array(hostSkillSchema).min(1);

/** `POST /api/library/sources/preview`. */
export const skillSourcePreviewBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("folder"), path: folderPath }),
  z.object({
    kind: z.literal("github"),
    repo: repoField,
    subpath: subpathField.optional(),
    branch: branchField.optional(),
  }),
]);

/** `POST /api/library/sources`: a folder source, or a GitHub source from an earlier preview. */
export const skillSourceAddBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("folder"), path: folderPath, skills: skillNames }),
  z.object({ kind: z.literal("github"), previewId: z.string().min(1), skills: skillNames }),
]);

// Responses (spec §9.1).

export const skillStateSchema = z.enum(["ok", "missing", "hidden", "unusable"]);

export const usedBySchema = z.object({
  /** The kits whose kit.yaml lists it. */
  kits: z.number().int().nonnegative(),
  profiles: z.number().int().nonnegative(),
  agents: z.number().int().nonnegative(),
});

export const skillRowSchema = z.object({
  name: z.string(),
  description: z.string(),
  state: skillStateSchema,
  stateDetail: z.string().optional(),
  /** A GitHub skill whose cache holds no code yet: the page offers Fetch again. */
  fetchAgain: z.boolean().optional(),
  usedBy: usedBySchema,
});

/** A source group's summary: what the source is, its pin and how many skills it holds. */
export const sourceSummarySchema = z.object({
  id: z.string(),
  kind: z.enum(["folder", "github"]),
  path: z.string().nullable(),
  repo: z.string().nullable(),
  subpath: z.string().nullable(),
  branch: z.string().nullable(),
  pin: z.string().nullable(),
  state: z.enum(["adding", "ready"]),
  skillCount: z.number().int().nonnegative(),
  /** When a GitHub add started (ISO), while the source is "adding"; null otherwise. */
  since: z.string().nullable(),
  /** A check is queued or running; `since` is when it was queued (ISO). In memory on the server. */
  checking: z.object({ since: z.string() }).nullable(),
  /** The last check found a newer commit. */
  update: z.boolean(),
  /** The last check couldn't reach the source. */
  checkFailed: z.boolean(),
  /**
   * GitHub: the subpath is itself the one skill (its SKILL.md is at the subpath), so a skill's folder in the repo is the
   * subpath rather than `<subpath>/<skill>`. Null for a folder source, or before the pin is installed.
   */
  oneSkill: z.boolean().nullable(),
});

/**
 * One group of `GET /api/library/skills`. `group` is the URL form: `host`, `source:<id>`, `profile:<name>`,
 * `kit:<name>`, `unknown`.
 */
export const skillGroupSchema = z.discriminatedUnion("kind", [
  z.object({ group: z.string(), kind: z.literal("host"), skills: z.array(skillRowSchema) }),
  z.object({
    group: z.string(),
    kind: z.literal("source"),
    source: sourceSummarySchema,
    skills: z.array(skillRowSchema),
  }),
  z.object({
    group: z.string(),
    kind: z.literal("profile"),
    profile: z.string(),
    skills: z.array(skillRowSchema),
  }),
  z.object({
    group: z.string(),
    kind: z.literal("kit"),
    kit: z.string(),
    skills: z.array(skillRowSchema),
  }),
  z.object({ group: z.string(), kind: z.literal("unknown"), skills: z.array(skillRowSchema) }),
]);

export const skillGroupsResponseSchema = z.object({
  /** The host Claude folder (`BROWNIE_HOST_CLAUDE_DIR`), not its `skills` folder: the page appends `/skills`. */
  hostDir: z.string(),
  groups: z.array(skillGroupSchema),
});

export type SkillGroupsResponse = z.infer<typeof skillGroupsResponseSchema>;

/** One command hook a skill's frontmatter declares: `matcher` is "" when it has none. */
const hookDeclSchema = z.object({ event: z.string(), matcher: z.string(), command: z.string() });

/** Who lists a skill: agents (by ref and handle), profiles and kits, each sorted. */
export const skillUsersSchema = z.object({
  agents: z.array(z.object({ ref: z.string(), handle: z.string() })),
  profiles: z.array(z.string()),
  kits: z.array(z.string()),
});

/** `GET /api/library/skills/:group/:name`: one skill, its hooks, users, frontmatter and file counts (SKILL.md and the files come from the browser's routes). */
export const skillDetailSchema = skillRowSchema.extend({
  group: z.string(),
  /** The command hooks its frontmatter declares (spec R12). */
  hooks: z.array(hookDeclSchema),
  users: skillUsersSchema,
  /** SKILL.md's top-level frontmatter keys, in file order. */
  frontmatter: z.array(z.object({ key: z.string(), value: z.string() })),
  /** SKILL.md has a `---` block that doesn't parse to a map. */
  frontmatterError: z.string().nullable(),
  /** Files shown in the browser and files counted; both 0 when the skill can't be read. */
  files: z.object({ shown: z.number().int(), total: z.number().int() }),
});

/** The query of a skill's `list`, `file` and `raw` routes: a path inside the skill ("" is its folder). */
export const skillPathQuerySchema = z.object({
  path: z.string().default(""),
  download: z.string().optional(),
});

/** A source, its picked skills, update info, check error and users (a count each of profiles and agents). */
export const sourceDetailSchema = z.object({
  id: z.string(),
  kind: z.enum(["folder", "github"]),
  path: z.string().nullable(),
  repo: z.string().nullable(),
  subpath: z.string().nullable(),
  branch: z.string().nullable(),
  pin: z.string().nullable(),
  committedAt: z.string().nullable(),
  subject: z.string().nullable(),
  state: z.enum(["adding", "ready"]),
  skills: z.array(z.string()),
  updateCommit: z.string().nullable(),
  updateAt: z.string().nullable(),
  updateSubject: z.string().nullable(),
  checkedAt: z.string().nullable(),
  checkError: z.string().nullable(),
  usedBy: usedBySchema,
});

/** A skill a preview or Find more skills found, and why it can't be picked (spec §9.2). */
export const foundSkillSchema = z.object({
  name: z.string(),
  description: z.string(),
  pickable: z.boolean(),
  reason: z.enum(["taken", "unusable", "link"]).optional(),
  /** With reason "taken": "Host" or the source's label. */
  takenBy: z.string().optional(),
  /** With reason "unusable". */
  detail: z.string().optional(),
});

/** `POST /api/library/sources/preview` and `POST …/:id/find`. */
export const sourcePreviewSchema = z.object({
  previewId: z.string().optional(),
  commit: z.string().optional(),
  committedAt: z.string().optional(),
  subject: z.string().optional(),
  branch: z.string().optional(),
  found: z.array(foundSkillSchema),
});

export const skillNamesBodySchema = z.object({ skills: skillNames });

/** `POST …/:id/update`: the commit the last check found. */
export const sourceUpdateBodySchema = z.object({ commit: z.string().min(1) });

/** `DELETE /api/library/sources/:id`: the Undo window's end (ISO). */
export const sourceRemovedSchema = z.object({ undoUntil: z.string() });

/** The update view of a source whose check found a newer commit (spec §6.3): what moving a GitHub source to the commit its check found would change. */
export const sourceUpdateViewSchema = z.object({
  from: z.string(),
  to: z.string(),
  committedAt: z.string().nullable(),
  subject: z.string().nullable(),
  compareUrl: z.string().url().optional(),
  changed: z.array(
    z.object({
      name: z.string(),
      runsCodeChanged: z.boolean(),
      hooks: z.object({ added: z.array(hookDeclSchema), removed: z.array(hookDeclSchema) }),
      execFiles: z.array(z.string()),
    }),
  ),
  removed: z.array(z.string()),
  added: z.array(z.string()),
});

/** `GET /api/library/sources/:id`: the detail, with the update view when a check found a newer commit. */
export const sourceViewSchema = sourceDetailSchema.extend({
  update: sourceUpdateViewSchema.nullable(),
});
