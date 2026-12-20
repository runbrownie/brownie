/**
 * The cap on the sessions an SSH connection opens (S2, "OpenSSH's session limit"). Everything on an SSH runner shares
 * one connection, and OpenSSH refuses a session (an exec) past its `MaxSessions` (10 by default) with "open failed", so
 * the connection runs at most `cap` sessions at once and the rest wait, in order, instead of failing.
 *
 * Only sessions are capped: `MaxSessions` counts shell, exec and subsystem sessions, not forwarded channels, so the
 * Docker socket's streamlocal forwards and `connectTcp`'s forwards are counted (`open`, `peak`) but never wait. The
 * measurement (`ssh-sessions.int.test.ts`) saw 17 channels at once on a default sshd with three agents and their
 * browsers, none refused; capping them with the sessions made tool calls wait behind the harnesses and browser streams
 * until they timed out. The Docker API's calls share at most `DOCKER_POOL` channels of their own (`DockerSocketPool`
 * in `ssh.ts`, a gate of the same kind). The reverse tunnel's streams are opened by the host: counted (`tunnel`), never
 * capped.
 *
 * A capped channel is one of two kinds:
 * - `short`: a `run`; it ends on its own within its bound;
 * - `long`: held for as long as something lives (a `spawn`'s process).
 *
 * Long ones take at most `cap - 2` slots, so two are always left for short ones: a runner full of processes still gets
 * its runs through, among them the ones that would end a process (a signal). A waiter is let in when a slot frees,
 * the oldest first among those its kind allows (a short one may pass a long one that is held by the long limit). A
 * dropped or closed connection rejects every waiter with its error, and its open channels stop counting.
 */

export type ChannelKind = "short" | "long";

/** The sessions a connection runs at once unless `BROWNIE_SSH_MAX_SESSIONS` says otherwise. */
export const DEFAULT_SSH_MAX_SESSIONS = 8;
/** The smallest cap the gate works with: one long and the two kept for short ones. */
export const MIN_CHANNEL_CAP = 3;
/** The slots long channels leave free. */
const SHORT_HEADROOM = 2;

export type ChannelStats = {
  /** Channels open now, capped or not (on a connection: its sessions and its forwards). */
  open: number;
  /** The most open at once since the last `resetPeak`. */
  peak: number;
  /** Capped channels open now (on a connection: its exec sessions, what sshd's `MaxSessions` counts) and their peak. */
  sessions: number;
  peakSessions: number;
  /** Opens waiting for a slot now, and the most at once. */
  queued: number;
  peakQueued: number;
  /** The reverse tunnel's streams open now (opened by the host; never capped), and their peak. */
  tunnel: number;
  peakTunnel: number;
};

/** A slot held by one channel: released once, when the channel closes or its open failed. */
export type ChannelSlot = { release(): void };

type Waiter = {
  kind: ChannelKind;
  resolve: (slot: ChannelSlot) => void;
  reject: (err: Error) => void;
};

export class ChannelGate {
  private open = 0;
  private capped = 0;
  private long = 0;
  private tunnel = 0;
  private peaks = { open: 0, capped: 0, queued: 0, tunnel: 0 };
  private readonly queue: Waiter[] = [];
  /** Bumped at each `reset`: a slot from before it releases nothing. */
  private generation = 0;

  constructor(readonly cap: number) {
    if (!Number.isInteger(cap) || cap < MIN_CHANNEL_CAP)
      throw new Error(`The session cap must be an integer of ${MIN_CHANNEL_CAP} or more.`);
  }

  /**
   * A slot for one channel of `kind`. A capped one gets it at once when one is free to its kind, else when one frees
   * (FIFO); an uncapped one at once, only counted.
   */
  acquire(kind: ChannelKind, o: { capped: boolean }): Promise<ChannelSlot> {
    if (!o.capped) return Promise.resolve(this.take(kind, false));
    return new Promise((resolve, reject) => {
      this.queue.push({ kind, resolve, reject });
      this.pump();
      this.peaks.queued = Math.max(this.peaks.queued, this.queue.length);
    });
  }

  /** Counts one of the tunnel's streams until the returned function is called. */
  tunnelStream(): () => void {
    const gen = this.generation;
    this.tunnel++;
    this.peaks.tunnel = Math.max(this.peaks.tunnel, this.tunnel);
    let done = false;
    return () => {
      if (done || gen !== this.generation) return;
      done = true;
      this.tunnel--;
    };
  }

  /** The connection is gone: every waiter is rejected with `err`, and nothing open counts any more. */
  reset(err: Error): void {
    this.generation++;
    this.open = 0;
    this.capped = 0;
    this.long = 0;
    this.tunnel = 0;
    for (const w of this.queue.splice(0)) w.reject(err);
  }

  stats(): ChannelStats {
    return {
      open: this.open,
      peak: this.peaks.open,
      sessions: this.capped,
      peakSessions: this.peaks.capped,
      queued: this.queue.length,
      peakQueued: this.peaks.queued,
      tunnel: this.tunnel,
      peakTunnel: this.peaks.tunnel,
    };
  }

  /** The peaks start again from what is open now (a measurement's phases). */
  resetPeak(): void {
    this.peaks = {
      open: this.open,
      capped: this.capped,
      queued: this.queue.length,
      tunnel: this.tunnel,
    };
  }

  /**
   * Whether a capped channel of `kind` asked for now would get its slot at once. Every waiter left in the queue is one
   * its kind doesn't allow, so this is the slot rule alone.
   */
  admitsNow(kind: ChannelKind): boolean {
    return this.allows({ kind });
  }

  private allows(w: Pick<Waiter, "kind">): boolean {
    if (this.capped >= this.cap) return false;
    return w.kind === "short" || this.long < this.cap - SHORT_HEADROOM;
  }

  /** Lets in every waiter a slot allows, oldest first. */
  private pump(): void {
    for (let i = 0; i < this.queue.length && this.capped < this.cap; ) {
      const w = this.queue[i] as Waiter;
      if (!this.allows(w)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      w.resolve(this.take(w.kind, true));
    }
  }

  private take(kind: ChannelKind, capped: boolean): ChannelSlot {
    const gen = this.generation;
    const long = capped && kind === "long";
    this.open++;
    if (capped) this.capped++;
    if (long) this.long++;
    this.peaks.open = Math.max(this.peaks.open, this.open);
    this.peaks.capped = Math.max(this.peaks.capped, this.capped);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (gen !== this.generation) return;
        this.open--;
        if (capped) this.capped--;
        if (long) this.long--;
        this.pump();
      },
    };
  }
}
