import type {
  DeletedEntry,
  DeletedFile,
  DeletedFiles,
  FileVersion,
  FolderListing,
  OpenFile,
  Restored,
  RestoredVersion,
  SavedFile,
} from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import type { LinkOptions } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext } from "react";

/** What a person can do to a root's contents besides edit a text: only a project or Everyone offers it. */
export interface RootChanges {
  /** Puts a file at `path`. A name that is taken rejects with an `ApiError` of code `exists` unless `replace`. */
  upload(
    path: string,
    file: File,
    o: { replace: boolean; onProgress?(sent: number): void },
  ): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** Deletes at once. A file or folder answers with what Undo needs; a link has no undo (`null`). */
  remove(path: string): Promise<DeletedFile>;
  undo(path: string, at: string): Promise<void>;
}

/** A file's earlier versions and the deleted files: only a project or Everyone has them. */
export interface FileHistory {
  /** Newest first; the first is the file as it is. */
  versions(path: string): Promise<FileVersion[]>;
  openVersion(path: string, id: number): Promise<OpenFile>;
  /** As `rawPath`, of a version. */
  rawVersionPath(path: string, id: number, download?: boolean): string;
  restoreVersion(path: string, id: number): Promise<RestoredVersion>;
  /** `next`: what the answer before gave, to look further back. */
  deleted(next?: string): Promise<DeletedFiles>;
  /** Sends the row's path, kind and id. */
  restoreDeleted(row: DeletedEntry): Promise<Restored>;
  /** Why nothing can be restored now: the project is archived. */
  held?: string;
}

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
  /** Reads the root's project again. False when it has no files to read: it is gone, or its delete has started. */
  rereadProject?(qc: QueryClient): Promise<boolean>;
  /** Content can't change under you: no Refresh. */
  pinned: boolean;
  /** Text above this many bytes isn't shown (the download card's copy). */
  textCap: number;
  /** Where the agent's Configure page is: the note on a file Brownie writes links to it. Absent: no such files. */
  configure?: LinkOptions;
  /** Its project is archived: files are shown and none can be changed, though `save` and `changes` are there. Edits made
   *  before stay in their editor. */
  readOnly?: "archived";
  /** Present: the browser offers Upload, New folder and Delete. */
  changes?: RootChanges;
  /** Present: the browser offers History. */
  history?: FileHistory;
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
