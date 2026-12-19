import type { HarnessDriver } from "@brownie/harness";
import type {
  Capabilities,
  Command,
  CredentialKind,
  HarnessCapabilities,
  HarnessEvent,
  HarnessId,
  ProfileIssue,
} from "@brownie/shared";
import type { Effective } from "../agents/config-resolver.ts";
import type { DriveClient } from "../drive/client.ts";

export type VerifyResult =
  | { ok: true }
  | { ok: false; kind: "rejected" | "unreachable"; message: string };

/** A credential as Brownie stores it: its kind (per harness) and its decrypted value. */
/** `value` is absent for a ChatGPT sign-in: its tokens live in the account's auth.json, not the database. */
/** `accountKey` names a ChatGPT account (`state/credentials/codex/<key>/auth.json`); such a credential has no `value`. */
export type ResolvedCredential = { kind: string; value?: string; accountKey?: string };

/** A credential file the adapter wrote on the host (outside the workspace) and where the harness expects to read it. */
export type CredentialFile = {
  hostPath: string;
  mountTarget: string;
  /** Whether the Docker bind mount is read-only (an API key is; a login the harness refreshes would not be). */
  readOnly: boolean;
  /** True for a host-owned ChatGPT account file shared by every agent on that credential (not written per agent):
   *  `checkMounts` allows it only at exactly `state/credentials/codex/<account id>/auth.json`. */
  account?: boolean;
  /** Set for a folder of per-process key files (a Codex workspace's `keys/`, mounted once for every process):
   *  `file` is this process's file in it, and `link` the path linked to it (Docker: through the mount; local: on the
   *  host). `checkMounts` allows the folder only read-only at exactly `state/workspaces/<owner ref>/keys`. */
  keys?: { file: string; link: string };
};

/** What a credential becomes in a harness process: env variables and/or files (spec §8). Claude Code: env only. */
export type CredentialDelivery = {
  env: Record<string, string>;
  /** Files already written by the adapter, each bind-mounted (Docker) or symlinked (local) at `mountTarget`. */
  files: CredentialFile[];
  /** Env names the harness must not see, whatever a secret or the yaml `env:` calls them (the other credential's variable). */
  unset?: string[];
};

/** A model a harness offers. `efforts` and `defaultEffort` are the model's own (Codex's `model/list`); Claude lists none. */
export type ModelInfo = {
  id: string;
  label?: string;
  default?: boolean;
  efforts?: string[];
  defaultEffort?: string;
};

/** A skill a start links (spec §7.3): the effective map's winner and its drive folder. `own` is in the agent's folder. */
export type LinkedSkill = { name: string; dir: string; own: boolean };

/**
 * What a harness needs to write its part of a start's files (runners spec §7.6). Every path in it is a drive path
 * except `driveRoot` and `cwd`, which are where the runner shows them: a drive path `p` is `<driveRoot><p>` there.
 */
export type WorkspaceContext = {
  /** The drive, with the admin token: every write goes through it. */
  drive: DriveClient;
  /** The workspace owner's folder, `/agents/<owner ref>`. */
  agentFolder: string;
  /** This process's config folder (Claude: its `CLAUDE_CONFIG_DIR`; Codex: its `CODEX_HOME`), under `agentFolder`. */
  configFolder: string;
  /** Where the runner mounts the drive (Docker `/home/agent/brownie`, Host `~/brownie/<ref>`). */
  driveRoot: string;
  /** The process's cwd on the runner. */
  cwd: string;
  /** Writes a generated file: the agent and its managers read it, nobody but the server writes it (spec §7.3). */
  writeGenerated(path: string, text: string): Promise<void>;
  /** The effective skills, resolved and checked. */
  skills: LinkedSkill[];
  handle: string;
  effective: Effective;
  grants: { name: string; hostPath: string }[];
  mcpUrl: string;
  /** The absolute `bwn` path the process sees (Docker: the image's; Host: the server's launcher): a wrapped MCP
   *  server's command (spec §5.5). */
  bwnPath: string;
};

/** What a harness's `prepareWorkspace` returns: the env it adds to the process, and where its files are on the runner. */
export type PreparedWorkspace = {
  env: Record<string, string>;
  skillsDir: string;
  configDir: string;
  /** The MCP servers the generated config left out for a secret reference (spec §5.5); the start posts them as a notice. */
  mcpLeftOut: { server: string; message: string }[];
};

/** The harness's own lines in the generated instructions: no builder session names a harness. */
export type InstructionLines = {
  /**
   * How the agent's notes reach every session (spec §7.6): `import` names them with an `@<path>` line (Claude Code);
   * `inline` copies them in under "Your notes" (Codex), except where the cwd is the agent's folder and the harness
   * reads them there by itself (a Host runner).
   */
  notesBy: "import" | "inline";
  /** Appended to the working-directory line (Claude Code: a workdir CLAUDE.md isn't loaded). */
  workdirNote?: string;
  /** Lines added at the end of "Your workspace" (Codex: the policy and `request_user_input` notes). */
  notes?: readonly string[];
};

/** One harness (spec §6.2): everything Brownie does differently per harness lives behind this. */
export interface HarnessAdapter {
  id: HarnessId;
  /** "Claude Code": plain muted text in the UI. */
  label: string;
  binary: {
    /** The executable's name: what `/proc/<pid>/comm` must read before terminate signals a pid. */
    name: "claude" | "codex";
    /** The path on the host (`BROWNIE_CLAUDE_BIN`, `BROWNIE_CODEX_BIN`). */
    host: string;
    /** The path in the image (`BROWNIE_DOCKER_CLAUDE_BIN`, `BROWNIE_DOCKER_CODEX_BIN`). */
    docker: string;
    /** The image label that carries the harness's version. */
    imageLabel: "io.brownie.claude.version" | "io.brownie.codex.version";
  };
  harnessCapabilities: HarnessCapabilities;
  credentialKinds: readonly CredentialKind[];
  /** The harness-owned files in `config/`. */
  configFiles: readonly string[];
  /** The commands the menu lists and input classification knows before the agent's first start; none for a harness with no slash commands. */
  preStartCommands: readonly Command[];
  models(): Promise<ModelInfo[]>;
  efforts(model?: string): readonly string[];
  /** `where` is what a file-delivering harness needs (Codex writes `state/workspaces/<ownerRef>/keys/<ref>.json`);
   *  env-only adapters ignore it. `ownerRef` is the workspace owner's ref (the process's own in B1). */
  deliverCredential(
    c: ResolvedCredential,
    where: { ref: string; ownerRef: string; workdir: string; processDir: string },
  ): CredentialDelivery;
  /** Takes back what `deliverCredential` wrote for this one process: `stop` empties it, `remove` (terminate, archive)
   *  deletes it. Another process's file in the same workspace is never touched. */
  releaseCredential?(i: { ref: string; ownerRef: string; how: "stop" | "remove" }): Promise<void>;
  /**
   * Whether a final `error` event is the credential's fault, in the words the agent's Errored state shows (spec §8.3).
   * Undefined: an ordinary error. `rejected`: the credential is marked rejected. `retryOnce`: the first such failure
   * restarts the agent silently (a sign-in whose tokens Codex refreshes); the second shows the message.
   */
  classifyCredentialError?(
    e: Extract<HarnessEvent, { type: "error" }>,
    who: { handle: string; credential?: { kind: string; name: string } },
  ): { message: string; rejected: boolean; retryOnce?: boolean } | undefined;
  verifyCredential(kind: string, value: string): Promise<VerifyResult>;
  driver: HarnessDriver;
  /** Writes the harness's files into the workspace (skills, settings, MCP) and names the env it needs. */
  prepareWorkspace(ctx: WorkspaceContext): Promise<PreparedWorkspace>;
  /**
   * What this harness can't run in the effective config, shown as issues in Configure (Codex: an MCP server whose header
   * it can't express). Undefined: nothing to add. The start refuses the same things. `env` names the granted secrets,
   * whose MCP references are wrapped or left out rather than refused (spec §5.5).
   */
  configIssues?(effective: {
    mcpServers: Capabilities["mcpServers"];
    env: Capabilities["env"];
  }): ProfileIssue[];
  /** This process's own folder in the owner's workdir: `owner` keeps the bare name, a session's is suffixed with its ref. */
  processDir(workdir: string, ref: string, owner: boolean): string;
  /** Where the generated instructions go: in the process's own folder. */
  contextFile(processDir: string): string;
  /**
   * Folders under the container user's home the harness reads by itself, emptied before each Docker start (Codex's
   * user-scope `.agents/skills`, spec §13.2). The host user's home (local runtime) is never touched.
   */
  dockerHomeScrub?: readonly string[];
  /** What the harness adds to the generated instructions' "Your workspace" (spec §15). */
  instructions: InstructionLines;
  /** Whether a failed `--resume` can never succeed on retry (the session is gone, or its history is unusable). */
  isResumeUnrecoverable(e: Extract<HarnessEvent, { type: "error" }>): boolean;
}

/** The parts of an adapter a test may replace. */
export type HarnessOverrides = Partial<
  Record<
    HarnessId,
    Partial<Pick<HarnessAdapter, "driver" | "verifyCredential" | "harnessCapabilities">>
  >
>;

/** What the boot probe reads: the Docker image's labels, when Docker answers. */
export interface ImageLabels {
  imageId(ref: string): Promise<string | undefined>;
  imageLabel(ref: string, label: string): Promise<string | undefined>;
}

export interface HarnessRegistry {
  get(id: HarnessId): HarnessAdapter;
  all(): HarnessAdapter[];
  /** Whether the harness answered the boot probe (false before `probe()` has run). */
  installed(id: HarnessId): boolean;
  /** Runs once at boot; the result lives for the process. Never throws. */
  probe(): Promise<void>;
}
