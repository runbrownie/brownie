import type { FetchQueryOptions, QueryClient, QueryKey } from "@tanstack/react-query";
import type { ComponentType, ReactNode } from "react";
import { agentConfigQueryOptions } from "@/features/config/api";
import { kitsQueryOptions } from "@/features/kits/api";
import { pushDevicesQueryOptions } from "@/features/notifications/api";
import { principalsQueryOptions } from "@/features/principals/api";
import { profileQueryOptions, profilesQueryOptions } from "@/features/profiles/api";
import { projectsOptions } from "@/features/projects/api";
import { runnersQueryOptions } from "@/features/runners/api";
import { scheduleDetailOptions } from "@/features/schedules/api";
import { agentsListQueryOptions } from "@/features/session/api";
import { NEW_SESSION } from "@/features/sessions/copy";
import {
  credentialsQueryOptions,
  secretsQueryOptions,
  usersQueryOptions,
} from "@/features/settings/api";
import { signInQueryOptions } from "@/features/settings/sign-in/api";
import { hostQueryOptions } from "@/lib/host";
import type { ChildSpec, SheetSpec } from "./sheet-store";

export type BodyProps<S> = { spec: S; sheetId: number; close(): void };
export type SheetKind = SheetSpec["kind"] | ChildSpec["kind"];

type Entry = {
  load: () => Promise<{ default: ComponentType<BodyProps<any>> }>;
  /** Starts the body's queries (every list or detail it reads), so data and chunk load in parallel. */
  prefetch(qc: QueryClient, spec: any): void;
  /** A string, or a function of the spec (edit-schedule's title is the schedule key). */
  title: string | ((spec: any) => string);
  /** Classes for the title (edit-schedule shows its key in mono). */
  titleClass?: string;
  /** A stacked child's line after "For <parent>." in its description. */
  note?: string;
  /** A top-level sheet's description under its title (Sign in again names the credential). */
  description?: (spec: any) => ReactNode;
  /** Classes for the description (mono for a name). */
  descriptionClass?: string;
};

/** How long an intent prefetch counts as fresh. Hover, press and open each warm the same lists; within this window
 *  only the first fetches. Mounted queries keep their own `staleTime` and refetch on mount as before. */
const PREFETCH_FRESH_MS = 10_000;
function warm<TData, TError, TKey extends QueryKey>(
  qc: QueryClient,
  opts: FetchQueryOptions<TData, TError, TData, TKey>,
) {
  void qc.prefetchQuery({ ...opts, staleTime: PREFETCH_FRESH_MS });
}

const newProject: Entry = {
  load: () => import("@/features/projects/new-project-sheet"),
  prefetch(qc) {
    warm(qc, agentsListQueryOptions("exclude"));
  },
  title: "New project",
};

export const sheetBodies: { [K in SheetKind]?: Entry } = {
  "new-agent": {
    load: () => import("@/features/agents/new-agent-sheet"),
    // Every list the body reads, together: it suspends on credentials and profiles only, the rest fill in.
    prefetch(qc, spec: { profile?: string }) {
      warm(qc, profilesQueryOptions);
      warm(qc, kitsQueryOptions);
      warm(qc, credentialsQueryOptions);
      warm(qc, secretsQueryOptions);
      warm(qc, agentsListQueryOptions("exclude"));
      warm(qc, agentsListQueryOptions("only"));
      warm(qc, usersQueryOptions);
      warm(qc, projectsOptions);
      if (spec.profile) warm(qc, { ...profileQueryOptions(spec.profile), retry: false });
    },
    title: "New agent",
  },
  "new-task": {
    load: () => import("@/features/tasks/new-task-sheet"),
    prefetch(qc) {
      warm(qc, agentsListQueryOptions("exclude"));
      warm(qc, agentsListQueryOptions("only"));
    },
    title: "New task",
  },
  "new-session": {
    load: () => import("@/features/sessions/new-session-sheet"),
    prefetch(qc) {
      warm(qc, agentsListQueryOptions("exclude"));
    },
    title: NEW_SESSION.title,
  },
  "new-schedule": {
    load: () => import("@/features/schedules/new-schedule-sheet"),
    prefetch(qc) {
      warm(qc, agentsListQueryOptions("exclude"));
      warm(qc, agentsListQueryOptions("only"));
    },
    title: "New schedule",
  },
  // Both the top-level sheet and the one stacked over New agent (same kind, told apart by `then`).
  "new-profile": {
    load: () => import("@/features/profiles/new-profile-form"),
    prefetch(qc) {
      warm(qc, profilesQueryOptions);
    },
    title: "New profile",
  },
  "save-as-profile": {
    load: () => import("@/features/profiles/save-as-profile-form"),
    // The body reads the agent's saved config (its identity and effective secrets and kits) and the profile names it
    // must not collide with.
    prefetch(qc, spec: { agentRef: string }) {
      warm(qc, agentConfigQueryOptions(spec.agentRef));
      warm(qc, profilesQueryOptions);
    },
    title: "Save as profile",
  },
  "new-kit": {
    load: () => import("@/features/kits/new-kit-sheet"),
    prefetch(qc) {
      warm(qc, kitsQueryOptions);
    },
    title: "New kit",
  },
  "new-project": newProject,
  // Opened from a page for its result.
  "add-project": newProject,
  "add-credential": {
    load: () => import("./setup-sheets").then((m) => ({ default: m.AddCredentialSheet })),
    prefetch(qc) {
      warm(qc, credentialsQueryOptions);
      // A restored attempt never flashes Idle first (spec §8.3).
      warm(qc, signInQueryOptions);
    },
    title: "Add credential",
    note: "Saved to Settings → Credentials; other agents can use it.",
  },
  "add-secret": {
    load: () => import("./setup-sheets").then((m) => ({ default: m.AddSecretSheet })),
    prefetch(qc) {
      warm(qc, secretsQueryOptions);
    },
    title: "Add secret",
  },
  "edit-secret": {
    load: () =>
      import("@/features/settings/secret-sheets").then((m) => ({ default: m.EditSecretSheet })),
    prefetch(qc) {
      warm(qc, secretsQueryOptions);
    },
    title: "Edit secret",
  },
  "replace-secret": {
    load: () =>
      import("@/features/settings/secret-sheets").then((m) => ({ default: m.ReplaceSecretSheet })),
    prefetch(qc) {
      warm(qc, secretsQueryOptions);
    },
    title: "Replace value",
  },
  "sign-in-again": {
    load: () => import("./sign-in-again-sheet"),
    // Together, so every entry point's intent preloads both in parallel; a restored attempt never flashes Idle.
    prefetch(qc) {
      warm(qc, credentialsQueryOptions);
      warm(qc, signInQueryOptions);
    },
    title: "Sign in again",
    description: (spec: { name: string }) => spec.name,
    descriptionClass: "font-mono",
  },
  "your-account": {
    load: () => import("@/features/account/your-account-sheet"),
    prefetch(qc) {
      void qc.prefetchQuery(principalsQueryOptions);
    },
    title: "Your account",
  },
  "add-skills": {
    load: () => import("@/features/skills/add-skills-sheet"),
    prefetch(qc) {
      warm(qc, hostQueryOptions);
    },
    title: "Add skills",
  },
  "add-runner": {
    load: () => import("@/features/runners/add-runner-sheet"),
    // The list tells whether Host runners are off on this server.
    prefetch(qc) {
      warm(qc, runnersQueryOptions);
    },
    title: "Add SSH runner",
  },
  notifications: {
    load: () => import("@/features/notifications/notifications-sheet"),
    prefetch(qc) {
      warm(qc, pushDevicesQueryOptions);
    },
    title: "Notifications",
  },
  "edit-schedule": {
    load: () => import("@/features/schedules/edit-schedule-sheet"),
    prefetch(qc, spec: { key: string }) {
      // Edit mode reads the live agents only (the stale-target check and its ended list are create-only).
      warm(qc, scheduleDetailOptions(spec.key));
      warm(qc, agentsListQueryOptions("exclude"));
    },
    title: (spec: { key: string }) => spec.key,
    titleClass: "font-mono",
  },
};

export function sheetTitle(kind: SheetKind, spec: SheetSpec | ChildSpec): string {
  const t = sheetBodies[kind]?.title;
  return typeof t === "function" ? t(spec) : (t ?? "");
}

export const sheetTitleClass = (kind: SheetKind) => sheetBodies[kind]?.titleClass;

/** A top-level sheet's own description, when its entry has one. */
export function sheetDescription(kind: SheetKind, spec: SheetSpec | ChildSpec): ReactNode {
  return sheetBodies[kind]?.description?.(spec);
}

export const sheetDescriptionClass = (kind: SheetKind) => sheetBodies[kind]?.descriptionClass;

/** A stacked child's description: whom it serves ("For New agent."), then its own note. */
export function childDescription(kind: SheetKind, parentTitle: string): string {
  const note = sheetBodies[kind]?.note;
  return note ? `For ${parentTitle}. ${note}` : `For ${parentTitle}.`;
}

/** Forget a failed (or any) load so the next render imports again. */
export function resetBodyLoad(entry: Entry) {
  loads.delete(entry);
}

let queryClient: QueryClient | undefined;
/** Bound by the host, so `preloadSheet` can be called from any entry point. */
export function bindSheetQueryClient(qc: QueryClient | undefined) {
  queryClient = qc;
}

// One import per entry, shared by the lazy component and every preload; a failed load can be retried.
const loads = new WeakMap<Entry, ReturnType<Entry["load"]>>();
export function loadBody(entry: Entry) {
  let p = loads.get(entry);
  if (!p) {
    p = entry.load();
    loads.set(entry, p);
    p.catch(() => loads.delete(entry));
  }
  return p;
}

/** On intent (hover, focus, pointerdown) and on every open: the chunk and the body's queries, in parallel. */
export function preloadSheet(kind: SheetKind, spec?: SheetSpec | ChildSpec) {
  const entry = sheetBodies[kind];
  if (!entry) return;
  void loadBody(entry).catch(() => {});
  if (queryClient) entry.prefetch(queryClient, spec ?? { kind });
}

/** An entry point's intent handlers (hover, focus, pointerdown): each preloads the sheet's chunk and data. */
export function sheetIntent(kind: SheetKind, spec?: SheetSpec | ChildSpec) {
  const preload = () => preloadSheet(kind, spec);
  return { onPointerEnter: preload, onFocus: preload, onPointerDown: preload };
}

/** Idle after first paint: chunks only (a spec is needed to know which data to read). */
export function preloadAllSheets() {
  for (const entry of Object.values(sheetBodies)) {
    if (entry) void loadBody(entry).catch(() => {});
  }
}
