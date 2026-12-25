import {
  AGY_SIGN_IN_CODE_EMPTY,
  AGY_SIGN_IN_COPY,
  AGY_SIGN_IN_DUPLICATE_UNNAMED,
  type AgySignInView,
  ApiError,
  type CredentialSummary,
  MSG,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { useOutcome } from "@/components/forms/form-outcome";
import type { FieldErrors } from "@/components/forms/use-field-errors";
import { inboxQueryKey } from "@/features/inbox/api";
import { credentialsQueryOptions } from "@/features/settings/api";
import { isRetryableWaitError } from "@/features/settings/sign-in/api";
import type { Line, Phase } from "@/features/settings/sign-in/use-sign-in";
import { FORM_MSG } from "@/lib/form-messages";
import { agySignInQueryOptions, cancelAgySignIn, startAgySignIn, submitAgySignInCode } from "./api";

export type AgyDone = {
  credential: CredentialSummary;
  /** Shown once, in the host's success line, and kept nowhere (spec §8). */
  email: string;
  outcome: "added" | "updated";
};
type Waiting = Extract<AgySignInView, { state: "waiting_code" }>;
type Failed = Extract<AgySignInView, { state: "failed" }>;

const KEY = agySignInQueryOptions.queryKey;
const UNAVAILABLE_LINE: Line = { tone: "help", text: MSG.agySignInUnavailable };
/** While agy checks the code past the submit's own wait: ask the view again this often. */
const POLL_MS = 2_000;

/** The CPO's sentence for a failed attempt (spec §16 S2). */
export function agyFailureText(v: Failed): string {
  if (v.reason !== "duplicate") return AGY_SIGN_IN_COPY[v.reason];
  return v.name === undefined
    ? AGY_SIGN_IN_DUPLICATE_UNNAMED
    : AGY_SIGN_IN_COPY.duplicate.replace("{name}", v.name);
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

type Pending = "start" | "submit" | "cancel";

/**
 * One Google sign-in for Antigravity (spec §8, §16 S2), shaped for Claude's `SignInPanel`: Start shows "Open sign-in
 * page", the pasted code (or callback URL) goes to agy, then the outcome. The attempt belongs to the mounted panel:
 * closing it ends a waiting attempt on the server, so no PTY outlives the form.
 */
export function useAgySignIn(o: {
  purpose: "create" | "replace";
  /** replace: the Google credential's name. */
  name?: string;
  /** The host form's own useFieldErrors: the Code field's error, change and blur go through it. */
  fields: Pick<FieldErrors<"code">, "set" | "errors" | "change" | "blur">;
  outcome: ReturnType<typeof useOutcome>;
  /** False while the host shows another harness: no GET for a sign-in it doesn't offer. */
  enabled?: boolean;
  /** Called once, by the mounted panel, with the saved credential and the email it signed in as. */
  onDone(r: AgyDone): void;
}) {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ ...agySignInQueryOptions, enabled: o.enabled ?? true });
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<Pending>();
  const [code, setCodeState] = useState("");
  const [ended, setEnded] = useState<Line>();
  const panelRef = useRef<HTMLDivElement>(null);
  const focusReq = useRef<"link" | "primary" | null>(null);

  // advanced-use-latest: assigned in an effect, never during render.
  const onDoneRef = useRef(o.onDone);
  useLayoutEffect(() => {
    onDoneRef.current = o.onDone;
  });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const available = data?.available ?? true;

  // Derived in render (rerender-derived-state-no-effect).
  let phase: Phase;
  if (pending === "start") phase = "starting";
  else if (pending === "submit" || checking) phase = "exchanging";
  else if (waiting) phase = "ready";
  else if (isLoading) phase = "loading";
  else phase = "idle";
  const line = phase === "idle" ? (ended ?? (available ? undefined : UNAVAILABLE_LINE)) : undefined;
  const pendingLabel =
    phase === "starting" ? "Starting…" : phase === "exchanging" ? "Signing in…" : undefined;

  /** The one place a view from the server becomes UI. */
  function settle(v: AgySignInView) {
    if (v.state === "waiting_code") {
      setWaiting(v);
      setChecking(false);
      return;
    }
    if (v.state === "checking" || v.state === "starting") {
      setChecking(true);
      return;
    }
    setWaiting(null);
    setChecking(false);
    setCodeState("");
    if (v.state === "done") {
      setEnded(undefined);
      void qc.invalidateQueries({ queryKey: credentialsQueryOptions.queryKey });
      void qc.invalidateQueries({ queryKey: inboxQueryKey });
      if (mounted.current)
        onDoneRef.current({ credential: v.credential, email: v.email, outcome: v.outcome });
      return;
    }
    // A failure, or an attempt that vanished where an outcome was due.
    setEnded({
      tone: "error",
      text: v.state === "failed" ? agyFailureText(v) : AGY_SIGN_IN_COPY.incomplete,
    });
    focusReq.current = "primary";
  }

  // Past the submit's own wait, agy is still checking: the view tells when it ends.
  // biome-ignore lint/correctness/useExhaustiveDependencies: settle reads only setters, refs and qc
  useEffect(() => {
    if (!checking) return;
    const ctl = new AbortController();
    void (async () => {
      for (;;) {
        await sleep(POLL_MS, ctl.signal);
        if (ctl.signal.aborted) return;
        try {
          const r = await qc.fetchQuery({ ...agySignInQueryOptions, staleTime: 0 });
          if (ctl.signal.aborted) return;
          if (r.attempt.state !== "checking") {
            settle(r.attempt);
            return;
          }
        } catch (e) {
          if (ctl.signal.aborted) return;
          if (!isRetryableWaitError(e)) {
            settle({ state: "idle" });
            return;
          }
        }
      }
    })();
    return () => ctl.abort();
  }, [checking, qc]);

  // The deadline: one timeout, no ticking. The server expires the attempt at the same time.
  const expiresAt = waiting?.expiresAt;
  const ready = phase === "ready";
  useEffect(() => {
    if (!ready || expiresAt === undefined) return;
    const ms = Math.min(Math.max(0, Date.parse(expiresAt) - Date.now()), 2 ** 31 - 1);
    const t = setTimeout(() => {
      setWaiting(null);
      setCodeState("");
      setEnded({ tone: "error", text: AGY_SIGN_IN_COPY.expired });
      focusReq.current = "primary";
    }, ms);
    return () => clearTimeout(t);
  }, [ready, expiresAt]);

  // Closing the panel ends a waiting attempt on the server (its PTY), fire and forget. Past the code the outcome is
  // seconds away and the server refuses a cancel, so it is left to land.
  const cancelOnClose = useRef(false);
  useLayoutEffect(() => {
    cancelOnClose.current = ready;
  }, [ready]);
  useEffect(
    () => () => {
      if (cancelOnClose.current) void cancelAgySignIn().catch(() => {});
    },
    [],
  );

  async function start() {
    if (pending !== undefined || checking) return;
    o.outcome.clear();
    setEnded(undefined);
    setCodeState("");
    setWaiting(null);
    setPending("start");
    try {
      const v = await startAgySignIn(o.purpose === "replace" ? { replace: o.name ?? "" } : {});
      if (!mounted.current) {
        // Closed while the start was in flight: nobody is left to paste a code.
        if (v.state === "waiting_code") void cancelAgySignIn().catch(() => {});
        return;
      }
      setPending(undefined);
      settle(v);
      if (v.state === "waiting_code") focusReq.current = "link";
    } catch (e) {
      setPending(undefined);
      if (e instanceof ApiError && e.code === "sign_in_unavailable") {
        qc.setQueryData(KEY, (old) => ({
          available: false,
          attempt: old?.attempt ?? { state: "idle" as const },
        }));
        return;
      }
      setEnded({
        tone: "error",
        text: e instanceof ApiError ? e.message : AGY_SIGN_IN_COPY.start_failed,
      });
      focusReq.current = "primary";
    }
  }

  async function submit() {
    if (pending !== undefined || checking || !waiting) return;
    o.outcome.clear();
    if (code.trim() === "") {
      o.fields.set("code", AGY_SIGN_IN_CODE_EMPTY, { focus: true });
      return;
    }
    setPending("submit");
    try {
      const v = await submitAgySignInCode(code);
      setPending(undefined);
      settle(v);
    } catch (e) {
      setPending(undefined);
      const fieldMap =
        e instanceof ApiError ? ((e.body.fields ?? {}) as Record<string, string | undefined>) : {};
      if (e instanceof ApiError && e.code === "validation_error" && fieldMap.code) {
        // Refused before it reached agy: the attempt still waits for its code.
        o.fields.set("code", fieldMap.code, { focus: true });
        return;
      }
      // A dropped answer, an attempt that moved on (expired, ended) or vanished: the view says which.
      if (
        isRetryableWaitError(e) ||
        (e instanceof ApiError && (e.code === "sign_in_state" || e.code === "sign_in_not_found"))
      ) {
        setChecking(true);
        return;
      }
      setWaiting(null);
      setCodeState("");
      setEnded({ tone: "error", text: e instanceof ApiError ? e.message : FORM_MSG.unreachable });
      focusReq.current = "primary";
    }
  }

  async function cancel() {
    if (pending !== undefined || checking || !waiting) return;
    o.outcome.clear();
    setPending("cancel");
    try {
      await cancelAgySignIn();
      setWaiting(null);
      setCodeState("");
    } catch (e) {
      o.outcome.fail(e instanceof ApiError ? e.message : FORM_MSG.unreachable);
    } finally {
      setPending(undefined);
    }
  }

  // Focus requested by a handler, applied once the target has rendered (useSignIn's pattern).
  useEffect(() => {
    const want = focusReq.current;
    if (!want) return;
    const el =
      want === "link"
        ? panelRef.current?.querySelector<HTMLElement>("[data-sign-in-link]")
        : (panelRef.current?.closest("form")?.querySelector<HTMLElement>('button[type="submit"]') ??
          null);
    if (el) {
      focusReq.current = null;
      el.focus();
    }
  });

  const url = waiting?.url;
  const attempt = useMemo(
    () => (url !== undefined ? { url, codeDeadline: expiresAt } : null),
    [url, expiresAt],
  );

  return {
    phase,
    attempt,
    available,
    line,
    code,
    setCode(v: string) {
      setCodeState(v);
      o.fields.change("code");
    },
    codeError: o.fields.errors.code,
    blurCode(e: { relatedTarget: EventTarget | null }) {
      o.fields.blur("code", e);
    },
    start,
    submit,
    cancel,
    pendingLabel,
    panelRef: panelRef as RefObject<HTMLDivElement | null>,
  };
}

export type AgySignIn = ReturnType<typeof useAgySignIn>;
