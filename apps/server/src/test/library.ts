import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SkillSourceRow } from "@brownie/db";
import type { DriveClient } from "../drive/client.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { LibraryIndex } from "../library/library-index.ts";

/** A ready folder source row holding the given picked skills. */
export function folderSource(dir: string, skills: string[]): SkillSourceRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "folder",
    path: dir,
    repo: null,
    subpath: "",
    branch: null,
    commit: null,
    committedAt: null,
    subject: null,
    trees: null,
    updateCommit: null,
    updateAt: null,
    updateSubject: null,
    checkedAt: null,
    checkError: null,
    skills,
    state: "ready",
    startedAt: new Date(0),
    addedById: "u-or",
    addedAt: new Date(0),
    deletedAt: null,
  };
}

/**
 * A Library over the host's skills and the given sources (no agents, no profiles), for tests that need no database
 * of their own. Its skills are mirrored to `drive` (a fresh fake one when absent).
 */
export function hostOnlyLibrary(
  hostClaudeDir: string,
  sources: SkillSourceRow[] = [],
  drive: DriveClient = createFakeDrive(),
): LibraryIndex {
  return new LibraryIndex({
    db: undefined as never,
    readModel: undefined as never,
    store: {
      sources: async () => sources,
      agents: async () => [],
    },
    hostClaudeDir,
    drive,
    profiles: () => ({
      names: async () => [],
      bundledSkillsOf: async () => [],
      indexedConfigs: async () => new Map(),
    }),
  });
}

/** `<hostClaudeDir>/skills/<name>/SKILL.md`, the minimum the Library accepts as a host skill. */
export function writeHostSkill(hostClaudeDir: string, name: string, extra = ""): string {
  const dir = path.join(hostClaudeDir, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name}\n${extra}---\n# ${name}\n`,
  );
  return dir;
}

/**
 * The Library port the legacy start pipeline (`workspace/`) reads, over local folders: a host skill or a picked skill of
 * a folder source resolves to its real folder on disk. The Library itself keeps its skills on the drive; the start
 * that mounts them replaces this pipeline, and these tests go with it.
 */
export function localLibrary(
  hostClaudeDir: string,
  sources: SkillSourceRow[] = [],
  extraPrefixes: string[] = [],
): Pick<LibraryIndex, "resolveSkill" | "linkPrefixes"> {
  const roots = [
    path.join(hostClaudeDir, "skills"),
    ...sources.flatMap((s) => (s.kind === "folder" && s.path ? [s.path] : [])),
  ];
  return {
    resolveSkill: async (name) => {
      for (const root of roots) {
        const dir = path.join(root, name);
        if (existsSync(path.join(dir, "SKILL.md")))
          return { ok: true, name, dir: realpathSync(dir), ref: `local:${name}` };
      }
      return { ok: false, reason: "not_added" };
    },
    linkPrefixes: async () => [
      ...roots.flatMap((r) => (existsSync(r) ? [r, realpathSync(r)] : [r])),
      ...extraPrefixes,
    ],
  };
}
