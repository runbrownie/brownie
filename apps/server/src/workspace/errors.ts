/** A start or a write the workspace's files can't take: shown with its advice, `fix` naming where it is fixed. */
export class WorkspaceError extends Error {
  /** The message without its advice; see `AgentStartError.diagnosis`. */
  readonly diagnosis: string;
  constructor(
    message: string,
    readonly fix?: "credential" | "credentials" | "config",
    diagnosis?: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
    this.diagnosis = diagnosis ?? message;
  }
}

/** A component Brownie expects to be a real folder or file is a link (spec §11.4 part 3). */
export class UnsafePathError extends WorkspaceError {
  constructor(readonly unsafePath: string) {
    super(`${unsafePath} is a symlink; Brownie won't write through it.`);
    this.name = "UnsafePathError";
  }
}
