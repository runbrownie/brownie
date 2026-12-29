import path from "node:path";
import type { LibraryIndex } from "../library/library-index.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import type { DriveClient } from "./client.ts";
import { DriveFs } from "./drive-fs.ts";
import { agentFolder, agyHomeFolder, claudeConfigFolder, codexHomeFolder } from "./layout.ts";
import { resolveSkills } from "./prepare.ts";

/** An agent's workspace: its folder on the drive (`/agents/<ref>`), and the lock every change to it takes. */
export class Workspace {
  /** Callers lock on the agent's ref (unique, immutable), so the lock can be taken before the agent row exists. */
  readonly lock: KeyedMutex;

  constructor(
    private readonly d: {
      /** The drive, with the admin token. */
      drive: DriveClient;
      /** Every listed skill resolves through the Library (spec §6.4). */
      library: Pick<LibraryIndex, "resolveSkill">;
      lock: KeyedMutex;
    },
  ) {
    this.lock = d.lock;
  }

  /** What a create checks before the agent exists: its own Library skills resolve, as its start will need them. */
  async checkCreate(skills: string[]): Promise<void> {
    await resolveSkills(this.d.library, skills);
  }

  /**
   * S7 §10.3 step 3: a terminated agent's workspace after the grace. Under `lock.run(ref)` it re-reads the pin
   * (`stillUnpinned`; the pin route takes the same lock, so a pin that returned success always keeps the workspace),
   * then deletes the agent's drive folder (its notes, files, skills, uploads and config folders) and records the
   * deletion (`markDeleted`) before the lock is released. False when pinned.
   */
  async deleteWorkspace(
    ref: string,
    stillUnpinned: () => Promise<boolean>,
    markDeleted: () => Promise<void>,
  ): Promise<boolean> {
    return this.lock.run(ref, async () => {
      if (!(await stillUnpinned())) return false;
      await this.d.drive.removeFolder(agentFolder(ref));
      await markDeleted();
      return true;
    });
  }

  /**
   * B3 §8.5: a deleted session's own files: its config folders in its owner's drive folder, through a `DriveFs`
   * (Claude's holds its snapshot, Codex's its copied rollout, Antigravity's its agy home; a link inside, such as the
   * shared memory link, is removed as a link, never followed). Nothing else of the workspace. Callers hold `lock.run(ownerRef)`.
   */
  async removeSessionFiles(ownerRef: string, sessionRef: string): Promise<void> {
    const root = agentFolder(ownerRef);
    const fs = new DriveFs(this.d.drive, root);
    for (const folder of [
      claudeConfigFolder(ownerRef, sessionRef),
      codexHomeFolder(ownerRef, sessionRef),
      agyHomeFolder(ownerRef, sessionRef),
    ])
      await fs.removeTree(path.posix.relative(root, folder));
  }
}
