export type TurnKind = "none" | "user" | "self";

/**
 * Prompt and turn bookkeeping for an ACP session. A turn follows what the agent is doing,
 * not the protocol's prompt: it can end while a prompt stays open (Waiting), and a turn can
 * start with no prompt at all (a wake-up). Pure: no I/O, no timers.
 */
export class TurnBook {
  private open: number[] = [];
  private kind: TurnKind = "none";

  get turn(): TurnKind {
    return this.kind;
  }

  get promptOpen(): boolean {
    return this.open.length > 0;
  }

  /** The newest open prompt, if any. */
  get latest(): number | undefined {
    return this.open.at(-1);
  }

  /** A `session/prompt` went out. `selfClosed`: a self-started turn was open and ends first. */
  prompt(id: number): { startsTurn: boolean; selfClosed: boolean } {
    const selfClosed = this.kind === "self";
    const startsTurn = this.kind === "none" || selfClosed;
    this.open.push(id);
    this.kind = "user";
    return { startsTurn, selfClosed };
  }

  /** A `session/prompt` request resolved. */
  resolved(id: number): "taken_over" | "ends_turn" | "nothing" {
    const at = this.open.indexOf(id);
    if (at === -1) return "nothing";
    const newerOpen = at < this.open.length - 1;
    this.open.splice(at, 1);
    if (newerOpen) return "taken_over";
    if (this.kind === "none") return "nothing";
    this.kind = "none";
    return "ends_turn";
  }

  /** A `session/update` arrived. */
  update(): { startsSelfTurn: boolean } {
    if (this.kind !== "none") return { startsSelfTurn: false };
    this.kind = "self";
    return { startsSelfTurn: true };
  }

  /** The agent's own Stop hook. Returns whether a turn ended. */
  stopHook(holds: boolean): boolean {
    if (this.kind === "self" || (this.kind === "user" && this.promptOpen && holds)) {
      this.kind = "none";
      return true;
    }
    return false;
  }

  /** Cancel, close, resume or exit. Returns whether a turn was open. */
  closeAll(): boolean {
    const wasOpen = this.kind !== "none";
    this.open = [];
    this.kind = "none";
    return wasOpen;
  }
}
