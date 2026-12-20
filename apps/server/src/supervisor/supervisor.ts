import type { AgentRuntime, RuntimeLog } from "../agents/agent-runtime.ts";
import { AgentStartError, type StartFix } from "../agents/errors.ts";
import type { EventBus } from "../agents/event-bus.ts";
import type { EventStore } from "../agents/event-store.ts";
import type { CredentialPause, SlotPort, WakeReason } from "./slots.ts";

/** An image on the runner that pulls it: a pull on one runner never stands for another's. */
export type ImageOnRunner = { runner: string; ref: string };

/** The key of an image on a runner (`presentImages`, `pulls`, an entry's `pulling`). */
const imageKey = (i: ImageOnRunner) => `${i.runner}\u0000${i.ref}`;

/**
 * A wake waiting to start (spec §5.2): for its image to be pulled or its credential's pause to end. At most one per agent; `requestedAt` is its FIFO place. `pulling` names the
 * image (its `imageKey`) a Docker agent's wake waits for (spec §11.2): the entry keeps its place but isn't eligible until it resolves.
 */
type Entry = { agentId: string; reason: WakeReason; requestedAt: number; pulling?: string };

/** A paused credential (spec §7.2): one reset timer each. `until` is epoch ms. */
type Pause = { until: number; exact: boolean; timer?: ReturnType<typeof setTimeout> };

/** setTimeout's longest delay; a longer window re-arms when it fires early. */
const MAX_TIMER_MS = 2_147_483_647;

export interface SupervisorDeps {
  /** The loaded runtimes. `all()` is for the closing latch and credential re-checks. */
  runtimes: { get(id: string): AgentRuntime | undefined; all(): Iterable<AgentRuntime> };
  bus: EventBus;
  log: RuntimeLog;
  /**
   * The credential the agent's current or last process started on (`started_credential_id`, run state); "" when it
   * never started, so it is never paused.
   */
  credentialOf(agentId: string): string;
  /** The reset's durable side (spec §7.2): owed agents, the credential's name, clearing the columns. */
  rateLimits: Pick<EventStore, "owedAgents" | "credentialName" | "clearCredentialPause">;
  /** Loads an agent's runtime (an owed agent may be hibernated and not loaded). */
  load(agentId: string): Promise<AgentRuntime | undefined>;
  /**
   * Docker images (spec §11.2): `refOf` is the image a Docker agent starts from and the runner it starts on
   * (undefined for an agent whose runner takes no image); `ensure` pulls it on that runner only when it is missing
   * there, and rejects with the start error a failed pull is.
   */
  images?: {
    refOf(agentId: string): ImageOnRunner | undefined;
    ensure(image: ImageOnRunner, signal: AbortSignal): Promise<void>;
  };
}

/**
 * The one owner of the running set (spec §5): the agents holding a process, the FIFO wake queue (image pulls, credential
 * pauses) and the closing latch. There is no concurrency cap: an eligible wake starts at once.
 * Every method is synchronous bookkeeping; work on an agent is only ever enqueued as that agent's job, never
 * awaited, so a call from inside another agent's job can't deadlock (spec §5.5).
 */
export class Supervisor implements SlotPort {
  private readonly holders = new Set<string>();
  /** The holders that are a Chief of Staff: a private agent, so never part of the running count (vis row 21). */
  private readonly chiefHolders = new Set<string>();
  /** Slots handed over whose grant job hasn't run yet; the entry is kept to restore its place on a pause. */
  private readonly granted = new Map<string, Entry>();
  private queue: Entry[] = [];
  /** Paused credentials by id; an entry lasts until its reset has run, so nothing starts in between. */
  private readonly pauses = new Map<string, Pause>();
  private closed = false;
  private seq = 0;
  /** Images found present (or pulled) by this server, per runner (`imageKey`): their wakes skip the check. */
  private readonly presentImages = new Set<string>();
  /** One background check-and-pull per image on a runner (`imageKey`); every waiting entry joins it. */
  private readonly pulls = new Map<string, Promise<void>>();
  /** The closing latch aborts in-flight pulls (spec §5.6). */
  private readonly closingSignal = new AbortController();

  constructor(private readonly d: SupervisorDeps) {}

  requestWake(
    agentId: string,
    reason: WakeReason,
    inline: boolean,
  ): "granted" | "queued" | "dropped" {
    if (this.closed) return "dropped";
    const rt = this.d.runtimes.get(agentId);
    // Running, granted, starting or stop_failed: the slot is already held.
    if (!rt || this.holders.has(agentId) || !rt.acceptsWake(reason) || !rt.hasDeliverable())
      return "dropped";
    const at = this.queue.findIndex((e) => e.agentId === agentId);
    // Spec §11.2: a Docker agent's image must be present before the grant. Until this server has seen it, the wake
    // waits in the queue as `pulling` (FIFO place kept) while one background check-and-pull runs per image and runner.
    const image = this.d.images?.refOf(agentId);
    if (image !== undefined && !this.presentImages.has(imageKey(image))) {
      const key = imageKey(image);
      const queued = this.queue[at];
      if (!queued) this.queue.push({ ...this.entry(agentId, reason), pulling: key });
      else queued.pulling = key; // its place is kept; it waits for the check like a new entry
      rt.publishStatus();
      this.pull(image);
      return "queued";
    }
    if (at !== -1 && this.queue[at]?.pulling) return "queued";
    if (!this.pausedFor(agentId)) {
      const entry = at === -1 ? this.entry(agentId, reason) : this.queue.splice(at, 1)[0];
      if (!entry) return "dropped";
      if (inline) {
        this.hold(agentId);
        rt.publishStatus();
        return "granted";
      }
      this.grantTo(rt, entry);
      // Not "granted": the caller isn't the grant job, which starts the agent in its own turn.
      return "queued";
    }
    if (at === -1) {
      this.queue.push(this.entry(agentId, reason));
      rt.publishStatus();
    }
    return "queued";
  }

  release(agentId: string): void {
    if (!this.holders.has(agentId)) return;
    this.holders.delete(agentId);
    const wasChief = this.chiefHolders.delete(agentId);
    const granted = this.granted.get(agentId);
    this.granted.delete(agentId);
    // A grant refused for a credential paused since it was granted goes back to its place (spec §5.2).
    if (granted && !this.closed && this.pausedFor(agentId)) this.requeue(granted);
    if (!wasChief) this.publish();
  }

  closing(): boolean {
    return this.closed;
  }

  /** The closing latch (spec §5.6): no grants, the queue dropped (its causes are durable), every runtime latched. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closingSignal.abort(new Error("Brownie is shutting down."));
    const dropped = this.queue.splice(0);
    // Reset timers too (spec §5.6): the columns and owed flags are durable, boot re-arms them.
    for (const p of this.pauses.values()) clearTimeout(p.timer);
    for (const rt of this.d.runtimes.all()) rt.setNoStart();
    for (const e of dropped) {
      const rt = this.d.runtimes.get(e.agentId);
      if (!rt) continue;
      rt.publishStatus();
      // An attempt whose wake was only queued never started a process: it isn't one the restart cut short (§5.7 step 4).
      void rt
        .wakeDropped()
        .catch((err) =>
          this.d.log.error({ err, agent: rt.agent.handle }, "dropping a wake failed"),
        );
    }
  }

  running(): { count: number } {
    return { count: this.holders.size - this.chiefHolders.size };
  }

  /**
   * Waiting for a start (the `queued` status input, spec §5.4): a queue entry, or a slot granted whose grant job
   * hasn't started the agent yet (so the status never flickers to hibernated in between). An entry that can never
   * start (archived, an errored agent's non-waking reason, nothing deliverable) is dropped here at once.
   */
  isQueued(agentId: string): boolean {
    if (this.granted.has(agentId)) return true;
    const at = this.queue.findIndex((e) => e.agentId === agentId);
    if (at === -1) return false;
    if (this.eligibility(this.queue[at] as Entry) !== "drop") return true;
    this.queue.splice(at, 1);
    return false;
  }

  /** Whether the agent's wake is waiting on its image's check-and-pull. */
  isPulling(agentId: string): boolean {
    return this.queue.find((e) => e.agentId === agentId)?.pulling !== undefined;
  }

  /** `ensure` found the image gone from the runner (removed after it was seen): the next wake there checks and pulls again. */
  forgetImage(image: ImageOnRunner): void {
    this.presentImages.delete(imageKey(image));
  }

  /** Whether the credential is rate-limit paused (spec §7.2). */
  paused(credentialId: string): boolean {
    return this.pauses.has(credentialId);
  }

  /**
   * Whether the agent's wake is held right now: its credential is paused, or a human has taken over its browser
   * (viewport spec §5.1). Read at every check, so a credential change applies. The wake gate only: the credential's
   * own pause (display, reset) reads `pauseOf`.
   */
  pausedFor(agentId: string): boolean {
    return (
      this.paused(this.d.credentialOf(agentId)) ||
      (this.d.runtimes.get(agentId)?.takenOver() ?? false)
    );
  }

  pauseOf(agentId: string): CredentialPause | undefined {
    const p = this.pauses.get(this.d.credentialOf(agentId));
    return p ? { until: new Date(p.until), exact: p.exact } : undefined;
  }

  /**
   * Pauses the credential (spec §7.2) with one reset timer. A later window replaces the timer; an earlier or equal
   * one changes nothing. Its agents re-check in a job: their status, and the warm timer (a paused idle agent may
   * hibernate with messages held).
   */
  pause(credentialId: string, until: Date, exact: boolean): void {
    if (this.closed) return;
    const cur = this.pauses.get(credentialId);
    if (cur && cur.until >= until.getTime()) return;
    if (cur) clearTimeout(cur.timer);
    const p: Pause = { until: until.getTime(), exact };
    this.pauses.set(credentialId, p);
    this.armReset(credentialId, p);
    for (const rt of this.onCredential(credentialId)) rt.recheck();
  }

  /** A takeover ended (viewport spec §5.1): the agent's held wake, which kept its place, may start now. */
  takeoverEnded(_agentId: string): void {
    this.pump();
  }

  /** Grants what became eligible outside a slot change (an agent moved off a paused credential, spec §5.2). */
  recheckQueue(): void {
    this.pump();
  }

  /**
   * A credential's pause ended (its reset ran, spec §7.2): skipped entries become eligible in FIFO order, then each
   * of its agents flushes (running) or asks for a wake (pending items). Lifts only the in-memory pause: call it from
   * the reset path (after the columns are cleared) or a test, never instead of the reset.
   */
  onCredentialReset(credentialId: string): void {
    const p = this.pauses.get(credentialId);
    if (p) clearTimeout(p.timer);
    this.pauses.delete(credentialId);
    if (this.closed) return;
    this.pump();
    for (const rt of this.onCredential(credentialId)) rt.resumeAfterReset();
  }

  /**
   * The credential's value was replaced (the row's pause is already cleared): the pause is over at once. Its owed
   * agents get the continue notice first, as at a reset, then the agents resume. Nothing to do for an unpaused one.
   */
  credentialReplaced(credentialId: string): void {
    const p = this.pauses.get(credentialId);
    if (!p) return;
    // The window is not the real one any more: no reset time in the notice.
    void this.reset(credentialId, p, true);
  }

  // ---------- internals ----------

  private *onCredential(credentialId: string): Iterable<AgentRuntime> {
    for (const rt of this.d.runtimes.all())
      if (this.d.credentialOf(rt.agent.id) === credentialId) yield rt;
  }

  private armReset(credentialId: string, p: Pause) {
    p.timer = setTimeout(
      () => {
        if (this.closed || this.pauses.get(credentialId) !== p) return;
        if (Date.now() < p.until) this.armReset(credentialId, p);
        else void this.reset(credentialId, p);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, p.until - Date.now())),
    );
  }

  /**
   * The reset (spec §7.2, §7.3): owed agents get `rate_limit_reset` and the continue notice while the credential is
   * still paused (so the notice leads the first batch), then the columns are cleared and the pause lifted.
   */
  private async reset(credentialId: string, p: Pause, replaced = false) {
    try {
      const owed = await this.d.rateLimits.owedAgents(credentialId);
      if (owed.length) {
        const name = (await this.d.rateLimits.credentialName(credentialId)) ?? credentialId;
        for (const a of owed) {
          if (this.closed) return; // the owed flags stay: boot creates the notices
          // A later window replaced this one meanwhile: the flags stay, so its reset writes the true time.
          if (this.pauses.get(credentialId) !== p) return;
          try {
            const rt = this.d.runtimes.get(a.id) ?? (await this.d.load(a.id));
            await rt?.rateLimitReset(
              { credential: name, ...(p.exact && !replaced ? { at: new Date(p.until) } : {}) },
              () => !this.closed && this.pauses.get(credentialId) === p,
            );
          } catch (err) {
            // That agent keeps its owed flag (boot retries); the others still get theirs.
            this.d.log.error({ err, agent: a.handle }, "continue notice failed");
          }
        }
      }
      if (this.closed || this.pauses.get(credentialId) !== p) return;
      await this.d.rateLimits.clearCredentialPause(credentialId, new Date(p.until));
    } catch (err) {
      // Lift the pause anyway: a stuck pause would hold its agents forever. Boot retries what wasn't recorded.
      this.d.log.error({ err, credentialId }, "rate-limit reset failed");
    }
    if (this.closed || this.pauses.get(credentialId) !== p) return;
    this.onCredentialReset(credentialId);
  }

  /**
   * Starts (or joins) the check-and-pull of `image` on its runner (spec §11.2). Success makes its entries eligible; a
   * failure drops them, and each agent records the failed start (errored `start`, the registry's error verbatim).
   */
  private pull(image: ImageOnRunner) {
    const key = imageKey(image);
    if (this.pulls.has(key)) return;
    const images = this.d.images;
    if (!images) return;
    const done = (failure?: { message: string; fix?: StartFix }) => {
      this.pulls.delete(key);
      if (this.closed) return; // aborted by the closing latch: the entries are already dropped
      if (failure === undefined) this.presentImages.add(key);
      for (const e of this.queue.filter((q) => q.pulling === key)) {
        const rt = this.d.runtimes.get(e.agentId);
        if (failure === undefined) e.pulling = undefined;
        else {
          this.queue.splice(this.queue.indexOf(e), 1);
          void rt
            ?.imagePullFailed(failure.message, failure.fix)
            .catch((err) =>
              this.d.log.error({ err, agent: rt.agent.handle }, "recording a failed pull failed"),
            );
        }
        rt?.publishStatus();
      }
      this.pump();
    };
    const at = { image: image.ref, runner: image.runner };
    this.d.log.info(at, "checking the image before the start");
    const p = images.ensure(image, this.closingSignal.signal).then(
      () => done(),
      (err: unknown) => {
        if (!this.closed) this.d.log.warn({ err, ...at }, "image pull failed");
        done({
          message: err instanceof Error ? err.message : String(err),
          ...(err instanceof AgentStartError && err.fix ? { fix: err.fix } : {}),
        });
      },
    );
    this.pulls.set(key, p);
  }

  private entry(agentId: string, reason: WakeReason): Entry {
    this.seq += 1;
    return { agentId, reason, requestedAt: this.seq };
  }

  private requeue(e: Entry) {
    if (this.queue.some((q) => q.agentId === e.agentId)) return;
    const at = this.queue.findIndex((q) => q.requestedAt > e.requestedAt);
    this.queue.splice(at === -1 ? this.queue.length : at, 0, e);
    this.d.runtimes.get(e.agentId)?.publishStatus();
  }

  private hold(agentId: string) {
    this.holders.add(agentId);
    // No frame either: a frame at a Chief of Staff's start would tell everyone it woke.
    if (this.d.runtimes.get(agentId)?.agent.chiefOfStaff) this.chiefHolders.add(agentId);
    else this.publish();
  }

  /** Marks the agent granted (synchronously, closing the double-start window) and enqueues its grant job. */
  private grantTo(rt: AgentRuntime, e: Entry) {
    this.granted.set(e.agentId, e);
    this.hold(e.agentId);
    rt.publishStatus();
    void rt
      .grant(e.reason)
      .catch((err) => this.d.log.error({ err, agent: rt.agent.handle }, "grant job failed"))
      .finally(() => {
        if (this.granted.get(e.agentId) === e) this.granted.delete(e.agentId);
      });
  }

  /**
   * Whether the entry can take a slot now. "drop" for an entry that can never start from this request (archived,
   * an errored agent woken for a reason that doesn't wake it, nothing deliverable, already holding a slot). An entry
   * of an agent whose attempt began since it was queued (Restart, Start a new session) is that attempt's wake and
   * keeps its place.
   */
  private eligibility(e: Entry): "yes" | "paused" | "pulling" | "drop" {
    const rt = this.d.runtimes.get(e.agentId);
    if (
      !rt ||
      this.holders.has(e.agentId) ||
      !rt.acceptsWake(rt.wakeReason(e.reason)) ||
      !rt.hasDeliverable()
    )
      return "drop";
    if (e.pulling) return "pulling";
    return this.pausedFor(e.agentId) ? "paused" : "yes";
  }

  /** Starts the first eligible entries, in FIFO order. */
  private pump() {
    if (this.closed) return;
    for (let next = this.firstEligible(); next; next = this.firstEligible()) {
      const rt = this.d.runtimes.get(next.agentId);
      if (rt) this.grantTo(rt, next);
    }
  }

  /** Removes and returns the first eligible entry; drops the ones that can never start; paused ones keep their place. */
  private firstEligible(): Entry | undefined {
    for (let i = 0; i < this.queue.length; ) {
      const e = this.queue[i] as Entry;
      const ok = this.eligibility(e);
      if (ok === "paused" || ok === "pulling") i += 1;
      else {
        this.queue.splice(i, 1);
        if (ok === "yes") return e;
        this.d.runtimes.get(e.agentId)?.publishStatus();
      }
    }
    return undefined;
  }

  private publish() {
    this.d.bus.publishAll({
      type: "supervisor",
      running: this.holders.size - this.chiefHolders.size,
    });
  }
}
