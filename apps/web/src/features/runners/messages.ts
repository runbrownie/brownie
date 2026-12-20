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
