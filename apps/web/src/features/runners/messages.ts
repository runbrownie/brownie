/** The runner field's copy (runners spec §14, design D1-D6; the full field is PR8). */
export const RUNNER_COPY = {
  label: "Runner",
  /** After an item's label when the runner can't be used (its reason is the item's second line). */
  unavailable: "Unavailable",
  unreachable: "Unreachable",
  /** No runner can be chosen (the refusal of a Create with none). */
  none: "Add a runner first",
  /** The field's slot with no runner (design D6), and the sheet's primary beside it. */
  noneAvailable: "No runner is available.",
  addRunner: "Add a runner",
  /** A profile's or kit's unset option (design D5): "Team default (This machine (Docker))". */
  teamDefault: (label: string) => `Team default (${label})`,
  /** Under a profile's or kit's runner (design D5). */
  specNote: "Spawned agents always run on their spawner's runner.",
  /** An unreachable runner can still be chosen (design D2). */
  unreachableNote: (label: string, handle: string | undefined) =>
    // A profile has no agent to name (CPO clarification 43). A new agent with no handle yet has none to name either:
    // the note is then the approved notice alone (design F1).
    handle === undefined
      ? `${label} is unreachable. Agents you make from this profile won't start until it's back.`
      : handle
        ? `${label} is unreachable. @${handle} won't start until it's back.`
        : `${label} is unreachable.`,
  /** A spawned agent's runner is its spawner's (runners spec §6.3). */
  spawned: "Runs on its spawner's runner.",
  /** Settings → Runners (design B2). */
  defaultLabel: "Default runner",
  /** The default field's note (design A1). */
  defaultNote: "Used for new agents. Existing agents stay where they are.",
  saved: "Saved",
  /** The list's section label and its failure line. */
  listLabel: "Runners",
  listFailed: "Couldn't load runners.",
  ready: "Ready",
  /** The standing badge of a runner that isn't sandboxed (DESIGN "Risk acknowledgements"). */
  fullAccess: "Host · full access",
} as const;

/** The runner a terminated agent's copy names; `home` is whether its runner keeps an agent home (CPO clarification 31). */
type RunnerHome = { label: string; capabilities: { home: "owned" | "user" } } | null | undefined;

const hasHome = (r: RunnerHome): r is NonNullable<RunnerHome> => r?.capabilities.home === "owned";

const DRIVE_LATER = "Its drive folder is deleted 3 days later unless you pin it.";

/**
 * The Terminate dialog's last lines: a runner with an agent home deletes it now (CPO clarification 31), and a browser
 * that is on loses its sign-ins with it (clarification 37).
 */
export function terminateDeletes(runner: RunnerHome, browserOn = false): string {
  if (hasHome(runner))
    return `Its home on ${runner.label} is deleted now, with any code it hasn't pushed${browserOn ? " and its browser's sign-ins" : ""}. ${DRIVE_LATER}`;
  // A runner with no home still deletes the browser's profile on terminate (CPO clarification 37).
  return browserOn && runner
    ? `Its browser is signed out of every site. ${DRIVE_LATER}`
    : DRIVE_LATER;
}

/** The runner an agent leaves on a move: its label, whether it is reachable and whose home it uses. */
type MoveFrom = {
  label: string;
  status: "ready" | "unreachable" | "unavailable";
  capabilities: { home: "owned" | "user" };
};

/** The move confirm and its consequences (runners spec §6.6, design E1-E3; CPO clarifications 11, 21, 29, 37, 38). */
export const MOVE_COPY = {
  title: (handle: string, to: string) => `Move @${handle} to ${to}?`,
  confirm: (handle: string) => `Move @${handle}`,
  pending: "Moving…",
  /**
   * What the move deletes: the home on the runner it leaves, with the browser's sign-ins when its browser is on; a
   * runner with no home of its own (This machine (Host)) only signs the browser out. An unreachable runner's home goes
   * when it's back.
   */
  body: (from: MoveFrom, browserOn: boolean): string => {
    if (from.capabilities.home === "user") return "Its browser is signed out of every site.";
    // CPO clarification 46: nothing can be pushed from a runner that can't be reached.
    if (from.status === "unreachable")
      return `${from.label} is unreachable, so code it hasn't pushed is lost${browserOn ? " and its browser is signed out of every site" : ""}. Its home is deleted when ${from.label} is back.`;
    return `Files in its home on ${from.label} are deleted${browserOn ? ", and its browser is signed out of every site" : ""}. Push code first.`;
  },
  /** The muted line: what moves with it, and its live spawned agents with their count. */
  kept: (spawned: number): string => {
    const kept = "Its drive folder, settings and sessions move with it";
    if (spawned === 0) return `${kept}.`;
    if (spawned === 1)
      return `${kept}, and so does its 1 spawned agent. If it's running, it's stopped, and its home is deleted too.`;
    return `${kept}, and so do its ${spawned} spawned agents. Running ones are stopped, and their homes are deleted too.`;
  },
  /** The save bar's consequence while the draft changes the runner (design E1). */
  whenIdle: (handle: string, to: string) => `Moves @${handle} to ${to} when idle.`,
  /** The line under Saved. once the move is requested (CPO clarification 44). */
  movingWhenIdle: (handle: string, to: string) => `Moving @${handle} to ${to} when idle.`,
  /** Agent details' Runner row while the move waits for the turn (design E3): "This machine (Docker) · moves to gpu-box after this turn". */
  afterTurn: (from: string, to: string) => `${from} · moves to ${to} after this turn`,
  /** A move waiting for the agent's other sessions (CPO clarification 29): a neutral notice, never an error. */
  waitsForSessions: (to: string) => `Moves to ${to} once its other sessions stop.`,
} as const;

/** Whether a move asks first: it deletes a home, or the browser's profile (This machine (Host) has only that to lose). */
export const moveConfirms = (from: MoveFrom, browserOn: boolean): boolean =>
  from.capabilities.home === "owned" || browserOn;

/** The "What's kept?" popover (CPO clarification 31). */
export function whatsKept(runner: RunnerHome): string {
  const drive =
    "Its drive folder (its files and settings) is deleted 3 days after that, unless you pin it.";
  return hasHome(runner)
    ? `The session history stays here for good. Its home on ${runner.label} was deleted when it was terminated. ${drive}`
    : `The session history stays here for good. ${drive}`;
}

/**
 * A check row's name by the server's row id (design C3/C4: the name leads every row). The server sends only a sentence
 * for a row that warns or fails, so the names are read from the ids; the passed rows' own titles are these names.
 */
const CHECK_NAMES: Readonly<Record<string, string>> = {
  connection: "Connection",
  server_address: "Server address",
  lan: "LAN",
  storage_private: "Docker storage",
  sysbox: "Sysbox",
  fuse: "FUSE",
  shared_root: "Shared mounts",
};
export const checkName = (id: string): string | undefined => CHECK_NAMES[id];

/** "1 agent", "3 agents": the list row's right column. */
export const agentCount = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;
/** "1 warning", "2 warnings": after the status and its glyph (design B3). */
export const warningCount = (n: number) => `${n} ${n === 1 ? "warning" : "warnings"}`;
/** "1 failed", "2 failed": the same place (CPO clarification on status and counts). */
export const failedCount = (n: number) => `${n} failed`;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** "a", "a and b", "a, b and c". */
const andList = (parts: string[]) =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** The runner page's copy (design B4-B6, C3; CPO clarifications 8-10). Check rows' own copy is the server's. */
export const RUNNER_PAGE_COPY = {
  back: "← Runners",
  status: "Status",
  checks: "Checks",
  connection: "Connection",
  serverAddress: "Server address",
  agents: "Agents",
  delete: "Delete",
  checkAgain: "Check again",
  loadFailed: "Couldn't load this runner.",
  lastChecked: (at: string) => `Last checked ${at}`,
  /** A check row's word, always beside its glyph (design C3, J). */
  check: { ok: "Passed", warning: "Warning", failed: "Failed", checking: "Checking…" },
  /** "2 failed · 1 warning · Checked 14:32" (design C3): only the counts a run has; a clean run says so (CPO clarification 41). */
  summary: (failed: number, warnings: number, at: string) =>
    failed === 0 && warnings === 0
      ? `All checks passed at ${at}.`
      : [
          failed > 0 ? `${failed} failed` : "",
          warnings > 0 ? plural(warnings, "warning") : "",
          `Checked ${at}`,
        ]
          .filter(Boolean)
          .join(" · "),
  host: "Host",
  port: "Port",
  user: "User",
  isolation: "Isolation",
  isolationNote: "Fixed at creation.",
  publicKey: "Brownie's public key",
  copyPublicKey: "Copy public key",
  hostKey: "Host key",
  /** The server address as Add SSH runner's segmented control names it (design C5). */
  tunnel: "Tunnel over SSH",
  address: "Address",
  showMore: (n: number) => `Show ${n} more`,
  /** Delete's reason while anything names the runner (design B5): "2 agents, 1 profile and 1 kit use gpu-box. Change their runner first." (CPO clarification 41). */
  deleteHeld: (label: string, n: { agents: number; profiles: number; kits: number }) => {
    const parts = [
      n.agents ? plural(n.agents, "agent") : "",
      n.profiles ? plural(n.profiles, "profile") : "",
      n.kits ? plural(n.kits, "kit") : "",
    ].filter(Boolean);
    const one = n.agents + n.profiles + n.kits === 1;
    return `${andList(parts)} ${one ? "uses" : "use"} ${label}. Change ${one ? "its" : "their"} runner first.`;
  },
  deleteTitle: (label: string) => `Delete ${label}?`,
  deleteBody: (label: string) =>
    `Its SSH key is deleted. Remove the key from \`~/.ssh/authorized_keys\` on ${label}.`,
  deleteConfirm: (label: string) => `Delete ${label}`,
  deleting: "Deleting…",
  /** The host-key change (design B6, CPO clarification 8). */
  hostKeyChanged: "The host key changed.",
  hostKeyWarning: (label: string) =>
    `If you didn't reinstall ${label} or change its SSH host keys, someone may be intercepting the connection.`,
  hostKeyCheckbox: (label: string) => `I checked the new fingerprint on ${label}.`,
  hostKeyTrust: "Trust the new host key",
  hostKeyOld: "Old",
  hostKeyNew: "New",
} as const;
