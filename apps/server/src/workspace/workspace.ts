import { mkdir, rmdir } from "node:fs/promises";
import path from "node:path";
import type { ProfileConfig } from "@brownie/shared";
import type { DriveClient } from "../drive/client.ts";
import { DriveFs } from "../drive/drive-fs.ts";
import { agentFolder, claudeConfigFolder, codexHomeFolder } from "../drive/layout.ts";
import { FieldError } from "../errors.ts";
import { FIELD_MSG } from "../field-messages.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import { profileTargets, writeTargets } from "./files.ts";
import type { ManagerRef } from "./instructions.ts";
import { linkProjects, resolveSkills } from "./links.ts";
import type { KeyedMutex } from "./lock.ts";
import { agentDir, agentStateDir, agentWorkdir, workspaceKeysDir } from "./paths.ts";
import { SafeFs } from "./safe-fs.ts";

/** What `seedWorkspace` checks at a create: the agent as its start will see it, and the profile's config. */
export type SeedCheck = {
  handle: string;
  displayName: string;
  description: string;
  manager: ManagerRef;
  grants: { name: string; hostPath: string }[];
  config: Pick<ProfileConfig, "harness" | "skills">;
};

/** The profile an agent is created from: its folder (`files/` goes into the workspace). */
export interface ProfileSource {
  dir: string;
}

export class Workspace {
  /** Callers lock on the agent's ref (unique, immutable), so the lock can be taken before the agent row exists. */
  readonly lock: KeyedMutex;

  constructor(
    private readonly d: {
      brownieHome: string;
      /** The drive, with the admin token: a session's files are in its owner's drive folder. */
      drive: DriveClient;
      /** Every listed skill resolves through the Library (spec §6.4). */
      library: Pick<LibraryIndex, "resolveSkill">;
      lock: KeyedMutex;
    },
  ) {
    this.lock = d.lock;
  }

  workdir(ref: string): string {
    return agentWorkdir(this.d.brownieHome, ref);
  }

  /**
   * Claims `agents/<ref>/workspace` (non-recursive mkdir; EEXIST → FieldError("handle", …, "folder_exists")), copies
   * the profile's `files/` into it (none without a profile), creates an empty `AGENTS.md` (the agent's own notes: its persona is
   * its `persona.md` document, spec §8.4) and checks the skills and project links a start will use.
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
    const safe = new SafeFs(workdir);
    // `files/` can't hold an AGENTS.md (profile validation refuses it), so the notes file is always a new, empty one.
    if (profile) await writeTargets(workdir, await profileTargets(profile.dir));
    await safe.writeFile("AGENTS.md", "");
    // The agent's own skills must resolve; its kits' are resolved and linked on the drive at each start (spec §7.2).
    await resolveSkills(this.d.library, check.config.skills);
    await linkProjects(workdir, check.grants, { checkOnly: true });
  }

  /** Removes a workspace this process created (only call after a successful seedWorkspace claim).
   *  Never follows a link the folder holds (or a link in its place). */
  async discard(ref: string): Promise<void> {
    await new SafeFs(this.workdir(ref)).removeAll();
    // The agent's folder goes with it when nothing else is left in it.
    await rmdir(agentDir(this.d.brownieHome, ref)).catch(() => {});
  }

  /**
   * S7 §10.3 step 3: a terminated agent's workspace after the grace. The one Workspace method that takes the lock
   * itself: under `lock.run(ref)` it re-reads the pin (`stillUnpinned`; the pin route takes the same lock, so a pin
   * that returned success always keeps the workspace), then removes the workdir (`.claude-config` and its session
   * JSONL included) and Brownie's state for it, each through `SafeFs.removeAll` (a link is removed as a link,
   * never followed), then records the deletion (`markDeleted`) before the lock is released. False when pinned. Docker
   * agents no longer write here (their home and Docker data are volumes), so nothing in it is another uid's.
   */
  async deleteWorkspace(
    ref: string,
    stillUnpinned: () => Promise<boolean>,
    markDeleted: () => Promise<void>,
  ): Promise<boolean> {
    return this.lock.run(ref, async () => {
      if (!(await stillUnpinned())) return false;
      // B1: the workspace's own state folder (its Codex `keys/`) goes with it.
      const workspaceState = path.dirname(workspaceKeysDir(this.d.brownieHome, ref));
      for (const dir of [this.workdir(ref), agentStateDir(this.d.brownieHome, ref), workspaceState])
        await new SafeFs(dir).removeAll();
      await markDeleted();
      return true;
    });
  }

  /**
   * B3 §8.5: a deleted session's own files: its config folders in its owner's drive folder, through a `DriveFs`
   * (Claude's holds its snapshot, Codex's its copied rollout; a link inside, such as the shared memory link, is removed
   * as a link, never followed), and its key file. Nothing else of the workspace. Callers hold `lock.run(ownerRef)`.
   */
  async removeSessionFiles(ownerRef: string, sessionRef: string): Promise<void> {
    const root = agentFolder(ownerRef);
    const fs = new DriveFs(this.d.drive, root);
    for (const folder of [
      claudeConfigFolder(ownerRef, sessionRef),
      codexHomeFolder(ownerRef, sessionRef),
    ])
      await fs.removeTree(path.posix.relative(root, folder));
    await new SafeFs(workspaceKeysDir(this.d.brownieHome, ownerRef)).remove(`${sessionRef}.json`);
  }
}
