import type { AcpMcpServer, HarnessDriver } from "@brownie/harness";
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
import type { SignInState } from "../credentials/sign-in-lost.ts";
import type { DriveClient } from "../drive/client.ts";

export type VerifyResult =
  | { ok: true }
  | {
      ok: false;
      kind: "rejected" | "unreachable";
      message: string;
      /** A lost Google sign-in: the etag of the token file found lost (missing: no file), so only it is marked. */
      accountEtag?: string;
      /** The drive refused the account's file: it says nothing about the credential, so nothing is recorded. */
      refused?: true;
    };

/**
 * A credential as Brownie stores it: its kind (per harness) and its decrypted value. A ChatGPT sign-in has no `value`:
 * its tokens live in the account's file on the drive (`/accounts/chatgpt/<accountKey>/auth.json`, runners spec §10.3).
 */
export type ResolvedCredential = { kind: string; value?: string; accountKey?: string };

/**
 * What a credential becomes in a harness process: env (runners spec §10). Nothing is written for it here: a ChatGPT
 * sign-in reaches Codex through its account file's link, which the start's prepare keeps (`WorkspaceContext.credential`).
 */
export type CredentialDelivery = {
  env: Record<string, string>;
  /**
   * Env names the harness must not see, whatever the yaml `env:` calls them (the other credential's variable). A pattern
   * hides every name it matches (Antigravity: `GOOGLE_*` and `GEMINI_*`).
   */
  unset?: (string | RegExp)[];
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
  /** The drive, with a token for the agent's folder: every write goes through it, but for the account's file. */
  drive: DriveClient;
  /** The drive, with a token for the folder of the sign-in's account; absent for any other credential. */
  accountDrive?: DriveClient;
  /** The workspace owner's folder, `/agents/<owner ref>`. */
  agentFolder: string;
  /** This process's config folder (Claude: its `CLAUDE_CONFIG_DIR`; Codex: its `CODEX_HOME`), under `agentFolder`. */
  configFolder: string;
  /** Where the runner mounts the drive (Docker `/home/agent/brownie`, Host `~/.brownie/drive/<ref>`). */
  driveRoot: string;
  /** The process's cwd on the runner. */
  cwd: string;
  /** Writes a generated file: the agent and its managers read it, nobody but the server writes it (spec §7.3). */
  writeGenerated(path: string, text: string): Promise<void>;
  /** The effective skills, resolved and checked. */
  skills: LinkedSkill[];
  /** The credential the process runs on, without its value: a ChatGPT sign-in names its account (spec §10.3). */
  credential: { kind: string; accountKey?: string };
  /** Where a harness reports what a start repaired (a ChatGPT link restored). Never given a secret. */
  log: { info(o: object, msg: string): void };
  handle: string;
  effective: Effective;
  mcpUrl: string;
  /** The absolute `bwn` path the process sees (Docker: the image's; Host: the server's launcher): a wrapped MCP
   *  server's command (spec §5.5). */
  bwnPath: string;
  /** The runner user's home: Docker `/home/agent`, Host the host user's; what an Antigravity deny rule's `~/` expands to. */
  home: string;
  /** An SSH Host's real home (the user's, where `.brownie/homes` lives), beside `home` the process runs with. */
  realHome?: string;
};

/** What a harness's `prepareWorkspace` returns: the env it adds to the process, and where its files are on the runner. */
export type PreparedWorkspace = {
  env: Record<string, string>;
  skillsDir: string;
  configDir: string;
  /** The MCP servers the generated config left out for a secret reference (spec §5.5); the start posts them as a notice. */
  mcpLeftOut: { server: string; message: string }[];
  /**
   * A sign-in agent's account file's etag as this start read it (runners spec §10.3: ChatGPT's `auth.json`; T-23 §8: a
   * Google token file): a later failure is weighed by it.
   */
  accountEtag?: string;
  /** The MCP servers an ACP harness takes per session (Antigravity); the start passes them into the runtime spec. */
  sessionMcpServers?: AcpMcpServer[];
};

/** What an Antigravity customization file would add beside Brownie's own (Antigravity spec §3.1). */
export type AgyCustomizationKind =
  | "hooks"
  | "MCP servers"
  | "agents"
  | "plugins"
  | "environment variables";

/** One `dockerHomeScrub` entry: a path under `$HOME`, and what it would add when it is a customization (told). */
export type HomeScrubEntry = { path: string; adds?: AgyCustomizationKind };

/** Why Codex couldn't refresh a ChatGPT sign-in, from its fixed words (`classifyCodexCredentialError`). */
export type RefreshFailure = "expired" | "reused" | "revoked" | "other";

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
    name: "claude" | "codex" | "agy";
    /** The path on the host (`BROWNIE_CLAUDE_BIN`, `BROWNIE_CODEX_BIN`, `BROWNIE_AGY_BIN`). */
    host: string;
    /** The path in the image (`BROWNIE_DOCKER_CLAUDE_BIN`, `BROWNIE_DOCKER_CODEX_BIN`, `BROWNIE_DOCKER_AGY_BIN`). */
    docker: string;
    /** The image label that carries the harness's version. */
    imageLabel: "io.brownie.claude.version" | "io.brownie.codex.version" | "io.brownie.agy.version";
  };
  harnessCapabilities: HarnessCapabilities;
  credentialKinds: readonly CredentialKind[];
  /** The harness-owned files in `config/`. */
  configFiles: readonly string[];
  /** The commands the menu lists and input classification knows before the agent's first start; none for a harness with no slash commands. */
  preStartCommands: readonly Command[];
  /** `credential`: the credential the list is for, by name (Codex lists per credential, runners spec §12.3). */
  models(credential?: string): Promise<ModelInfo[]>;
  efforts(model?: string): readonly string[];
  deliverCredential(c: ResolvedCredential): CredentialDelivery;
  /**
   * Whether a final `error` event is the credential's fault, in the words the agent's Errored state shows (spec §8.3).
   * Undefined: an ordinary error. `rejected`: the credential is marked rejected. `retryOnce`: the first such failure
   * restarts the agent silently (a sign-in whose tokens Codex refreshes); the second shows the message. `lostSignIn`:
   * the ChatGPT sign-in of this account is already marked lost (runners spec §10.3): the agent gets its notice and the
   * account its Inbox item, and nothing retries it. `refreshFailed`: Codex says it couldn't refresh the sign-in; the
   * runtime weighs that against the account file (`SignInLost.confirm`) before anything is marked. `unmatched`: an
   * auth failure of a sign-in that isn't a lost one, logged under this name.
   */
  classifyCredentialError?(
    e: Extract<HarnessEvent, { type: "error" }>,
    who: {
      handle: string;
      credential?: {
        kind: string;
        name: string;
        /** A ChatGPT sign-in's account, as the server finds it when the error comes. */
        account?: { key: string } & SignInState;
      };
    },
  ):
    | {
        message: string;
        rejected: boolean;
        retryOnce?: boolean;
        lostSignIn?: string;
        refreshFailed?: { account: string; reason: RefreshFailure };
        unmatched?: "chatgpt.account_mismatch" | "chatgpt.auth_unmatched";
      }
    | undefined;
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
   * Files and folders under the container user's home the harness reads by itself, removed before the first live
   * process of a workspace starts on Docker (Codex's user-scope `.agents/skills`, spec §13.2; Antigravity's
   * customizations, Antigravity spec §3.1). An entry with `adds` is told in a `home_scrubbed` notice when it was removed,
   * and refuses a start that joins a live workspace while it exists. The host user's home is never touched.
   */
  dockerHomeScrub?: readonly HomeScrubEntry[];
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
