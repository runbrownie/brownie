import type { FolderListing, OpenFile, SavedFile } from "@brownie/shared";
import type { LinkOptions } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext } from "react";

/** What a file browser reads and links to: the workspace is one, a skill's files another. */
export interface FileRoot {
  /** Query-key prefix of everything this root reads; Refresh invalidates it. */
  key: readonly unknown[];
  /** What the root is called: the tree's root row, NothingHere's "Open <label>". */
  label: string;
  list(path: string): Promise<FolderListing>;
  open(path: string): Promise<OpenFile>;
  /** The raw file's `/api/…` path (unsigned): the browser loads it by a signed link (`useSignedUrl`, `DownloadButton`). */
  rawPath(path: string, download?: boolean): string;
  /** Where a path lives in the app (typed router target). */
  href(path: string): LinkOptions;
  /** Query keys Refresh invalidates besides `key` (a skill's detail). */
  alsoRefresh?: readonly (readonly unknown[])[];
  /** Content can't change under you: no Refresh. */
  pinned: boolean;
  /** Text above this many bytes isn't shown (the download card's copy). */
  textCap: number;
  /** Where the agent's Configure page is: the note on a file Brownie writes links to it. Absent: no such files. */
  configure?: LinkOptions;
  /** Present: text is editable (SaveBar, DiskNote, leave guard). Absent: a viewer. */
  save?(path: string, content: string, baseHash: string | null): Promise<SavedFile>;
}

export type EditableRoot = FileRoot & Required<Pick<FileRoot, "save">>;

const FileRootContext = createContext<FileRoot | null>(null);

export function FileRootProvider({ root, children }: { root: FileRoot; children: ReactNode }) {
  return <FileRootContext value={root}>{children}</FileRootContext>;
}

export function useFileRoot(): FileRoot {
  const root = useContext(FileRootContext);
  if (!root) throw new Error("useFileRoot needs a FileRootProvider");
  return root;
}
