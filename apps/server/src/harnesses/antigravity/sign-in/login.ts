import { createHash, randomUUID } from "node:crypto";
import {
  AGY_SIGN_IN_COPY,
  type AgySignInFailure,
  type AgySignInView,
  type CredentialSummary,
  MSG,
} from "@brownie/shared";
import { SIGN_IN_TTL_MS } from "../../../credentials/sign-in/attempts.ts";
import { stripTerminal } from "../../../credentials/sign-in/setup-token.ts";
import { ApiError, FieldError } from "../../../errors.ts";
import type { AgyLoginPty } from "./pty.ts";

// Spec §8, F§7. Nothing here logs or returns the pasted code (or callback URL), the email, or the token: the PTY's
// output holds all three (the terminal echoes the paste), so it is only matched, never logged or put in an error. Log
// lines are `{ userId, attemptId, reason }` with a fixed reason, plus the account key once saved.

const CAP = 3;
/** How long `start` waits for agy's URL. */
const PROMPT_MS = 30_000;
/** How long a submit waits for the outcome before answering with `checking`. */
const WAIT_MS = 50_000;
/** How long the login, the status and the token check may take after the code. */
const CHECK_MS = 2 * 60_000;
/** How long a finished attempt's view is kept. */
const KEEP_MS = 60_000;
/** The most PTY output kept: agy's prompt and the status lines are far shorter. */
const MAX_BUF = 64 * 1024;
const MAX_CODE = 2048;

const PROMPT_LINE = "Open this URL in a browser to sign in with Google:";
const URL_LINE = /^https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const MAX_URL = 8192;
const STATUS = "BWN-STATUS";
const STATUS_EXIT = /^BWN-STATUS-EXIT (\d+)$/;
const SIGNED_IN = /^Signed in as (.+) \(Google OAuth\)\.$/;
const TOKEN = /^BWN-TOKEN (yes|no)$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** A C0 control character or DEL: a paste is one line of printable text. */
function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/** The credential's account folder key: sha256 of the trimmed, lowercased email, the first 16 hex digits (spec §8). */
export function agyAccountKey(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
}

/** The full lines of a PTY buffer, terminal codes out; the last (unfinished) line only once the PTY has closed. */
function lines(buf: string, closed: boolean): string[] {
  const all = stripTerminal(buf).split("\n");
  if (!closed) all.pop();
  return all.map((l) => l.trim());
}

/** The sign-in URL: the first `https://` line after agy's Google prompt (F§7), once that line is complete. */
export function parseAgyPrompt(buf: string): { url: string } | null {
  const ls = lines(buf, false);
  const at = ls.indexOf(PROMPT_LINE);
  if (at < 0) return null;
  const url = ls.slice(at + 1).find((l) => l !== "");
  if (url === undefined || url.length > MAX_URL || !URL_LINE.test(url)) return null;
  try {
    return new URL(url).protocol === "https:" ? { url } : null;
  } catch {
    return null;
  }
}

type Check =
  | { kind: "pending" }
  | { kind: "failed"; reason: "code_rejected" | "incomplete" }
  | { kind: "token"; email: string };

/**
 * What `AGY_LOGIN_SCRIPT`'s markers say, in order: no `BWN-STATUS` before the PTY closed is agy refusing the code; a
 * status that isn't 0, no email line, or `BWN-TOKEN no` is an incomplete sign-in. A pasted line can't fake the order.
 */
function readCheck(buf: string, closed: boolean): Check {
  const ls = lines(buf, closed);
  const si = ls.indexOf(STATUS);
  if (si < 0) return closed ? { kind: "failed", reason: "code_rejected" } : { kind: "pending" };
  const ei = ls.findIndex((l, i) => i > si && STATUS_EXIT.test(l));
  if (ei < 0) return closed ? { kind: "failed", reason: "incomplete" } : { kind: "pending" };
  if (STATUS_EXIT.exec(ls[ei] as string)?.[1] !== "0")
    return { kind: "failed", reason: "incomplete" };
  const email = ls
    .slice(si + 1, ei)
    .map((l) => SIGNED_IN.exec(l)?.[1]?.trim())
    .find((e) => e !== undefined);
  if (!email || email.length > 320 || !EMAIL.test(email))
    return { kind: "failed", reason: "incomplete" };
  const ti = ls.findIndex((l, i) => i > ei && TOKEN.test(l));
  if (ti < 0) return closed ? { kind: "failed", reason: "incomplete" } : { kind: "pending" };
  return TOKEN.exec(ls[ti] as string)?.[1] === "yes"
    ? { kind: "token", email }
    : { kind: "failed", reason: "incomplete" };
}

/**
 * Keeps the sign-in: adds the credential (or replaces `replace`'s token), or names the one that has the account and,
 * when someone else added it, that person (`addedBy`; null: they can't be named, spec §16 M3).
 */
export type AgyStore = (r: {
  userId: string;
  accountKey: string;
  email: string;
  bytes: Buffer;
  replace?: string;
}) => Promise<
  | { outcome: "added" | "updated"; credential: CredentialSummary }
  | { duplicate: string; addedBy?: string | null }
  | { mismatch: true }
>;

type LiveState = "starting" | "waiting_code" | "checking";

interface Attempt {
  attemptId: string;
  userId: string;
  replace?: string;
  state: LiveState | "done" | "failed";
  pty?: AgyLoginPty;
  closed: boolean;
  /** The PTY's output: agy's prompt while starting, then what follows the code. Never logged. */
  buf: string;
  url?: string;
  deadline?: number;
  /** The final view, once done or failed. */
  final?: AgySignInView;
  endedAt?: number;
  timers: Set<ReturnType<typeof setTimeout>>;
  wake: Set<() => void>;
  outcome?: Promise<void>;
  /** Set once the PTY is killed (finished, cancelled, replaced or closed). */
  ended: boolean;
}

const isLive = (s: Attempt["state"]): s is LiveState =>
  s === "starting" || s === "waiting_code" || s === "checking";

const err = {
  state: () => new ApiError(409, "sign_in_state", MSG.signInState),
  notFound: () => new ApiError(404, "sign_in_not_found", MSG.signInNotFound),
  busy: () => new ApiError(429, "sign_in_busy", MSG.signInBusy),
};

/**
 * One Google sign-in per user (spec §8): `agy login --no-browser` in the user's own PTY and HOME (`startAgyLoginPty`),
 * the URL shown, the pasted code or callback URL written as given, then `agy login --status` and the token file checked
 * in that same HOME before the token is read and stored. The PTY (and its container) is killed on every end.
 */
export class AgyLogin {
  private readonly attempts = new Map<string, Attempt>();
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly ttlMs: number;

  constructor(
    private readonly d: {
      startPty: () => Promise<AgyLoginPty>;
      store: AgyStore;
      now: () => number;
      log: { info(o: object, m: string): void };
      ttlMs?: number;
      cap?: number;
      promptMs?: number;
      waitMs?: number;
      checkMs?: number;
      keepMs?: number;
      setTimer?: typeof setTimeout;
      clearTimer?: typeof clearTimeout;
      newId?: () => string;
    },
  ) {
    this.setTimer = d.setTimer ?? setTimeout;
    this.clearTimer = d.clearTimer ?? clearTimeout;
    this.ttlMs = d.ttlMs ?? SIGN_IN_TTL_MS;
  }

  view(userId: string): AgySignInView {
    const a = this.attempts.get(userId);
    return a ? this.toView(a) : { state: "idle" };
  }

  async start(userId: string, opts: { replace?: string }): Promise<AgySignInView> {
    // Everything up to the reservation is synchronous: a second Start sees `starting`.
    const old = this.attempts.get(userId);
    if (old && (old.state === "starting" || old.state === "checking")) throw err.state();
    let live = 0;
    for (const x of this.attempts.values()) if (x !== old && isLive(x.state)) live++;
    if (live >= (this.d.cap ?? CAP)) throw err.busy();
    if (old) this.drop(old, isLive(old.state) ? "restarted" : undefined);

    const a: Attempt = {
      attemptId: (this.d.newId ?? randomUUID)(),
      userId,
      ...(opts.replace !== undefined ? { replace: opts.replace } : {}),
      state: "starting",
      closed: false,
      buf: "",
      timers: new Set(),
      wake: new Set(),
      ended: false,
    };
    this.attempts.set(userId, a);
    this.log(a, "sign-in started", "started");

    let pty: AgyLoginPty;
    try {
      pty = await this.d.startPty();
    } catch {
      if (a.ended) throw err.notFound();
      return this.fail(a, "start_failed");
    }
    if (a.ended) {
      // Cancelled or replaced while the PTY started.
      pty.kill();
      throw err.notFound();
    }
    a.pty = pty;
    pty.onData((s) => this.onData(a, s));
    void pty.exit.then(
      () => this.onClose(a),
      () => this.onClose(a),
    );

    await this.until(
      a,
      () => a.closed || parseAgyPrompt(a.buf) !== null,
      this.d.promptMs ?? PROMPT_MS,
    );
    if (a.ended) throw err.notFound();
    const url = parseAgyPrompt(a.buf)?.url;
    if (url === undefined) return this.fail(a, "start_failed");
    a.state = "waiting_code";
    a.url = url;
    a.buf = "";
    a.deadline = this.d.now() + this.ttlMs;
    this.timer(a, () => this.expire(a), this.ttlMs);
    return this.toView(a);
  }

  /** Writes `code` and a newline to the user's own PTY, as given, then answers with the outcome or `checking`. */
  async submit(userId: string, code: string): Promise<AgySignInView> {
    const a = this.attempts.get(userId);
    if (!a) throw err.notFound();
    if (a.state === "waiting_code" && a.deadline !== undefined && this.d.now() >= a.deadline)
      this.expire(a);
    if (a.state !== "waiting_code" || !a.pty) throw err.state();
    // One line only: a newline would answer a prompt agy hasn't asked. The attempt keeps waiting.
    if (code.trim() === "" || code.length > MAX_CODE || hasControl(code))
      throw new FieldError("code", AGY_SIGN_IN_COPY.code_rejected);
    for (const t of a.timers) this.clearTimer(t);
    a.timers.clear();
    a.state = "checking";
    a.url = undefined;
    a.buf = "";
    a.pty.write(`${code}\n`);
    a.outcome = this.check(a);
    await this.until(a, () => !isLive(a.state), this.d.waitMs ?? WAIT_MS);
    return this.toView(a);
  }

  /** Ends the user's attempt. Past the code the outcome is seconds away, so nothing but the outcome ends it. */
  cancel(userId: string): void {
    const a = this.attempts.get(userId);
    if (!a) return;
    if (a.state === "checking") throw err.state();
    this.drop(a, isLive(a.state) ? "cancelled" : undefined);
  }

  /** Expires attempts past their deadline and forgets finished ones past the keep. */
  sweep(): void {
    const now = this.d.now();
    for (const a of [...this.attempts.values()]) {
      if (a.state === "waiting_code" && a.deadline !== undefined && now >= a.deadline)
        this.expire(a);
      else if (a.endedAt !== undefined && now - a.endedAt >= (this.d.keepMs ?? KEEP_MS))
        this.drop(a);
    }
  }

  /** Ends every attempt and waits for their PTYs to close. One in `checking` may still store after this. */
  async close(): Promise<void> {
    const ptys: AgyLoginPty[] = [];
    for (const a of [...this.attempts.values()]) {
      if (a.pty) ptys.push(a.pty);
      this.drop(a, isLive(a.state) ? "closed" : undefined);
    }
    await Promise.all(ptys.map((p) => p.exit.catch(() => undefined)));
  }

  // --- internals ---

  private toView(a: Attempt): AgySignInView {
    if (a.final) return a.final;
    if (a.state === "waiting_code" && a.url !== undefined && a.deadline !== undefined)
      return { state: "waiting_code", url: a.url, expiresAt: new Date(a.deadline).toISOString() };
    return {
      state: a.state === "waiting_code" ? "starting" : (a.state as "starting" | "checking"),
    };
  }

  private onData(a: Attempt, s: string) {
    if (a.ended || a.state === "waiting_code") return;
    a.buf += s;
    if (a.buf.length > MAX_BUF) a.buf = a.buf.slice(-MAX_BUF);
    this.notify(a);
  }

  private onClose(a: Attempt) {
    a.closed = true;
    if (a.state === "waiting_code") this.fail(a, "incomplete");
    this.notify(a);
  }

  private notify(a: Attempt) {
    for (const w of [...a.wake]) w();
  }

  /** Resolves once `done()` holds, the attempt ends, or `ms` passes. */
  private until(a: Attempt, done: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (!a.ended && !done()) return;
        finish();
      };
      const timer = this.setTimer(() => finish(), ms);
      const finish = () => {
        this.clearTimer(timer);
        a.wake.delete(check);
        resolve();
      };
      a.wake.add(check);
      check();
    });
  }

  /** After the code: the markers, then the token read and the store. Never rejects. */
  private async check(a: Attempt): Promise<void> {
    await this.until(
      a,
      () => readCheck(a.buf, a.closed).kind !== "pending",
      this.d.checkMs ?? CHECK_MS,
    );
    if (a.ended) return;
    const r = readCheck(a.buf, a.closed);
    if (r.kind !== "token") {
      this.fail(a, r.kind === "failed" ? r.reason : "incomplete");
      return;
    }
    const pty = a.pty;
    // The token is a local of this function only, opaque: never parsed, logged or put in an error.
    const bytes = await pty?.readToken().catch(() => undefined);
    if (a.ended) return;
    if (!bytes || bytes.length === 0) {
      this.fail(a, "incomplete");
      return;
    }
    const accountKey = agyAccountKey(r.email);
    let stored: Awaited<ReturnType<AgyStore>>;
    try {
      stored = await this.d.store({
        userId: a.userId,
        accountKey,
        email: r.email,
        bytes,
        ...(a.replace !== undefined ? { replace: a.replace } : {}),
      });
    } catch {
      // The error is discarded, never logged or stringified: it may echo what it was given.
      this.fail(a, "incomplete", "store_failed");
      return;
    }
    if ("mismatch" in stored) {
      this.fail(a, "account_mismatch");
      return;
    }
    if ("duplicate" in stored) {
      // Someone else's account names that person, never their credential (CPO 9).
      const { addedBy } = stored;
      this.fail(
        a,
        "duplicate",
        undefined,
        addedBy === undefined ? { name: stored.duplicate } : addedBy === null ? {} : { addedBy },
      );
      return;
    }
    a.final = {
      state: "done",
      credential: stored.credential,
      email: r.email,
      outcome: stored.outcome,
    };
    a.state = "done";
    this.finish(a, "saved", { accountKey });
  }

  private expire(a: Attempt) {
    if (a.state === "waiting_code") this.fail(a, "expired");
  }

  private fail(
    a: Attempt,
    reason: AgySignInFailure,
    logReason?: string,
    fields: { name?: string; addedBy?: string } = {},
  ): AgySignInView {
    a.final = { state: "failed", reason, ...fields };
    a.state = "failed";
    this.finish(a, logReason ?? reason);
    return a.final;
  }

  /** Kills the PTY (which removes its HOME or container), keeps the final view for `keepMs`, and logs the end. */
  private finish(a: Attempt, reason: string, extra: Record<string, string> = {}) {
    this.kill(a);
    a.url = undefined;
    a.buf = "";
    a.endedAt = this.d.now();
    this.timer(a, () => this.drop(a), this.d.keepMs ?? KEEP_MS);
    this.log(a, "sign-in ended", reason, extra);
    this.notify(a);
  }

  private kill(a: Attempt) {
    if (a.ended) return;
    a.ended = true;
    for (const t of a.timers) this.clearTimer(t);
    a.timers.clear();
    a.pty?.kill();
  }

  /** Forgets the attempt, killing its PTY if it was still live. */
  private drop(a: Attempt, reason?: string) {
    const wasLive = !a.ended;
    this.kill(a);
    for (const t of a.timers) this.clearTimer(t);
    a.timers.clear();
    a.url = undefined;
    a.buf = "";
    if (this.attempts.get(a.userId) === a) this.attempts.delete(a.userId);
    if (wasLive && reason) this.log(a, "sign-in ended", reason);
    this.notify(a);
  }

  private timer(a: Attempt, fn: () => void, ms: number) {
    const t = this.setTimer(() => {
      a.timers.delete(t);
      fn();
    }, ms);
    a.timers.add(t);
  }

  private log(
    a: Attempt,
    message: "sign-in started" | "sign-in ended",
    reason: string,
    extra: Record<string, string> = {},
  ) {
    this.d.log.info({ userId: a.userId, attemptId: a.attemptId, reason, ...extra }, message);
  }
}
