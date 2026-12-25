import { type CredentialSummary, type HarnessId, nameSchema } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { CircleAlert } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Elapsed } from "@/components/elapsed";
import { FormOutcome, useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { HarnessLogo } from "@/components/harness-logo";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { notify } from "@/components/ui/toaster";
import { agySignInQueryOptions } from "@/features/settings/agy-sign-in/api";
import {
  GOOGLE_METHOD_HINT,
  GOOGLE_SIGN_IN_MSG,
  GoogleSignInPanel,
} from "@/features/settings/agy-sign-in/google-sign-in";
import { useAgySignIn } from "@/features/settings/agy-sign-in/use-agy-sign-in";
import { credentialsQueryOptions } from "@/features/settings/api";
import { codexSignInQueryOptions } from "@/features/settings/codex-sign-in/api";
import { CHATGPT_MSG, ChatgptSignInBody } from "@/features/settings/codex-sign-in/chatgpt-sign-in";
import { LIVE_STATES, useCodexSignIn } from "@/features/settings/codex-sign-in/use-codex-sign-in";
import { AddCredentialForm } from "@/features/settings/forms/add-credential-form";
import { SignInPanel } from "@/features/settings/sign-in/sign-in-panel";
import { useSignIn } from "@/features/settings/sign-in/use-sign-in";

/** Design §3.3: the line that replaces the rows while a sign-in waits on the person. */
export const WAITING = "Waiting for you to finish signing in";
const CLAUDE_ROW = { label: "Sign in with Claude", note: "Use your Claude Pro or Max account" };
const CHATGPT_ROW = {
  label: "Sign in with ChatGPT",
  note: "Use your ChatGPT account (runs Codex)",
};
/** Antigravity's row (spec §8): its second line is the Google method's hint, the consent note in it. */
const GOOGLE_ROW = { label: GOOGLE_SIGN_IN_MSG.method, note: GOOGLE_METHOD_HINT };
const KEY_TOGGLE = "Use an API key or token";
const STARTING = "Starting…";
/** Elapsed time joins the waiting line after 10 s (DESIGN.md: long operations). */
const ELAPSED_AFTER_MS = 10_000;

/**
 * A name for a credential added by a sign-in row, which asks for none: "<handle>-<word>", with "-2", "-3"… when it is
 * taken. A handle that can't start a name (a leading digit) gives "<word>" instead. Every answer passes nameSchema:
 * past "-999" the suffix goes on "<word>", and failing that on a time stamp.
 */
export function suggestName(handle: string, word: string, existing: readonly string[]): string {
  const room = 40 - word.length - 5; // "-" before the word, and up to "-999" after it
  const head = handle.slice(0, Math.max(0, room)).replace(/-+$/, "");
  const valid = (n: string) => nameSchema.safeParse(n).success;
  const base = valid(`${head}-${word}`) ? `${head}-${word}` : word;
  const taken = new Set(existing);
  const free = (n: string) => valid(n) && !taken.has(n);
  if (free(base)) return base;
  for (let n = 2; n < 100_000; n++) {
    // A suffix too long for "<handle>-<word>" goes on the bare word.
    const c = valid(`${base}-${n}`) ? `${base}-${n}` : `${word}-${n}`;
    if (free(c)) return c;
  }
  return `${word}-${Date.now().toString(36)}`;
}

/** A sign-in that left the attempt behind: the reason, in crimson, above the rows (design §3.3 Failed). */
function FailedLine({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-sm text-destructive">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/** One method row (design §3.1): a button in the choice-card family, an action and never a selection. */
function MethodRow({
  harness,
  label,
  note,
  starting,
  blocked,
  onPress,
}: {
  harness: HarnessId;
  label: string;
  note: string;
  /** This row was pressed and its sign-in is starting. */
  starting: boolean;
  /** Another row's sign-in is starting: this one is disabled-shaped. */
  blocked: boolean;
  onPress(): void;
}) {
  return (
    <button
      type="button"
      disabled={blocked}
      // The pressed row keeps focus while it starts.
      aria-disabled={starting || undefined}
      aria-busy={starting || undefined}
      onClick={() => !starting && onPress()}
      className={cn(
        "flex min-h-14 w-full min-w-0 items-center gap-3 rounded-lg border border-input bg-card px-3 py-2 text-left transition-colors duration-150",
        "hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:hover:bg-muted",
      )}
    >
      {starting ? (
        <Spinner className="size-4 shrink-0" />
      ) : (
        <HarnessLogo id={harness} className="shrink-0" />
      )}
      <span className="grid min-w-0 flex-1">
        <span className="text-sm leading-5">{label}</span>
        <span className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
          {starting ? STARTING : note}
        </span>
      </span>
    </button>
  );
}

/** The waiting line, with the elapsed time after 10 s. Only the words are a status: the clock is not announced. */
function WaitingLine({ since, spinner }: { since: string; spinner: boolean }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-sm">
      {spinner ? <Spinner size="text" /> : null}
      <span role="status">{WAITING}</span>
      <span className="text-muted-foreground">
        <Elapsed since={since} hideUnderMs={ELAPSED_AFTER_MS} />
      </span>
    </p>
  );
}

/** When the current attempt was first shown here: the elapsed clock counts from it. */
function useSince(attemptId: string | undefined): string {
  const [seen, setSeen] = useState<{ id?: string; since: string }>({
    since: new Date().toISOString(),
  });
  if (attemptId !== seen.id) {
    const next = { ...(attemptId ? { id: attemptId } : {}), since: new Date().toISOString() };
    setSeen(next);
    return next.since;
  }
  return seen.since;
}

/**
 * Step 1's sign-in host (spec §7.4, design §3.3): the method rows, the inline sign-ins they start, and the API-key
 * expansion. It owns Idle, Starting, Waiting, Failed and Cancelled; a connected credential goes to `onConnected`,
 * whose host shows Connected. Live attempts resume: the step waits on both sign-in GETs before this mounts, so a
 * refresh opens on Waiting, never on Idle first.
 */
export function OnboardingConnect({
  existing,
  handle,
  onConnected,
}: {
  /** Every credential name, so a suggested one is free. */
  existing: readonly string[];
  /** The signed-in person's handle: suggested names start with it. */
  handle: string;
  onConnected(c: CredentialSummary): void;
}) {
  const qc = useQueryClient();
  const formRef = useRef<HTMLFormElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const o = useOutcome();
  const fields = useFieldErrors<"name" | "code">({
    form: formRef,
    fields: ["name", "code"],
    checks: {},
  });
  const claude = useSignIn({
    purpose: "create",
    fields,
    outcome: o,
    onDone: onConnected,
    // The panel unmounts when the attempt ends: the rows come back and this host places focus (below).
    focusPrimaryOnEnd: false,
  });
  const claudeName = suggestName(handle, "claude", existing);

  const { data: codexStatus } = useQuery(codexSignInQueryOptions);
  const { data: agyStatus } = useQuery(agySignInQueryOptions);
  const googleOffered = agyStatus?.available === true;
  // With neither sign-in offered here, the API-key form is the only way on: it opens with the step ("default", so it
  // leaves the arrival focus on the heading), and Cancel still folds it to its toggle.
  const [keyOpen, setKeyOpen] = useState<boolean | "default">(() =>
    !claude.available && codexStatus?.available !== true && !googleOffered ? "default" : false,
  );
  const chatgptName = suggestName(handle, "chatgpt", existing);
  const codex = useCodexSignIn({
    purpose: "create",
    name: chatgptName,
    resume: codexStatus?.attempt,
    onSettled(a) {
      void (async () => {
        const list = await qc.fetchQuery({ ...credentialsQueryOptions, staleTime: 0 });
        const c = list.find((x) => x.name === (a.name ?? chatgptName));
        if (c) onConnected(c);
      })();
    },
  });

  const google = useAgySignIn({
    purpose: "create",
    fields,
    outcome: o,
    enabled: googleOffered,
    onDone(r) {
      notify({ text: GOOGLE_SIGN_IN_MSG.signedInAs(r.email) });
      onConnected(r.credential);
    },
  });

  const claudeWaiting =
    claude.phase === "ready" || claude.phase === "exchanging" || claude.phase === "verifying";
  const codexAttempt = codex.attempt;
  const codexWaiting = codexAttempt !== null && LIVE_STATES.has(codexAttempt.state);
  const googleWaiting = google.phase === "ready" || google.phase === "exchanging";
  const since = useSince(
    claudeWaiting
      ? claude.attempt?.attemptId
      : googleWaiting
        ? google.attempt?.url
        : codexAttempt?.attemptId,
  );

  // Each view replaces the block that held focus (the pressed row, Cancel, Connect): when focus has dropped to the
  // page, the new view takes it. Claude's Waiting is left to useSignIn, which focuses Open sign-in page. A view that
  // opens on arrival (a resumed attempt) never moves focus: the heading has it.
  const view = claudeWaiting
    ? "claude"
    : googleWaiting
      ? "google"
      : codexWaiting
        ? "codex"
        : "idle";
  const shownView = useRef(view);
  const rowsRef = useRef<HTMLDivElement>(null);
  const codexRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    const now = document.activeElement;
    if (now !== null && now !== document.body && now.isConnected) return;
    const target =
      view === "idle"
        ? rowsRef.current?.querySelector<HTMLElement>("button:not(:disabled)")
        : view === "codex"
          ? (codexRef.current?.querySelector<HTMLElement>("a[href]") ?? codexRef.current)
          : null;
    target?.focus();
  }, [view]);

  if (claudeWaiting) {
    const busy = claude.phase !== "ready";
    return (
      <form
        ref={formRef}
        aria-label={CLAUDE_ROW.label}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void claude.submit(claudeName);
        }}
        className="grid gap-4"
      >
        <WaitingLine since={since} spinner />
        {fields.errors.name ? <FailedLine>{fields.errors.name}</FailedLine> : null}
        <SignInPanel s={claude} frame="inline" codeRef={codeRef} />
        <FormOutcome outcome={o.outcome} pending={claude.pendingLabel} />
        <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
          <Button type="submit" aria-disabled={busy || undefined} className="w-full sm:w-auto">
            {busy ? <Spinner /> : null}
            {busy ? claude.pendingLabel : "Connect"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="w-full sm:w-auto"
            data-skip-validate
            aria-disabled={busy || undefined}
            onClick={() => !busy && void claude.cancel()}
          >
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  if (googleWaiting) {
    const busy = google.phase !== "ready";
    return (
      <form
        ref={formRef}
        aria-label={GOOGLE_ROW.label}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void google.submit();
        }}
        className="grid gap-4"
      >
        <WaitingLine since={since} spinner />
        <GoogleSignInPanel s={google} frame="inline" codeRef={codeRef} />
        <FormOutcome outcome={o.outcome} pending={google.pendingLabel} />
        <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
          <Button type="submit" aria-disabled={busy || undefined} className="w-full sm:w-auto">
            {busy ? <Spinner /> : null}
            {busy ? google.pendingLabel : "Connect"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="w-full sm:w-auto"
            data-skip-validate
            aria-disabled={busy || undefined}
            onClick={() => !busy && void google.cancel()}
          >
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  if (codexWaiting)
    return (
      <div
        ref={codexRef}
        tabIndex={-1}
        className="grid gap-4 outline-none" // ui-contract:allow focus lands here only when the link is missing
      >
        <WaitingLine since={since} spinner />
        {/* The waiting line above is the one status: the panel's own pending line would announce it twice. */}
        <ChatgptSignInBody s={codex} name={chatgptName} pendingLine={false} />
      </div>
    );

  const claudeStarting = claude.phase === "starting";
  const codexStarting = codex.starting;
  const googleStarting = google.phase === "starting";
  const starting = claudeStarting || codexStarting || googleStarting;
  const claudeOffered = claude.available;
  const chatgptOffered = codexStatus?.available === true;
  // Design §3.3 Failed: the reason the flow returned, and the rows again.
  const failed =
    claude.line?.tone === "error"
      ? claude.line.text
      : google.line?.tone === "error"
        ? google.line.text
        : codex.error
          ? codex.error
          : codexAttempt?.state === "expired"
            ? CHATGPT_MSG.expired
            : codexAttempt?.state === "failed"
              ? codexAttempt.failure === "name_taken"
                ? CHATGPT_MSG.nameTaken
                : CHATGPT_MSG.failed
              : undefined;

  return (
    <div ref={rowsRef} className="grid gap-3">
      {failed ? <FailedLine>{failed}</FailedLine> : null}
      {/* No reserved line in Idle: the rows sit under the help line, as Waiting's and Connected's blocks do. A
          refusal that leaves the attempt as it was (a sign-in that couldn't start) still shows here. */}
      {o.outcome.error != null || o.outcome.success != null ? (
        <FormOutcome outcome={o.outcome} />
      ) : null}
      <div className="grid gap-2">
        {claudeOffered ? (
          <MethodRow
            harness="claude"
            {...CLAUDE_ROW}
            starting={claudeStarting}
            blocked={codexStarting || googleStarting}
            onPress={() => {
              setKeyOpen(false);
              void claude.start();
            }}
          />
        ) : null}
        {chatgptOffered ? (
          <MethodRow
            harness="codex"
            {...CHATGPT_ROW}
            starting={codexStarting}
            blocked={claudeStarting || googleStarting}
            onPress={() => {
              setKeyOpen(false);
              void codex.start();
            }}
          />
        ) : null}
        {googleOffered ? (
          <MethodRow
            harness="antigravity"
            {...GOOGLE_ROW}
            starting={googleStarting}
            blocked={claudeStarting || codexStarting}
            onPress={() => {
              setKeyOpen(false);
              void google.start();
            }}
          />
        ) : null}
      </div>
      {keyOpen ? (
        <AddCredentialForm
          frame="inline"
          pick
          pasteOnly
          existing={[...existing]}
          initialName={suggestName(handle, "key", existing)}
          submitLabel="Connect"
          autoFocus={keyOpen !== "default"}
          onDone={onConnected}
          onCancel={() => setKeyOpen(false)}
        />
      ) : (
        <Button
          type="button"
          variant="ghost"
          disabled={starting}
          className="justify-self-start -ml-2.5"
          onClick={() => setKeyOpen(true)}
        >
          {KEY_TOGGLE}
        </Button>
      )}
    </div>
  );
}
