import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Mount } from "@brownie/harness";
import type { ProfileConfig } from "@brownie/shared";
import type { Effective } from "../agents/config-resolver.ts";
import { FieldError } from "../errors.ts";
import { FIELD_MSG } from "../field-messages.ts";
import type { CredentialFile, HarnessRegistry } from "../harnesses/types.ts";
import { canon } from "../library/forbidden.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import type { DockerData } from "../runtime/docker/docker-data.ts";
import { profileTargets, writeTargets } from "./files.ts";
import {
  buildInstructions,
  type ManagerRef,
  type Mentioned,
  type OrgEntry,
  type OrgHuman,
  type Writer,
} from "./instructions.ts";
import {
  linkProjects,
  refuseOwnClash,
  resolveBundledSkills,
  resolveSkills,
  scanBundledSkills,
} from "./links.ts";
import type { KeyedMutex } from "./lock.ts";
import {
  buildMounts,
  CLI_BUNDLE_TARGET,
  checkMounts,
  dockerSocketPaths,
  type MountCheckContext,
} from "./mounts.ts";
import {
  agentConfigDir,
  agentStateDir,
  agentWorkdir,
  claudeConfigDirOf,
  codexHomeOf,
  hostBinDir,
  kitsDir,
  workspaceKeysDir,
} from "./paths.ts";
import { SafeFs } from "./safe-fs.ts";

export interface PrepareInput {
  /** The directory key: the workdir, the state dir and the lock are named by it, so a rename keeps them. The workspace owner's ref. */
  ref: string;
  /**
   * This process's own folder in the workdir (its config dir or `CODEX_HOME`): the instruction file is written in it.
   * The owner's start passes its own (`.claude-config`, `.codex-home`); a session passes its session folder's.
   */
  processDir: string;
  /** The agent's handle at this start (the system prompt names it). */
  handle: string;
  /** The agent as CLAUDE.md names it: a mention with its current handle. */
  self: Mentioned;
  displayName: string;
  description: string;
  /** What this start runs with: the agent's files, and its persona (spec §7). */
  effective: Effective;
  /**
   * The workload runs from an image (the runner's `capabilities.image`): the process sees the bundle's `bwn`, and the
   * binds are checked mounts. Else the host's `bwn`, and links.
   */
  fromImage: boolean;
  manager: ManagerRef;
  grants: { name: string; hostPath: string }[];
  peers: OrgEntry[];
  reports: OrgEntry[];
  humans: OrgHuman[];
  /** The agent listener's MCP endpoint as this agent reaches it (local loopback, or the Docker agentUrl). */
  mcpUrl: string;
  kind: "persistent" | "ephemeral" | "session";
  /** A spawned agent's spawner; null for a persistent agent. */
  spawner: Mentioned | null;
  /** Set for an agent that holds the spawn tools (S7 §11.3). */
  spawning: boolean;
  /** Set for a persistent agent (S9 §10.5); absent means none. */
  scheduling?: { zone: string; maxSchedules: number; minGapMinutes: number } | null;
  /** The secrets this start actually passes (a spawned agent's are intersected with its spawner's). */
  secretNames: string[];
  /** The agent that last wrote this agent's own description, or null (I7 §10). */
  descriptionWrittenBy: Writer | null;
  /** The Browser setting is on: the instructions carry the browser lines (browser spec §13). */
  browser?: boolean;
  /** Set for a Chief of Staff: the human it works for (its built-in instructions, spec §3.4). */
  chiefOfStaff: { ownerName: string } | null;
  /** What the adapter wrote for the credential (Codex: its key file): mounted into a workload from an image, else linked. */
  credentialFiles?: CredentialFile[];
}

/** What `seedWorkspace` checks: the prepare input minus what only a start knows, plus the profile's config. */
export type SeedCheck = Omit<
  PrepareInput,
  | "ref"
  | "processDir"
  | "credentialFiles"
  | "effective"
  | "fromImage"
  | "self"
  | "mcpUrl"
  | "peers"
  | "reports"
  | "humans"
  | "kind"
  | "spawner"
  | "spawning"
  | "scheduling"
  | "secretNames"
  | "descriptionWrittenBy"
  | "browser"
  | "chiefOfStaff"
> & { config: Pick<ProfileConfig, "harness" | "skills"> };

/** The profile an agent is created from: its folder (`files/` goes into the workspace). */
export interface ProfileSource {
  dir: string;
}

export class Workspace {
  /** Callers lock on the agent's ref (unique, immutable), so the lock can be taken before the agent row exists. */
  readonly lock: KeyedMutex;
  private readonly serverEnv: NodeJS.ProcessEnv;
  private readonly log: { warn: (o: object, msg: string) => void };

  constructor(
    private readonly d: {
      brownieHome: string;
      /** Every listed skill resolves through the Library at a start (spec §6.4). */
      library: Pick<LibraryIndex, "resolveSkill" | "linkPrefixes">;
      /** The adapters: each writes its harness's part of a workspace. */
      harnesses: HarnessRegistry;
      /** The CLI bundle mounted read-only into Docker agents (spec §11.6). */
      cliBundle: string;
      /** Docker inside agents' folders are emptied through the helper container (T-11 spec §6.6). */
      dockerData?: Pick<DockerData, "hasFolder" | "emptyAgentFolders">;
      serverEnv?: NodeJS.ProcessEnv;
      lock: KeyedMutex;
      log?: { warn: (o: object, msg: string) => void };
    },
  ) {
    this.lock = d.lock;
    this.serverEnv = d.serverEnv ?? process.env;
    this.log = d.log ?? { warn: () => {} };
  }

  /** Where a skill link may point for the drop-unlisted pass: the Library's prefixes, `<config>/skills`, `kits/`. */
  private async skillPrefixes(agentConfig: string): Promise<string[]> {
    return [
      ...(await this.d.library.linkPrefixes()),
      path.join(await canon(agentConfig), "skills"),
      await canon(kitsDir(this.d.brownieHome)),
    ];
  }

  workdir(ref: string): string {
    return agentWorkdir(this.d.brownieHome, ref);
  }

  /**
   * Claims `agents/<ref>/workspace` (non-recursive mkdir; EEXIST → FieldError("handle", …, "folder_exists")), copies
   * the profile's `files/` into it (none without a profile), creates an empty `AGENTS.md` (the agent's own notes: its persona is
   * its `persona.md` document, spec §8.4) and checks the skill and project links a start will make. Runs after the config
   * store wrote `config/`, so the bundled skills are checked where a start takes them from.
   */
  async seedWorkspace(ref: string, profile: ProfileSource | null, check: SeedCheck): Promise<void> {
    const workdir = this.workdir(ref);
    await mkdir(path.dirname(workdir), { recursive: true });
    try {
      await mkdir(workdir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new FieldError("handle", FIELD_MSG.handleFolderExists, "folder_exists");
      }
      throw err;
    }
    const adapter = this.d.harnesses.get(check.config.harness);
    // A new workspace is its owner's: the owner's process dir (`ref` is the owner's ref).
    const processDir = adapter.processDir(workdir, ref, true);
    const safe = new SafeFs(workdir);
    // `files/` can't hold an AGENTS.md (profile validation refuses it), so the notes file is always a new, empty one.
    if (profile) await writeTargets(workdir, await profileTargets(profile.dir));
    await safe.writeFile("AGENTS.md", "");
    await safe.mkdirp(path.relative(workdir, processDir));
    // The agent's own skills; its kits' are resolved and linked at each start (spec §7.2).
    const skills = await resolveSkills(this.d.library, check.config.skills);
    const agentConfig = agentConfigDir(this.d.brownieHome, ref);
    const bundled = await scanBundledSkills(agentConfig);
    refuseOwnClash(check.config.skills, bundled);
    await adapter.prepareWorkspace({
      workdir,
      processDir,
      safe,
      skills,
      bundled,
      skillPrefixes: await this.skillPrefixes(agentConfig),
      checkOnly: true,
    });
    await linkProjects(workdir, check.grants, { checkOnly: true });
  }

  /** Removes a workspace this process created (only call after a successful seedWorkspace claim).
   *  Never follows a link the folder holds (or a link in its place). */
  async discard(ref: string): Promise<void> {
    await new SafeFs(this.workdir(ref)).removeAll();
  }

  /**
   * S7 §10.3 step 3: a terminated agent's workspace after the grace. The one Workspace method that takes the lock
   * itself: under `lock.run(ref)` it re-reads the pin (`stillUnpinned`; the pin route takes the same lock, so a pin
   * that returned success always keeps the workspace), then removes the workdir (`.claude-config` and its session
   * JSONL included) and Brownie's state for it, each through `SafeFs.removeAll` (a link is removed as a link,
   * never followed), then records the deletion (`markDeleted`) before the lock is released. False when pinned. An agent
   * with a Docker data folder has its folders emptied by the helper container first (T-11 spec §6.6: inner root's
   * subfolders); a failed helper throws, and nothing is marked deleted. A removal that fails with EACCES/EPERM (root-owned leftovers
   * when the Docker data folder is already gone) falls back to the same helper.
   */
  async deleteWorkspace(
    ref: string,
    stillUnpinned: () => Promise<boolean>,
    markDeleted: () => Promise<void>,
  ): Promise<boolean> {
    return this.lock.run(ref, async () => {
      if (!(await stillUnpinned())) return false;
      if (this.d.dockerData && (await this.d.dockerData.hasFolder(ref)))
        await this.d.dockerData.emptyAgentFolders(ref);
      // B1: the workspace's own state folder (its Codex `keys/`) goes with it.
      const workspaceState = path.dirname(workspaceKeysDir(this.d.brownieHome, ref));
      for (const dir of [
        this.workdir(ref),
        agentStateDir(this.d.brownieHome, ref),
        workspaceState,
      ]) {
        try {
          await new SafeFs(dir).removeAll();
        } catch (err) {
          // Root-owned leftovers (the operator already deleted the Docker data folder, spec §6.7 Q5, so no folder
          // triggered the helper above): the helper empties them, then the folder itself goes.
          const code = (err as NodeJS.ErrnoException).code;
          if (!this.d.dockerData || (code !== "EACCES" && code !== "EPERM")) throw err;
          await this.d.dockerData.emptyAgentFolders(ref);
          await new SafeFs(dir).removeAll();
        }
      }
      await markDeleted();
      return true;
    });
  }

  /**
   * B3 §8.5: a deleted session's own files in its owner's workspace, each by its absolute path through `SafeFs`: its
   * per-process dirs (Claude's holds its snapshot, Codex's its copied rollout; a link inside, such as the shared memory
   * link, is removed, never followed) and its key file. Nothing else of the workspace. Callers hold `lock.run(ownerRef)`.
   */
  async removeSessionFiles(ownerRef: string, sessionRef: string): Promise<void> {
    const workdir = this.workdir(ownerRef);
    const safe = new SafeFs(workdir);
    for (const dir of [
      claudeConfigDirOf(workdir, sessionRef, false),
      codexHomeOf(workdir, sessionRef, false),
    ])
      await safe.remove(path.relative(workdir, dir));
    await new SafeFs(workspaceKeysDir(this.d.brownieHome, ownerRef)).remove(`${sessionRef}.json`);
  }

  /**
   * Lock contract: no Workspace method takes a lock itself except `deleteWorkspace`. Callers must hold
   * `lock.run(ref, …)` around seedWorkspace and prepare (createPrepareStart does so for prepare).
   */
  async prepare(i: PrepareInput): Promise<{
    workdir: string;
    configDir: string;
    mounts: Mount[];
    /** The env the harness's adapter names for the process (Claude Code: its config dir). */
    env: Record<string, string>;
    /** Docker only: the context `mounts` passed `checkMounts` with, for the pre-start re-check. */
    mountCheck?: MountCheckContext;
    /** The MCP servers the harness's config left out for a secret reference (spec §5.5). */
    mcpLeftOut: { server: string; message: string }[];
  }> {
    const workdir = this.workdir(i.ref);
    const safe = new SafeFs(workdir);
    const { config } = i.effective;
    // Spec 7.3 step 3, in this order: link the skills, then check and scrub the agent's own folders.
    // The skills are the effective map's winners (spec §7.2: default kit, kits as listed, own; the last layer wins
    // per name), so a bundled skill that lost to a later layer's Library skill is neither linked nor mounted.
    const agentConfig = agentConfigDir(this.d.brownieHome, i.ref);
    // The agent's own config/ layout is checked first (a link in it names its own error), as is a clash inside it.
    refuseOwnClash(config.skills, await scanBundledSkills(agentConfig));
    const winners = i.effective.capabilities.skills;
    const skills = await resolveSkills(
      this.d.library,
      winners.filter((e) => e.value.kind === "library").map((e) => e.key),
    );
    // Review Focus 4: every bundled winner is re-checked now (lstat + realpath), not trusted from the scan.
    const bundled = await resolveBundledSkills(
      this.d.brownieHome,
      i.ref,
      winners.flatMap((e) =>
        e.value.kind === "bundled" && e.value.dir !== undefined
          ? [{ name: e.key, dir: e.value.dir, source: e.source }]
          : [],
      ),
    );
    // The harness writes its part (skills, scrub and checks, settings, MCP) and names its env; the project links
    // follow it (they used to sit between the checks and the settings: a start that fails either way writes nothing
    // the next start doesn't rewrite).
    const adapter = this.d.harnesses.get(config.harness);
    const processDir = i.processDir;
    const prepared = await adapter.prepareWorkspace({
      workdir,
      processDir,
      safe,
      skills,
      bundled,
      skillPrefixes: await this.skillPrefixes(agentConfig),
      handle: i.handle,
      effective: i.effective,
      grants: i.grants,
      mcpUrl: i.mcpUrl,
      // Absolute, so a wrapped MCP server never resolves `bwn` on a PATH (spec §5.5).
      bwnPath: i.fromImage ? CLI_BUNDLE_TARGET : path.join(hostBinDir(this.d.brownieHome), "bwn"),
      credentialFiles: i.credentialFiles ?? [],
      fromImage: i.fromImage,
    });
    await linkProjects(workdir, i.grants);
    const grantedPaths = i.grants.map((g) => g.hostPath);
    await safe.writeFile(
      path.relative(workdir, adapter.contextFile(processDir)),
      buildInstructions(
        {
          self: i.self,
          displayName: i.displayName,
          description: i.description,
          persona: i.effective.persona,
          manager: i.manager,
          workdir,
          projects: i.grants,
          secretNames: i.secretNames,
          peers: i.peers,
          reports: i.reports,
          humans: i.humans,
          kind: i.kind,
          spawner: i.spawner,
          spawning: i.spawning,
          scheduling: i.scheduling ?? null,
          descriptionWrittenBy: i.descriptionWrittenBy,
          browser: i.browser === true,
          fromImage: i.fromImage,
          chiefOfStaff: i.chiefOfStaff,
        },
        { label: adapter.label, caps: adapter.harnessCapabilities, ...adapter.instructions },
      ),
    );
    // Spec §11.4, §10.3: mounts come only from Brownie-owned inputs (the agent's config/, its carried kits' skill
    // folders and the Library), and only workspace/ is writable: config/ and kits/ themselves are never mounted.
    const mountInputs = {
      workdir,
      grantedPaths,
      skillPaths: skills.map((s) => s.dir),
      bundledSkillPaths: bundled.map((s) => s.realDir),
      cliBundle: this.d.cliBundle,
    };
    const credentialFiles = i.credentialFiles ?? [];
    const mounts = [
      ...buildMounts(mountInputs),
      // The one part of `state/` an agent's container sees (spec §8.1): an account's file or the workspace's Codex
      // `keys/` folder (the same for every process of the workspace), checked by exact path in `checkMounts`.
      ...credentialFiles.map((f) => ({
        source: f.hostPath,
        target: f.mountTarget,
        readOnly: f.readOnly,
      })),
    ];
    // A workload not from an image ignores mounts. One from an image fails closed on any refused mount and gets the
    // checked (realpath) mounts plus the context, so the launcher re-checks right before each
    // container create/start (checkMounts' doc comment).
    if (i.fromImage) {
      const home = os.homedir();
      const mountCheck: MountCheckContext = {
        ...mountInputs,
        credentialFiles,
        configDir: agentConfig,
        kits: ["default", ...config.kits],
        brownieHome: this.d.brownieHome,
        home,
        dockerSockets: dockerSocketPaths(this.serverEnv, home),
      };
      return {
        workdir,
        configDir: prepared.configDir,
        mounts: await checkMounts(mounts, mountCheck),
        env: prepared.env,
        mountCheck,
        mcpLeftOut: prepared.mcpLeftOut,
      };
    }
    return {
      workdir,
      configDir: prepared.configDir,
      mounts,
      env: prepared.env,
      mcpLeftOut: prepared.mcpLeftOut,
    };
  }
}
