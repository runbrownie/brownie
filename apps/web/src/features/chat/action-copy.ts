import type { ActionSubjectKind, ActionVerb, SensitiveVerb } from "@brownie/shared";
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  Check,
  Clock,
  KeyRound,
  type LucideIcon,
  Pencil,
  Plus,
  RotateCw,
  SlidersHorizontal,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";

/**
 * One verb's words (spec §6.2): the row reads `did` + subject + tail ("Created agent @x", "Moved T-12 to Done"); a
 * failure reads "Couldn't " + `doing` + subject + tail. `shown` replaces the subject in the sentence where the subject
 * is not a name a person reads (the team's settings); `noun` follows a key that alone says nothing ("S-3, a
 * message"). A sensitive row reads from its parts instead (`EffectSentence`); its `did` here is what a toast, which
 * only has the frame, says of it.
 */
export type ActionCopy = {
  Icon: LucideIcon;
  did: string;
  doing: string;
  shown?: string;
  /** What the subject is, said after its key ("Scheduled S-3, a message"), or alone when the row has no key. */
  noun?: string;
};

const copy = (Icon: LucideIcon, did: string, doing: string, shown?: string): ActionCopy =>
  shown === undefined ? { Icon, did, doing } : { Icon, did, doing, shown };

export const ACTION_COPY: Readonly<Record<ActionVerb, ActionCopy>> = {
  agent_created: copy(Plus, "Created agent", "create agent"),
  agent_updated: copy(Pencil, "Updated", "update"),
  agent_archived: copy(Archive, "Archived", "archive"),
  agent_unarchived: copy(ArchiveRestore, "Unarchived", "unarchive"),
  agent_restarted: copy(RotateCw, "Restarted", "restart"),
  profile_created: copy(Plus, "Created profile", "create profile"),
  profile_updated: copy(Pencil, "Updated profile", "update profile"),
  profile_deleted: copy(Trash2, "Deleted profile", "delete profile"),
  kit_created: copy(Plus, "Created kit", "create kit"),
  kit_updated: copy(Pencil, "Updated kit", "update kit"),
  kit_deleted: copy(Trash2, "Deleted kit", "delete kit"),
  source_added: copy(Plus, "Added skills from", "add skills from"),
  source_updated: copy(Pencil, "Updated skills from", "update skills from"),
  source_removed: copy(Trash2, "Removed skills from", "remove skills from"),
  secret_renamed: copy(KeyRound, "Renamed secret", "rename secret"),
  secret_deleted: copy(KeyRound, "Deleted secret", "delete secret"),
  secret_granted: copy(KeyRound, "Granted a secret to", "grant a secret to"),
  secret_revoked: copy(KeyRound, "Revoked a secret from", "revoke a secret from"),
  credential_assigned: copy(KeyRound, "Gave a credential to", "give a credential to"),
  credential_removed: copy(KeyRound, "Removed credential", "remove credential"),
  settings_changed: copy(SlidersHorizontal, "Changed", "change", "team settings"),
  schedule_created: { ...copy(Clock, "Scheduled", "schedule"), noun: "a message" },
  schedule_updated: copy(Clock, "Changed schedule", "change schedule"),
  schedule_cancelled: copy(Clock, "Cancelled schedule", "cancel schedule"),
  task_created: copy(Plus, "Created task", "create task"),
  task_assigned: copy(ArrowRight, "Assigned", "assign"),
  task_status: copy(Check, "Moved", "move"),
  browser_on: copy(SlidersHorizontal, "Turned on Browser for", "turn on Browser for"),
  browser_off: copy(SlidersHorizontal, "Turned off Browser for", "turn off Browser for"),
  docker_on: copy(SlidersHorizontal, "Turned on Docker inside for", "turn on Docker inside for"),
  docker_off: copy(SlidersHorizontal, "Turned off Docker inside for", "turn off Docker inside for"),
  unsandboxed: copy(SlidersHorizontal, "Unsandboxed", "unsandbox"),
  permissions_loosened: copy(
    SlidersHorizontal,
    "Loosened permissions for",
    "loosen permissions for",
  ),
  // The verb's own icon, never the session glyph in Chat (design §2.6, §1.2). `did` is the agent's form; a human's
  // is the human's name (else "A person") + lowerFirst(did), and the idle end has its own sentence (`ActionRow`).
  session_started: copy(Plus, "Started session", "start session"),
  session_ended: copy(Archive, "Ended session", "end session"),
  session_restored: copy(ArchiveRestore, "Restored session", "restore session"),
  // Rendered by `StartedOverRow`, which reads `START_OVER`; the icon is the row's glyph.
  session_reset: copy(RotateCw, "Started over", "start over"),
  project_created: copy(Plus, "Created project", "create project"),
  project_updated: copy(Pencil, "Updated project", "update project"),
  project_agents_added: copy(UserPlus, "Added agents to project", "add agents to project"),
  project_agents_removed: copy(
    UserMinus,
    "Removed agents from project",
    "remove agents from project",
  ),
  project_archived: copy(Archive, "Archived project", "archive project"),
  project_restored: copy(ArchiveRestore, "Restored project", "restore project"),
};

/** The words around the agents a project change names: "Added" @dev "to" Brownie. */
export const AGENTS_COPY = {
  project_agents_added: { did: "Added", joint: "to" },
  project_agents_removed: { did: "Removed", joint: "from" },
} as const;

export const isAgentsVerb = (verb: ActionVerb): verb is keyof typeof AGENTS_COPY =>
  Object.hasOwn(AGENTS_COPY, verb);

/** The glyph of a row that names a secret or a credential (a kit's grant keeps `kit_updated` but is a key). */
export const KEY_ICON = KeyRound;

/** The sensitive changes that loosen or grant, the only ones with a Review: Browser turned off and a secret revoked
 *  only narrow what an agent may do. */
export const REVIEWED: ReadonlySet<SensitiveVerb> = new Set([
  "browser_on",
  "docker_on",
  "unsandboxed",
  "secret_granted",
  "credential_assigned",
  "permissions_loosened",
]);

/** The Config section (`?section=`) a sensitive row's Review opens, by the row's stored `detail`. */
export const REVIEW_SECTION = {
  browser: "browser",
  docker: "docker",
  runner: "run-settings",
  secrets: "env",
  credential: "run-settings",
  permissions: "permissions",
} as const;
export type ReviewKey = keyof typeof REVIEW_SECTION;
export const isReviewKey = (s: string | null): s is ReviewKey =>
  s !== null && Object.hasOwn(REVIEW_SECTION, s);

/** Where the link of a row's or a frame's subject goes, as a path (a toast's Open). An agent opens its Chat. Undefined
 *  when there is nowhere. */
export function subjectPath({
  subjectKind,
  subject,
  projectId,
}: {
  subjectKind: ActionSubjectKind;
  subject: string;
  projectId?: string | undefined;
}): string | undefined {
  const name = encodeURIComponent(subject);
  switch (subjectKind) {
    case "agent":
      return `/agents/${name}/chat`;
    case "profile":
      return `/profiles/${name}`;
    case "kit":
      return `/kits/${name}`;
    case "task":
      return `/tasks/${name}`;
    // Its page is at its id, and the subject is only its name.
    case "project":
      return projectId === undefined ? undefined : `/projects/${encodeURIComponent(projectId)}`;
    default:
      return listPath(subjectKind);
  }
}

/** The list a kind of subject lives in ("and N more", and every subject without a page of its own). */
export function listPath(kind: ActionSubjectKind): string | undefined {
  switch (kind) {
    case "agent":
      return "/agents";
    case "profile":
      return "/profiles";
    case "kit":
      return "/kits";
    case "source":
      return "/skills";
    case "secret":
      return "/settings/secrets";
    case "credential":
      return "/settings/credentials";
    case "settings":
      return "/settings/team";
    case "schedule":
      return "/schedules";
    case "task":
      return "/tasks";
    case "project":
      return "/projects";
  }
}

/** "Created agent" → "created agent": a sentence's lead after a name ("Chief of Staff created agent …"). */
export const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
