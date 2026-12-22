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

/**
 * A start that found its ChatGPT account file missing, unreadable, or without a refresh token (runners spec §10.3): the
 * sign-in is lost. The start fails with the fixed message, and `DrivePrepare` tells `SignInLost` about the account.
 */
export class AccountLostError extends WorkspaceError {
  constructor(
    message: string,
    readonly accountKey: string,
    /** The etag of the unusable file the start read; undefined when there was none. */
    readonly etag?: string,
  ) {
    super(message, "credentials");
    this.name = "AccountLostError";
  }
}

/** A component Brownie expects to be a real folder or file is a link (spec §11.4 part 3). */
export class UnsafePathError extends WorkspaceError {
  constructor(readonly unsafePath: string) {
    super(`${unsafePath} is a symlink; Brownie won't write through it.`);
    this.name = "UnsafePathError";
  }
}
