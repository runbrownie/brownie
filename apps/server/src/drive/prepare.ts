import type { AcpMcpServer } from "@brownie/harness";
import type { SignInKind } from "@brownie/shared";
import { type Effective, KIT_INVALID_START } from "../agents/config-resolver.ts";
import type {
  HarnessAdapter,
  HarnessRegistry,
  LinkedSkill,
  WorkspaceContext,
} from "../harnesses/types.ts";
import { type LibraryIndex, skillProblem } from "../library/library-index.ts";
import { AccountLostError, WorkspaceError } from "../workspace/errors.ts";
import {
  buildInstructions,
  type InstructionsInput,
  type ManagerRef,
  type Mentioned,
  type OrgEntry,
  type OrgHuman,
  type Writer,
} from "../workspace/instructions.ts";
import {
  type AclEntry,
  DRIVE_LINK_LEADS_OUT,
  DRIVE_OUTSIDE_FOLDER,
  type DriveClient,
  DriveError,
  noAnswer,
} from "./client.ts";
import { onRunner, removeLinkedFolder } from "./folders.ts";
import { accountFolder, agentFolder, agyAccountFolder, kitSkillFolder } from "./layout.ts";

export interface PrepareInput {
  /** The workspace owner: its folder holds every config folder of the workspace, and its subject reads them. */
  ownerId: string;
  ownerRef: string;
  /** The process's own ref: a session's config folders are suffixed with it, the owner's keep their bare names. */
  ref: string;
  owner: boolean;
  /** Where the process works and sees the drive on its runner (`RunnerIsolation.paths`). */
  cwd: string;
  driveRoot: string;
  /** The absolute `bwn` the process sees (a wrapped MCP server's command, spec §5.5). */
  bwnPath: string;
  /** The runner user's home (`RunnerIsolation.paths`): a deny rule's `~/` on this runner (Antigravity spec §7). */
  home: string;
  /** An SSH Host's real home, beside `home` (`WorkloadPaths.realHome`). */
  realHome?: string;
  /** The agent's handle at this start (the system prompt names it). */
  handle: string;
  /** The agent as the instructions name it: a mention with its current handle. */
  self: Mentioned;
  displayName: string;
  description: string;
  /** What this start runs with: the agent's files, and its persona (spec §7). */
  effective: Effective;
  /** The workload runs from an image (the runner's `capabilities.image`): the instructions' tools line. */
  fromImage: boolean;
  manager: ManagerRef;
  peers: OrgEntry[];
  reports: OrgEntry[];
  humans: OrgHuman[];
  /** The shared folders the instructions name (`InstructionsInput.shared`). */
  shared: InstructionsInput["shared"];
  /** The agent listener's MCP endpoint as this agent reaches it. */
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
  /** The credential the process runs on, without its value: a ChatGPT sign-in gets its account link (spec §10.3). */
  credential: { kind: string; accountKey?: string };
  /** Set for a Chief of Staff: the human it works for (its built-in instructions, spec §3.4). */
  chiefOfStaff: { ownerName: string } | null;
}

/** What a start's files come to: the env the harness adds, and where its files are on the runner. */
export type Prepared = {
  env: Record<string, string>;
  skillsDir: string;
  configDir: string;
  /** The MCP servers the harness's config left out for a secret reference (spec §5.5). */
  mcpLeftOut: { server: string; message: string }[];
  /** A ChatGPT agent's account file's etag as this start read it (runners spec §10.3). */
  accountEtag?: string;
  /** The MCP servers an ACP harness takes per session (Antigravity). */
  sessionMcpServers?: AcpMcpServer[];
};

/**
 * Resolves the listed Library skills to their recorded real folders (spec §6.4). A name that doesn't resolve fails the
 * start with §6.6's message for the reason, fixed in Configure.
 */
export async function resolveSkills(
  lib: Pick<LibraryIndex, "resolveSkill">,
  names: string[],
): Promise<{ name: string; dir: string }[]> {
  const out: { name: string; dir: string }[] = [];
  for (const name of names) {
    const r = await lib.resolveSkill(name);
    if (!r.ok) {
      const diagnosis = skillProblem(name, r);
      throw new WorkspaceError(`${diagnosis} Fix it in Configure.`, "config", diagnosis);
    }
    out.push({ name, dir: r.dir });
  }
  return out;
}

/** The folder of the account a sign-in runs on; undefined for any other credential. */
function accountFolderOf({ kind, accountKey }: PrepareInput["credential"]): string | undefined {
  if (accountKey === undefined) return undefined;
  if (kind === "chatgpt") return accountFolder(accountKey);
  if (kind === "google") return agyAccountFolder(accountKey);
  return undefined;
}

/** A carried kit's bundled skill that isn't where the kit's scan found it: the start fails closed. */
const KIT_SKILL_CHANGED = "A kit this agent carries has errors.";

/** The two lists give the same access; their order doesn't matter. */
const sameEntries = (a: AclEntry[], b: AclEntry[]): boolean => {
  const key = (list: AclEntry[]) => JSON.stringify(list.map((e) => [e.principal, e.write]).sort());
  return key(a) === key(b);
};

/**
 * Runners spec §7.6: what the server writes for a start, with a token for the agent's folder, into the process's
 * config folder (`/agents/<owner>/.claude-config[-<session>]`, `.codex-home[-<session>]`): the harness's settings, MCP
 * config, rules and instruction file, each read-only for the agent (`generatedAcl`), its skills as server links, and
 * a ChatGPT agent's `auth.json` link to its account file, re-created when missing (spec §10.3).
 * The config folder's history is off. Nothing is copied, and nothing is written to the runner itself.
 *
 * Lock contract: callers hold the workspace lock (`lock.run(ownerRef, …)`), as `createPrepareStart` does.
 */
export class DrivePrepare {
  constructor(
    private readonly d: {
      drive: DriveClient;
      /** The drive as `AclSync` calls it, each call with its time limit: for the start's list writes. */
      aclDrive: Pick<DriveClient, "within">;
      /** Every listed Library skill resolves through the Library at a start (spec §6.4). */
      library: Pick<LibraryIndex, "resolveSkill">;
      harnesses: HarnessRegistry;
      /** A generated file's ACL: the owner and every manager up its chain, all read-only (`AclSync.generatedAcl`). */
      generatedAcl: (ownerId: string) => Promise<AclEntry[]>;
      /** Queues the agent's lists, every generated file's included, to be written again (`AclSync.attempt`). */
      rewriteAcl: (ownerId: string) => void;
      /**
       * A list write of the start got no answer, so it may still land: the agent's lists are written now and again a
       * minute later (`AclSync.rewriteUnanswered`).
       */
      onUnansweredAcl: (ownerId: string) => void;
      /**
       * A project's or Everyone's folder is at this path, above it or below it (`AclSync.hasSharedFolder`): a start writes
       * nothing there.
       */
      hasSharedFolder: (path: string) => Promise<boolean>;
      /**
       * The list of a generated file was written on what has this id. When that is in a shared folder, the list is removed
       * again (`AclSync.listReachedShared`), and the start fails.
       */
      listReachedShared: (ownerId: string, id: string) => Promise<boolean>;
      /**
       * What a start repaired (a ChatGPT link an agent's own refresh deleted, `chatgpt.link_restored`), and the drive's
       * error of a start refused in the agent's folder (`start.outside_folder`).
       */
      log?: { info(o: object, msg: string): void; warn(o: object, msg: string): void };
      /**
       * A start found its account file unusable (runners spec §10.3, T-23 spec §8; `AccountLostError`):
       * `SignInLost.raise` marks the sign-in of `kind` lost while the file is still the one read (`etag`, undefined
       * when missing) and tells people. The start fails either way.
       */
      onSignInLost?: (
        kind: SignInKind,
        accountKey: string,
        etag: string | undefined,
      ) => Promise<void>;
    },
  ) {}

  /** A refusal in the agent's folder is told to people; one in the account's folder stays the drive's error. */
  async prepare(i: PrepareInput): Promise<Prepared> {
    try {
      return await this.writeFiles(i);
    } catch (err) {
      const folders = err instanceof DriveError ? err.folders : undefined;
      if (folders?.length !== 1 || folders[0] !== agentFolder(i.ownerRef)) throw err;
      this.d.log?.warn({ err, agent: i.handle }, "start.outside_folder");
      throw new WorkspaceError(
        `Couldn't start @${i.handle}. ${DRIVE_OUTSIDE_FOLDER}`,
        undefined,
        DRIVE_LINK_LEADS_OUT,
      );
    }
  }

  private async writeFiles(i: PrepareInput): Promise<Prepared> {
    const { config } = i.effective;
    const adapter = this.d.harnesses.get(config.harness);
    const folder = agentFolder(i.ownerRef);
    const drive = this.d.drive.within([folder]);
    const aclDrive = this.d.aclDrive.within([folder]);
    const account = accountFolderOf(i.credential);
    const configFolder = adapter.processDir(folder, i.ref, i.owner);
    await removeLinkedFolder(drive, configFolder, configFolder);
    const skills = await this.skills(i);
    const relative = (path: string) => path.slice(folder.length + 1);
    const refuseShared = async (path: string) => {
      if (await this.d.hasSharedFolder(path))
        throw new WorkspaceError(
          `Something in ${relative(configFolder)} doesn't belong there. Brownie is moving it. Start again in a minute.`,
        );
    };
    await refuseShared(configFolder);
    // What is written on a link goes to what it links to.
    const notFolder = (at: string) =>
      new WorkspaceError(`${relative(at)} isn't a folder. Delete it and start again.`);
    if (((await drive.stat(configFolder))?.kind ?? "dir") !== "dir") throw notFolder(configFolder);
    // Carried from PR1: a new session's config folder triggers no ACL sync, so its anchor is written here, every start.
    await drive.setAnchor(configFolder, "off");
    const acl = await this.d.generatedAcl(i.ownerId);
    // A generated file is written where it is, never through a link the agent put in its place, and its read-only
    // carrier is on the file before its content is.
    const writeGenerated = async (path: string, text: string) => {
      const inFolder = path.slice(0, path.lastIndexOf("/"));
      const taken = () =>
        new WorkspaceError(
          `${relative(path)} isn't a file Brownie can write. Delete it and start again.`,
        );
      await refuseShared(path);
      await removeLinkedFolder(drive, configFolder, inFolder);
      const at = await drive.stat(path);
      if (at?.kind === "dir") throw taken();
      if (at?.kind === "link") await drive.unlink(path);
      if (at?.kind !== "file")
        await drive.write(path, Buffer.alloc(0), { ifNoneMatch: "*" }).catch((err) => {
          if ((err as { code?: string }).code !== "stale") throw err;
        });
      // A list written on a link goes to what it links to.
      await removeLinkedFolder(drive, configFolder, inFolder);
      if ((await drive.stat(path))?.kind !== "file") throw taken();
      const { id } = await aclDrive.setAcl(path, acl).catch((err) => {
        // Also when the list is still right at the end of the start: access may change before the late write lands.
        if (noAnswer(err)) this.d.onUnansweredAcl(i.ownerId);
        throw err;
      });
      if (await this.d.listReachedShared(i.ownerId, id)) {
        const above = path.slice(0, path.lastIndexOf("/"));
        throw (await drive.stat(above))?.kind === "link" ? notFolder(above) : taken();
      }
      // Something put in its place meanwhile is never written through.
      await removeLinkedFolder(drive, configFolder, inFolder);
      if ((await drive.stat(path))?.kind !== "file") throw taken();
      await drive.write(path, Buffer.from(text));
    };
    try {
      const prepared = await this.workspace(adapter, {
        drive,
        ...(account ? { accountDrive: this.d.drive.within([account]) } : {}),
        agentFolder: folder,
        configFolder,
        driveRoot: i.driveRoot,
        cwd: i.cwd,
        writeGenerated,
        skills,
        credential: i.credential,
        log: this.d.log ?? { info() {} },
        handle: i.handle,
        effective: i.effective,
        mcpUrl: i.mcpUrl,
        bwnPath: i.bwnPath,
        home: i.home,
        ...(i.realHome ? { realHome: i.realHome } : {}),
      });
      const notesFile = `${folder}/AGENTS.md`;
      const notesPath = onRunner(i.driveRoot, notesFile);
      // The notes are the agent's own file: made empty when missing, never overwritten.
      // A link there is the agent's too: it stays, and is neither read nor written through.
      const linked = (await drive.stat(notesFile))?.kind === "link";
      const notes = linked ? undefined : await drive.read(notesFile);
      if (!notes && !linked)
        await drive.write(notesFile, Buffer.alloc(0), { ifNoneMatch: "*" }).catch((err) => {
          if ((err as { code?: string }).code !== "stale") throw err;
        });
      // A Host runner's cwd is the agent's folder, where Codex reads AGENTS.md by itself: no copy, so nothing loads twice.
      const inline =
        adapter.instructions.notesBy === "inline" && i.cwd !== onRunner(i.driveRoot, folder);
      await writeGenerated(
        adapter.contextFile(configFolder),
        buildInstructions(
          {
            self: i.self,
            displayName: i.displayName,
            description: i.description,
            persona: i.effective.persona,
            manager: i.manager,
            workdir: i.cwd,
            notes: {
              path: notesPath,
              ...(inline ? { text: notes?.body.toString("utf8") ?? "" } : {}),
            },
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
            shared: i.shared,
          },
          { label: adapter.label, caps: adapter.harnessCapabilities, ...adapter.instructions },
        ),
      );
      return prepared;
    } finally {
      // Also after a start that failed: what it wrote until then has the list.
      await this.rewriteIfChanged(i.ownerId, acl);
    }
  }

  /**
   * The start wrote `acl` on its files outside `AclSync`'s queue, so after an org change or a disable meanwhile it may
   * have put an old list over the new one. It is over now: a change from here on writes its lists after it.
   */
  private async rewriteIfChanged(ownerId: string, acl: AclEntry[]): Promise<void> {
    const same = await this.d.generatedAcl(ownerId).then(
      (now) => sameEntries(now, acl),
      () => false,
    );
    if (!same) this.d.rewriteAcl(ownerId);
  }

  /** The harness's part of the start; a lost sign-in found there is told before the start fails. */
  private async workspace(adapter: HarnessAdapter, ctx: WorkspaceContext) {
    try {
      return await adapter.prepareWorkspace(ctx);
    } catch (err) {
      if (err instanceof AccountLostError)
        await this.d.onSignInLost?.(err.kind, err.accountKey, err.etag).catch((e: unknown) => {
          this.d.log?.info({ err: e, account: err.accountKey }, `${err.kind}.lost_notice_failed`);
        });
      throw err;
    }
  }

  /**
   * The effective skills (spec §7.2: the default kit, the kits as listed, the agent's own; the last layer wins per
   * name), each resolved to its drive folder now: a Library skill through the Library, a bundled one checked to be a
   * folder exactly where its layer keeps it (`/kits/<kit>/skills/<name>`, `/agents/<ref>/skills/<name>`).
   */
  private async skills(i: PrepareInput): Promise<LinkedSkill[]> {
    const { drive } = this.d;
    const { config, capabilities } = i.effective;
    const own = `${agentFolder(i.ownerRef)}/skills`;
    // The agent's own layer can't list a Library skill and bundle one of the same name.
    const bundledOwn = new Set(
      (await drive.list(own)).filter((e) => e.kind === "dir").map((e) => e.name),
    );
    const clash = config.skills.find((n) => bundledOwn.has(n));
    if (clash) {
      const diagnosis = `Skill ${clash} is both a Library skill and a bundled skill.`;
      throw new WorkspaceError(`${diagnosis} Fix it in Configure.`, "config", diagnosis);
    }
    const winners = capabilities.skills;
    const library = await resolveSkills(
      this.d.library,
      winners.filter((e) => e.value.kind === "library").map((e) => e.key),
    );
    const out: LinkedSkill[] = library.map((s) => ({ ...s, own: false }));
    for (const e of winners) {
      if (e.value.kind !== "bundled") continue;
      const isOwn = e.source.kind === "own";
      const kit = e.source.kind === "kit" ? e.source.name : "default";
      const expected = isOwn ? `${own}/${e.key}` : kitSkillFolder(kit, e.key);
      const valid =
        !e.key.includes("/") &&
        !e.key.startsWith(".") &&
        e.value.dir === expected &&
        (await drive.stat(expected))?.kind === "dir";
      if (!valid) {
        if (isOwn) {
          const diagnosis = `skills/${e.key} must be a folder, not a link.`;
          throw new WorkspaceError(`${diagnosis} Fix it in Configure.`, "config", diagnosis);
        }
        throw new WorkspaceError(KIT_INVALID_START, undefined, KIT_SKILL_CHANGED);
      }
      out.push({ name: e.key, dir: expected, own: isOwn });
    }
    if (new Set(out.map((s) => s.name)).size !== out.length)
      throw new WorkspaceError("Two skills to link have the same name.");
    return out;
  }
}
