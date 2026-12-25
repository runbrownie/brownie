import type { SignInKind } from "@brownie/shared";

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
 * A start that found its account file unusable (runners spec §10.3: a ChatGPT `auth.json` missing, unreadable, or
 * without a refresh token; T-23 spec §8: a Google token file missing): the sign-in of `kind` is lost. The start fails
 * with the fixed message, and `DrivePrepare` tells `SignInLost` about the account.
 */
export class AccountLostError extends WorkspaceError {
  constructor(
    message: string,
    readonly accountKey: string,
    /** The etag of the unusable file the start read; undefined when there was none. */
    readonly etag?: string,
    readonly kind: SignInKind = "chatgpt",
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
