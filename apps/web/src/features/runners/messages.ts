/** The runner field's copy (runners spec §14, design D1-D6; the full field is PR8). */
export const RUNNER_COPY = {
  label: "Runner",
  /** After an item's label when the runner can't be used (its reason is the item's second line). */
  unavailable: "Unavailable",
  unreachable: "Unreachable",
  /** No runner can be chosen. Settings → Runners comes with PR8, so this is text, not a link yet. */
  none: "Add a runner first",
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

/** The "What's kept?" popover (CPO clarification 31). */
export function whatsKept(runner: RunnerHome): string {
  const drive =
    "Its drive folder (its files and settings) is deleted 3 days after that, unless you pin it.";
  return hasHome(runner)
    ? `The session history stays here for good. Its home on ${runner.label} was deleted when it was terminated. ${drive}`
    : `The session history stays here for good. ${drive}`;
}

/** "1 agent", "3 agents": the list row's right column. */
export const agentCount = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`;
/** "· 1 warning", "· 2 warnings": after the status (design B3). */
export const warningCount = (n: number) => `· ${n} ${n === 1 ? "warning" : "warnings"}`;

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
  // TODO-COPY: the design has no line for a runner page that fails to load (the list's is "Couldn't load runners.").
  loadFailed: "Couldn't load this runner.",
  lastChecked: (at: string) => `Last checked ${at}`,
  /** A check row's word, always beside its glyph (design C3, J). */
  check: { ok: "Passed", warning: "Warning", failed: "Failed", checking: "Checking…" },
  /** "2 failed · 1 warning · Checked 14:32" (design C3): only the counts a run has. */
  summary: (failed: number, warnings: number, at: string) =>
    [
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
  // TODO-COPY: B4 names "the public key" and "the host key" as the Connection's last two items, not their labels.
  publicKey: "Public key",
  copyPublicKey: "Copy public key",
  hostKey: "Host key",
  /** The server address as Add SSH runner's segmented control names it (design C5). */
  tunnel: "Tunnel over SSH",
  showMore: (n: number) => `Show ${n} more`,
  /** Delete's reason while anything names the runner (design B5): "3 agents and 1 profile use gpu-box. Move them first." */
  deleteHeld: (label: string, n: { agents: number; profiles: number; kits: number }) => {
    const parts = [
      n.agents ? plural(n.agents, "agent") : "",
      n.profiles ? plural(n.profiles, "profile") : "",
      n.kits ? plural(n.kits, "kit") : "",
    ].filter(Boolean);
    const one = n.agents + n.profiles + n.kits === 1;
    return `${andList(parts)} ${one ? "uses" : "use"} ${label}. Move them first.`;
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
  // TODO-COPY: B6 shows "the old and new SHA256 fingerprints" without naming the two lines.
  hostKeyOld: "Old",
  hostKeyNew: "New",
} as const;
