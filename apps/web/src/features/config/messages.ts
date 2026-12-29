import { CONFIG_MSG, isStrictEnvDisplayName, MODEL_MSG } from "@brownie/shared";

/** Field notes of the Configuration form (I4 rules: at most 40 characters, no interpolated value). */
export const CONFIG_FIELD_MSG = {
  duplicate: "Already in the list.",
  editInRaw: "Edit this in its file tab.",
  alsoChanged: "Also changed elsewhere.",
  modelChars: MODEL_MSG.chars,
  modelDash: MODEL_MSG.dash,
  enterModel: "Enter a model.",
  warmWindowRange: "Use 1 to 1,440 minutes.",
  envName: CONFIG_MSG.envName,
  /** The env-name row's errors (spec §13.0): tier 1, the syntax, and a name this agent already sets. */
  reservedEnv: "Reserved by Brownie.",
  envSyntax: "Use A–Z, 0–9 and _.",
  alreadySetHere: "Already set here: pick one.",
  pickSecret: "Pick a secret.",
  brownieServer: CONFIG_MSG.brownieServer,
  tooManyServers: CONFIG_MSG.tooManyServers,
  enterName: "Enter a name.",
  enterCommand: "Enter a command.",
  enterUrl: "Enter a URL.",
  urlScheme: "Use an http or https URL.",
  headerName: "Use a valid header name.",
} as const;

/** Labels and lines the spec fixes verbatim. Not field messages, so not bound by the 40-character rule. */
export const CONFIG_COPY = {
  /**
   * A Chief of Staff's Configuration says once, under its tabs, what is built in (CoS spec §8): its locked sections are
   * read-only lines with no note of their own. One on a runner that isn't sandboxed can still be moved to a sandboxed
   * runner by its owner.
   */
  chiefBuiltIn: (canMove: boolean) =>
    `Most of a Chief of Staff's setup is built in. You can change its name, model, effort, credential and kits${canMove ? ", and move it to a sandboxed runner" : ""}.`,
  /** A Chief of Staff's Persona section: its role is Brownie's, not a persona.md. */
  chiefPersona: "Its role is built in and updates with Brownie.",
  custom: "Custom…",
  thisAgent: "This agent",
  /** An empty value on a read-only page. */
  none: "None",
  thisKit: "This kit",
  showInRaw: "Show in file",
  issuesHeading: "Issues the form can't show",
  /** Skill sources (spec §13.0): a text badge on each row. */
  library: "Library",
  bundled: "bundled",
  allSkillsAdded: "Every skill is already added.",
  noSkills: "No skills in Skills yet.",
  insertSecret: "Insert secret",
  openSecrets: "Open Settings → Secrets",
  /** Insert secret offers this file's secret-backed env names: none yet. */
  noSecretEnv: "No secrets set here yet.",
  noSecrets: "No secrets yet.",
  addSecret: "Add secret",
  newSecret: "New secret",
  secret: "Secret",
  envName: "Env name",
  addIt: "Add it",
  addServer: "Add server",
  applyChanges: "Apply changes",
  kindCommand: "Command",
  kindUrl: "URL",
  runsCode: "Runs code",
  urlUnreadable: "URL not shown",
  argsHelp: "One per line.",
  cancel: "Cancel",
  /** Spawning (spec §13.3). */
  spawningOff: "Off",
  allowProfiles: "Allow profiles…",
  addProfile: "Add profile",
  /** The jump nav's name for the Permissions section (its heading keeps the full title). */
  permissionsNav: "Permissions",
  permissionsTitle: "Permissions and harness settings",
  settingsFileNote:
    "Permission rules, hooks and other Claude Code settings are edited in settings.json.",
  personaHelp: "The agent's role, rendered at each start.",
} as const;

/** A spawnable profile that no longer exists or has errors (spec §13.3): a red row, never removed by itself. */
export const profileMissing = (name: string) => `Profile ${name} is missing`;

/** A `secrets:` entry whose name isn't plain enough to echo (spec §6): a constant, never the name. */
export const INVALID_SECRET_ENTRY = "A secret entry in this agent's config is invalid.";

/**
 * "Secret for GH_TOKEN isn't set" (spec §13.0, a missing reference). The env name is echoed only when it passes the
 * strict display check, so a token pasted where a name belongs is never shown; otherwise the constant.
 */
export const secretNotSet = (env: string): string =>
  isStrictEnvDisplayName(env) ? `Secret for ${env} isn't set` : INVALID_SECRET_ENTRY;

/** The Configuration page's own lines (spec §12.4; I4 rules: at most 40 characters, no interpolated value). */
export const CONFIG_PAGE_MSG = {
  discarded: "Discarded.",
  saved: "Saved.",
  hasErrors: "Fix the errors to save.",
  couldntSave: "Couldn't save. Try again.",
  couldntReload: "Couldn't reload. Try again.",
  couldntLoad: "Couldn't load the configuration.",
  appliesAtNextStart: "Applies at next start.",
  restartingWhenIdle: "Restarting when idle.",
  /** The outcome line for a colour-only draft (spec §13.3a): colour never restarts. */
  savesWithoutRestart: "Saves without a restart.",
} as const;

/** The Identity section (spec §13.3a). */
export const IDENTITY_COPY = {
  title: "Identity",
  /** A Chief of Staff's projects, and a spawned agent's, around the link to its agent. */
  chiefProjects: "Chiefs of Staff can open every project.",
  sameProjects: "Same projects as",
  /** The raw agent.yaml tab's muted line: identity has no file. */
  rawNote: "Identity is edited on the Configuration tab.",
} as const;

/** Fixed labels of the Configuration page. */
export const CONFIG_PAGE_COPY = {
  /** The jump Select's name below 40rem (navigation, not a field). */
  goToSection: "Go to section",
  title: "Configuration",
  tabForm: "Configuration",
  /** The tab picker below 40rem. */
  tabPicker: "File",
  unsaved: "unsaved",
  hasErrors: "has errors",
  /** The stale-write line (spec §8.3), with Reload. */
  stale: "This configuration changed since you opened it. Reload to see the change.",
  /** The status line after a hand edit on the host (spec §13.3), with Restart. */
  nextStart: "Changes apply at next start",
  restart: "Restart",
  restarting: "Restarting…",
  /** The disclosure beside the status line: the change lines it is about (spec §13.3). */
  whatChanged: "What changed",
  /** The rename line's action. */
  undo: "Undo",
  /** The link you press to reach the page: the verb (the page itself is the noun, "Configuration"). */
  configure: "Configure",
  leaveConfirm: "You have unsaved changes. Leave this page and discard them?",
  /** The archived page's line in the status region (spec §13.3a), beside its Unarchive. */
  unarchiveToChange: "Unarchive to change it",
  unarchive: "Unarchive",
  unarchiving: "Unarchiving…",
  /** The terminated page's link to the session, which stays. */
  openSession: "Open session",
} as const;

/** A spawned agent's read-only line (spec §13.3a), around the spawner's link: "Spawned by @cto from profile designer. …". */
export const SPAWNED_LINE = {
  lead: "Spawned by",
  fixed: "Its settings are fixed.",
  fromProfile: (profile: string) => ` from profile ${profile}.`,
} as const;
/** "@dev was terminated. Its configuration is gone." (spec §13.3a), with a link to the session. */
export const terminatedLine = (handle: string) =>
  `@${handle} was terminated. Its configuration is gone.`;
/** The Configure save bar's consequence, before Save (spec §13.0): what saving will do. */
export const restartsWhenIdle = (handle: string) => `Restarts @${handle} when idle.`;
/** The save bar's line under Saved (spec §13.0): what the save is doing now. */
export const restartingWhenIdle = (handle: string) => `Restarting @${handle} when idle.`;
export const restartingWithReports = (handle: string, reports: number) =>
  `Restarting @${handle} and ${reports} running ${reports === 1 ? "report" : "reports"} when idle.`;
/** The save bar's line for changed projects, before the save and under Saved: they never restart the agent. */
export const projectsNote = (handle: string) => `@${handle} gets a note about its projects.`;
/** The outcome line when the change also restarts the agent's running direct reports (spec §13.3a). */
export const restartsWithReports = (handle: string, reports: number) =>
  `Restarts @${handle} and ${reports} running ${reports === 1 ? "report" : "reports"} when idle.`;
/** The save bar's line when the save turns Docker inside on or off (spec §8.1): the container is recreated, not restarted. */
export const recreatesWhenIdle = (handle: string) =>
  `Recreates @${handle}'s container when idle. Its Docker data is kept.`;
export const recreatingWhenIdle = (handle: string) =>
  `Recreating @${handle}'s container when idle. Its Docker data is kept.`;
/** The status region after a save that renamed the agent (spec §13.3a), before its Undo. */
export const renamedLine = (from: string, to: string) => `@${from} is now @${to}`;
/** The rename line's Undo, named by the rename it undoes (DA7). */
export const undoRenameLabel = (to: string) => `Undo rename to @${to}`;
/** The status region after a successful Undo of a rename. */
export const handleRestoredLine = (handle: string) => `Handle is @${handle} again.`;
/** An agent route whose ref names no agent. */
export const NO_AGENT_LINE = "No agent at this link.";

/** The profile editor's Configuration tab (spec §12.5). */
export const PROFILE_TAB_COPY = {
  tab: "Configuration",
  /** On a config file tab while the form holds a draft of it (R2: one draft per file). */
  formHasEdits: "Unsaved changes in Configuration.",
  /** The form while the profile has errors: there is no valid doc to edit. */
  broken: "This profile has errors. Fix them in the file tabs to edit its configuration here.",
  tabPicker: "File",
  unsaved: "unsaved",
  hasErrors: "has errors",
} as const;

/** The jump from the locked form to the file tab holding the edits. */
export const openFileLabel = (file: string) => `Open ${file}`;
/** On the form while a config file tab has unsaved edits (R2). */
export const fileHasEdits = (file: string) =>
  `${file} has unsaved edits. Save or discard them first.`;

/** The permission-mode notes (spec §2.3, CPO copy for bypass). */
export const PERMISSION_COPY = {
  permissionNote: "Applies at each agent's next start",
  bypassNeedsSandbox: "Bypass mode needs a sandboxed runner.",
} as const;

/** The Run settings section (spec §13.3): the warm window inherits the team's setting or is set here. */
export const RUN_SETTINGS_COPY = {
  title: "Run settings",
  teamSetting: "Team setting",
  override: "Override",
  setHere: "Set here",
  useDefault: "Use default",
  /** The Runner row's ghost action (spec §7.1a): a human may change the runner. */
  change: "Change",
  /** The note under the Harness row (DESIGN "Forms"): never "can't change". */
  fixed: "Fixed at creation.",
  /** The Runner row's note for a harness that runs with full access on a runner that isn't sandboxed (spec §17.2). */
  runsLocally: "Runs directly on this machine.",
  /** An SSH Host runner: the machine and the user its agents run as. */
  runsOn: (machine: string, user: string) => `Runs directly on ${machine} as ${user}.`,
  /** A profile's Runner row when profile.yaml names none: its agents get the team's default runner. */
  teamDefault: (label: string) => `Team default (${label})`,
  /** The Harness row's value when agent.yaml can't be read: the harness is not guessed. */
  unknownHarness: "Unknown",
  /** The Harness row's note when the file can't be read: the file name is a link to its tab (`{file}` stands for it). */
  unreadableHarness: "Couldn't read {file}. Fix the file to see the harness.",
  /** A model or effort the agent doesn't set: Claude Code picks. */
  claudeDefault: "Claude Code default",
  codexDefault: "Codex default",
  agyDefault: "Antigravity default",
  /** A saved model the agent's credential doesn't list (spec S11). */
  notOffered: (credential: string) => `Not offered by credential ${credential}.`,
  modelDefault: "Model default",
  none: "None",
  minutes: "minutes",
  credentialPlaceholder: "Pick a credential",
  /** The Credential select's placeholder when agent.yaml can't be read: nothing to pick, nothing known. */
  credentialNote: "Applies at the next start. Same restart as other run settings.",
  imageNote:
    "Empty uses the default image, which updates with each release. Enter one to pin your own.",
  /** agent.yaml doesn't parse (a hand edit): the rows show what applies, and the file tab is where it gets fixed. */
  fixYaml: "Fix agent.yaml to change these.",
  fixProfileYaml: "Fix profile.yaml to change these.",
} as const;

/** The Kits section (spec §13.3). */
export const KITS_COPY = {
  title: "Kits",
  help: "Later kits override earlier ones.",
  alwaysFirst: "Always first",
  add: "Add kit",
  added: "Added",
  createKit: "Create a kit",
  defaultIncluded: "default is always included",
  moveUp: "Move up",
  moveDown: "Move down",
  remove: "Remove",
  missing: "Kit missing",
  removed: (name: string) => `Removed ${name}`,
} as const;

/** The capability sections' two groups (spec §13.0, §13.3). */
export const CAPABILITY_COPY = {
  fromKits: "From kits",
  showAll: "Show all",
  /** Under From kits while the draft carries kits the saved view doesn't (no layer data until a save). */
  addedKitsPending: "Kits added since the last save show their values after you save.",
  editKit: "Edit kit",
  /** "Override in this agent": the form's own group, lowercased. */
  overrideIn: (ownGroup: string) => `Override in ${ownGroup.toLowerCase()}`,
  /** A secret mapping a literal replaced, in the collision disclosure. */
  wasSecret: "was a secret",
} as const;

/** The section label's totals, after its title: "· 6 · 1 overridden" (no overridden part at 0). */
export const sectionTotals = (total: number, overridden: number) =>
  overridden > 0 ? `· ${total} · ${overridden} overridden` : `· ${total}`;

/** The polite announcement after a move: "github is now 3 of 3" (`default` counts as row 1). */
export const kitPlace = (name: string, row: number, rows: number) =>
  `${name} is now ${row} of ${rows}`;

/** Codex's permissions form (spec §17.2): its note follows the runner the page is about to save. */
export const CODEX_PERMISSIONS_COPY = {
  note: "Codex runs without approval prompts. Its limits are its container and the rules below.",
  localNote:
    "Codex runs without approval prompts. Here its only limit is the forbidden commands below.",
  webSearch: "Web search",
  forbidden: "Forbidden commands",
  empty: "No forbidden commands.",
  help: "Blocks any command that starts with an entry. A guard against mistakes, not a security boundary.",
  unreadable: "Couldn't read codex.toml. Fix the file to change these.",
  unclosedQuote: "Close the quote.",
  badQuote: "Use a valid escape inside the quotes.",
} as const;

/** Antigravity's Permissions (antigravity spec §16 S5, the CPO's copy); each action's own copy is `AGY_RULE_CATALOGUE`. */
export const ANTIGRAVITY_PERMISSIONS_COPY = {
  note: "Antigravity runs without approval prompts. Its limits are its container and the rules below.",
  localNote:
    "Antigravity runs without approval prompts. Here its only limit is the deny rules below.",
  deny: "Deny rules",
  empty: "No deny rules.",
  help: "A command rule blocks commands that start with the target; start with regex: for a pattern. A guard against mistakes, not a security boundary.",
  builtIn: "Built in",
  builtInSource: "Brownie adds these",
  // The editor's live preview, before the rule as it will be stored (as typed, never `~/` expanded).
  previewAdd: "Adds",
  previewSave: "Saves as",
  unreadable: "Couldn't read antigravity.json. Fix the file to change these.",
  // The editor's errors are `agyRuleProblem`'s (shared), which says these two; they're here as the copy of record.
  glob: "Use a folder path, not a glob.",
  tilde: "Use ~/ or an absolute path.",
  // Accessible names only (never shown), after Codex's "Add/Edit forbidden command". CPO-approved.
  addLabel: "Add deny rule",
  editLabel: "Edit deny rule",
  actionLabel: "Action",
} as const;

/** The Browser setting's section (browser spec §8.7, design B10): "sign in", never "login". */
export const BROWSER_SETTING_COPY = {
  title: "Browser",
  label: "Browser",
  note: "A browser of its own, for sign-ins and web work. About 600 MB of memory while awake.",
  turningOff: "Its browser closes. Its sign-ins are kept for when you turn it back on.",
  addProxy: "Add a proxy",
  removeProxy: "Remove proxy",
  server: "Server",
  serverPlaceholder: "socks5://proxy.example.com:1080",
  serverNote: "http:// or socks5://, then host:port",
  username: "Username",
  usernameNote: "Optional.",
  password: "Password",
  passwordNote: "A team secret, used only by the browser.",
  pickSecret: "Pick a secret",
  none: "None",
  on: "On",
  off: "Off",
} as const;

/** The Docker inside setting's section (T-11 spec §8.1, CPO copy). Drafted strings are marked in the PR. */
export const DOCKER_SETTING_COPY = {
  title: "Docker inside",
  label: "Docker inside",
  note: "Its own Docker for tests and builds.",
  /** `who` is "@handle" on an agent's page, "the agent" on a profile's. */
  turningOff: (who: string) =>
    `Its inner containers stop. Its Docker data is kept; turn this on again and ask ${who} to prune, or delete the folder on the host.`,
  /** The profile editor has no agent to name. */
  anyAgent: "the agent",
  /** The runner isn't sandboxed (design D4, CPO-approved). */
  unsandboxedOff: "Agents on Host runners use the machine's own Docker.",
  unsandboxedOn: "Ignored on Host runners.",
  heldReason: (runner: string) => `Needs Sysbox on ${runner}.`,
  noSysbox: "This host has no Sysbox; it starts without Docker inside.",
  couldntCheck: "This host's Docker couldn't be checked; it starts without Docker inside.",
  noEngine:
    "The image has no Docker Engine, so the last start ran without Docker inside. Change the image in Run settings → Image.",
  /** The part of `noEngine` that links to the Run settings section. */
  noEngineLink: "Run settings → Image",
  didntStart: "Docker inside didn't start last time; see the agent's session.",
  docsLink: "How to install Sysbox",
  docsUrl: "https://runbrownie.com/self-hosting/docker-inside/",
  on: "On",
  off: "Off",
  dataLabel: "Docker data",
  /** Under the size, when the setting is saved off and the data is kept. */
  reclaim: (who: string) => `To free it, turn Docker inside on again and ask ${who} to prune.`,
  notMeasured: "Not measured",
} as const;
