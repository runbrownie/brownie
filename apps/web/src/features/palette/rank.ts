import type { AgentSummary } from "@brownie/shared";
import type { SheetSpec } from "@/features/sheets/sheet-store";

export interface RankedAgent {
  agent: AgentSummary;
  ended: boolean;
  /** An exact, prefix or recent match (or a recent agent for the empty query), never cut from a
   *  capped list; substring matches are. */
  strong: boolean;
}

const TASK_KEY = /^t-\d+$/i;
export function isTaskKey(q: string): boolean {
  return TASK_KEY.test(q);
}

// Match tiers, best first.
const EXACT_HANDLE = 0;
const EXACT_NAME = 1;
const PREFIX = 2;
const RECENT = 3;
const SUBSTRING = 4;

interface Hit {
  agent: AgentSummary;
  ended: boolean;
  tier: number;
  order: number;
}

function indexOf(list: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const s = list[i] as string;
    if (!m.has(s)) m.set(s, i);
  }
  return m;
}

/**
 * Ranks agents for the palette. Pure and snapshot-friendly: call it when the query changes, not on
 * every status frame. Live agents come before ended ones; within each, exact handle, exact name,
 * prefix, recent, then substring; ties keep tree order (agents missing from `treeOrder` go last,
 * in input order). An empty query lists only the recent agents, in recency order.
 */
export function rankAgents(
  query: string,
  live: AgentSummary[],
  ended: AgentSummary[],
  recent: string[],
  treeOrder: string[],
): RankedAgent[] {
  let q = query.trim().toLowerCase();
  if (q.startsWith("@")) q = q.slice(1);

  if (q === "") {
    if (recent.length === 0) return [];
    const byRef = new Map<string, RankedAgent>();
    for (const agent of ended) byRef.set(agent.ref, { agent, ended: true, strong: true });
    for (const agent of live) byRef.set(agent.ref, { agent, ended: false, strong: true });
    const out: RankedAgent[] = [];
    const seen = new Set<string>();
    for (const agentRef of recent) {
      const hit = byRef.get(agentRef);
      if (hit && !seen.has(agentRef)) {
        seen.add(agentRef);
        out.push(hit);
      }
    }
    return out;
  }

  const tree = indexOf(treeOrder);
  const recents = new Set(recent);
  const seen = new Set<string>();
  const hits: Hit[] = [];
  let n = 0;

  const collect = (list: AgentSummary[], isEnded: boolean) => {
    for (const agent of list) {
      if (seen.has(agent.ref)) continue;
      const handle = agent.handle.toLowerCase();
      const name = agent.displayName.toLowerCase();
      let tier: number;
      if (handle === q) tier = EXACT_HANDLE;
      else if (name === q) tier = EXACT_NAME;
      else if (handle.startsWith(q) || name.startsWith(q)) tier = PREFIX;
      else if (handle.includes(q) || name.includes(q))
        tier = recents.has(agent.ref) ? RECENT : SUBSTRING;
      else continue;
      seen.add(agent.ref);
      hits.push({
        agent,
        ended: isEnded,
        tier,
        order: tree.get(agent.ref) ?? treeOrder.length + n,
      });
      n++;
    }
  };
  collect(live, false);
  collect(ended, true);

  hits.sort((x, y) => Number(x.ended) - Number(y.ended) || x.tier - y.tier || x.order - y.order);
  return hits.map(({ agent, ended, tier }) => ({
    agent,
    ended,
    strong: tier < SUBSTRING,
  }));
}

export interface GoToItem {
  id: string;
  label: string;
  to: string;
}

/** §10.2 "Go to". */
export const GO_TO: readonly GoToItem[] = [
  { id: "inbox", label: "Inbox", to: "/inbox" },
  { id: "agents", label: "Agents", to: "/agents" },
  { id: "tasks", label: "Tasks", to: "/tasks" },
  { id: "projects", label: "Projects", to: "/projects" },
  { id: "library", label: "Library", to: "/library" },
  { id: "profiles", label: "Profiles", to: "/profiles" },
  { id: "kits", label: "Kits", to: "/kits" },
  { id: "skills", label: "Skills", to: "/skills" },
  { id: "schedules", label: "Schedules", to: "/schedules" },
  { id: "usage", label: "Usage", to: "/usage" },
  { id: "settings-credentials", label: "Settings: Credentials", to: "/settings/credentials" },
  { id: "settings-secrets", label: "Settings: Secrets", to: "/settings/secrets" },
  { id: "settings-runners", label: "Settings: Runners", to: "/settings/runners" },
  { id: "settings-users", label: "Settings: Users", to: "/settings/users" },
  { id: "settings-team", label: "Settings: Team", to: "/settings/team" },
];

export type ActionKind =
  | "navigate"
  | "open-sheet"
  | "agent-details"
  | "configure"
  | "session"
  | "save-as-profile"
  | "files"
  | "switch-view"
  | "theme-system"
  | "theme-light"
  | "theme-dark"
  | "shortcuts";

export interface ActionItem {
  id: string;
  label: string;
  kind: ActionKind;
  /** Navigation target for `navigate`. */
  to?: string;
  /** The sheet an `open-sheet` action opens. */
  sheet?: SheetSpec["kind"];
  /** Only offered on this agent page: `agent` is the Chat or the Session, `chat` and `session` that one, `agent-page` also the Configure page, `not-files` every agent page but the Files page. */
  on?: "agent" | "chat" | "session" | "agent-page" | "not-files";
}

/** §10.2 "Actions". There is deliberately no "Mark all read" (Q28). */
export const ACTIONS: readonly ActionItem[] = [
  { id: "new-agent", label: "New agent", kind: "open-sheet", sheet: "new-agent" },
  { id: "new-task", label: "New task", kind: "open-sheet", sheet: "new-task" },
  { id: "new-schedule", label: "New schedule", kind: "open-sheet", sheet: "new-schedule" },
  { id: "new-project", label: "New project", kind: "open-sheet", sheet: "new-project" },
  { id: "agent-details", label: "Agent details", kind: "agent-details", on: "agent" },
  // Shown as "Configure @dev" (the page's agent); never for a terminated agent (its configuration is gone).
  { id: "configure", label: "Configure", kind: "configure", on: "agent" },
  // Shown as "New session for @dev…" on the open agent when it is offered.
  { id: "session", label: "New session…", kind: "session", on: "agent" },
  // Shown as "Save @dev as profile"; on the Chat, the Session and the Configure page, never for a terminated agent or
  // a Chief of Staff (its role is built in).
  { id: "save-as-profile", label: "Save as profile", kind: "save-as-profile", on: "agent-page" },
  { id: "files", label: "Files", kind: "files", on: "not-files" },
  { id: "open-session", label: "Open session", kind: "switch-view", on: "chat" },
  { id: "open-chat", label: "Open chat", kind: "switch-view", on: "session" },
  { id: "theme-system", label: "Theme: System", kind: "theme-system" },
  { id: "theme-light", label: "Theme: Light", kind: "theme-light" },
  { id: "theme-dark", label: "Theme: Dark", kind: "theme-dark" },
  { id: "shortcuts", label: "Keyboard shortcuts", kind: "shortcuts" },
  // The signed-in human's own account (name, password); "profile" is the agent kind, so it isn't a keyword here.
  { id: "your-account", label: "Your account", kind: "open-sheet", sheet: "your-account" },
];

/** Ranks Library skills for the palette: exact name, name prefix, name substring, then description substring; ties
 *  keep their order. Misses are dropped. `query` is trimmed and lower-cased here. */
export function rankSkills<T extends { name: string; description: string }>(
  query: string,
  skills: T[],
): T[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const hits: { s: T; tier: number; i: number }[] = [];
  skills.forEach((s, i) => {
    const name = s.name.toLowerCase();
    let tier: number;
    if (name === q) tier = 0;
    else if (name.startsWith(q)) tier = 1;
    else if (name.includes(q)) tier = 2;
    else if (s.description.toLowerCase().includes(q)) tier = 3;
    else return;
    hits.push({ s, tier, i });
  });
  return hits.sort((a, b) => a.tier - b.tier || a.i - b.i).map((h) => h.s);
}
