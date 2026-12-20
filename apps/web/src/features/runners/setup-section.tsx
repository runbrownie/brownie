import { ApiError, type OfferedHostKey, type RunnerDetail } from "@brownie/shared";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { Elapsed } from "@/components/elapsed";
import { InlineOutcome } from "@/components/inline-outcome";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { monoClass, smallClass } from "@/features/settings/shared";
import { FORM_MSG } from "@/lib/form-messages";
import { connectRunner, fetchHostKey, trustHostKey } from "./api";
import { CopyAction, KeyBlock } from "./copy-block";
import { fingerprintText } from "./host-key-format";
import { SETUP_COPY as COPY, RUNNER_PAGE_COPY } from "./messages";
import { NoBreakCodeText, NoBreakHyphens } from "./runner-notice";

/** How long a connect runs before its elapsed time shows (DESIGN "Long operations"). */
const ELAPSED_AFTER_MS = 10_000;

/** The host key file `ssh-keygen -lf` reads for a key type: "ssh-ed25519" is ed25519, "ecdsa-sha2-nistp256" ecdsa. */
const keyFile = (type: string): string =>
  type.includes("ed25519") ? "ed25519" : type.includes("ecdsa") ? "ecdsa" : "rsa";

export const failureText = (e: unknown) =>
  e instanceof ApiError ? e.message : FORM_MSG.unreachable;

/**
 * Setup (design C1, C2), at the top of the runner page until the first connect succeeds: the key to authorize on the
 * machine, then Connect. With no host key pinned, Connect shows the key the host offers first and pins it on "Trust and
 * connect"; with one pinned (after a new key) it connects at once. `onAttempt` tells the page to keep Setup up until a
 * connect succeeds; `onDone` is told how each connect ended.
 */
export function SetupSection({
  runner,
  headingRef,
  onAttempt,
  onBusyChange,
  onDone,
  newKey,
  heldBy,
}: {
  runner: Pick<RunnerDetail, "name" | "label" | "connection">;
  headingRef: Ref<HTMLHeadingElement>;
  onAttempt(): void;
  /** Whether a connect is in flight (the page holds New key meanwhile). */
  onBusyChange(busy: boolean): void;
  onDone(connected: boolean): Promise<void> | void;
  /** New key, beside Copy public key. */
  newKey?: ReactNode;
  /** The id of the host-key change block while one stands: Connect is held until it is trusted, and says nothing of its own. */
  heldBy?: string | undefined;
}) {
  const headingId = useId();
  const connectRef = useRef<HTMLButtonElement>(null);
  const reviewRef = useRef<HTMLDivElement>(null);
  /** When the connect in flight began; none while idle or reading the key to show. */
  const [since, setSince] = useState<string>();
  /** The host's key, shown for the person to check; it stays while Trust and connect runs. */
  const [offered, setOffered] = useState<OfferedHostKey>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const { name, label, connection } = runner;
  const pinned = Boolean(connection.hostKey);
  // A new key makes Setup read "Replace…"; a first connect that failed after the pin is still the first key.
  const [replacing, setReplacing] = useState(pinned);
  const prevKey = useRef(connection.publicKey);
  const user = connection.user ?? "";
  const running = busy;

  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  // A new key starts Setup over: step 1 reads "Replace…" and nothing of the old key's attempt is left.
  useEffect(() => {
    if (prevKey.current === connection.publicKey) return;
    prevKey.current = connection.publicKey;
    setReplacing(true);
    setOffered(undefined);
    setFailed(undefined);
  }, [connection.publicKey]);

  // The key to check takes focus once it is on screen: the button that was pressed is gone.
  const reviewing = offered !== undefined;
  useEffect(() => {
    if (reviewing) reviewRef.current?.focus();
  }, [reviewing]);

  async function finish(attempt: () => Promise<{ state: string; reason?: string | undefined }>) {
    setBusy(true);
    setSince(new Date().toISOString());
    try {
      const result = await attempt();
      if (result.state === "ready") {
        await onDone(true);
        return;
      }
      setFailed(result.reason ?? FORM_MSG.unreachable);
    } catch (e) {
      setFailed(failureText(e));
    }
    // Trusting may have pinned the key even though the connect failed: the next Connect starts from the page's detail.
    setOffered(undefined);
    setBusy(false);
    await onDone(false);
  }

  async function connect() {
    if (busy || heldBy) return;
    setFailed(undefined);
    onAttempt();
    if (pinned) return finish(() => connectRunner(name));
    setBusy(true);
    setSince(new Date().toISOString());
    try {
      const key = await fetchHostKey(name);
      setOffered(key);
    } catch (e) {
      setFailed(failureText(e));
    }
    setBusy(false);
  }

  function cancel() {
    if (busy) return;
    setOffered(undefined);
    setFailed(undefined);
    queueMicrotask(() => connectRef.current?.focus());
  }

  const key = offered;
  const file = key ? keyFile(key.type) : "ed25519";
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-3">
      <h3
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="text-[0.8125rem] font-medium outline-none" // ui-contract:allow programmatic focus target, not interactive
      >
        {COPY.title}
      </h3>
      <div className="grid min-w-0 gap-2">
        <p className="text-sm [overflow-wrap:anywhere]">
          <NoBreakCodeText
            text={replacing ? COPY.replaceKey(user, label) : COPY.addKey(user, label)}
          />
        </p>
        {connection.publicKey && (
          <KeyBlock value={connection.publicKey} copyLabel={RUNNER_PAGE_COPY.copyPublicKey}>
            {newKey}
          </KeyBlock>
        )}
      </div>
      <div className="grid min-w-0 gap-2">
        <p className="text-sm">{COPY.connectStep}</p>
        {key ? (
          <div
            ref={reviewRef}
            tabIndex={-1}
            className="grid min-w-0 gap-2 border-l border-border pl-3 outline-none" // ui-contract:allow programmatic focus target, not interactive
          >
            <p className={`${smallClass} [overflow-wrap:anywhere]`}>
              <NoBreakHyphens>{COPY.hostKeyIs(label)}</NoBreakHyphens>{" "}
              <span className={`${monoClass} select-text`}>
                {fingerprintText(key.sha256, key.type)}
              </span>
            </p>
            <p className={`${smallClass} text-muted-foreground [overflow-wrap:anywhere]`}>
              <NoBreakCodeText text={COPY.checkIt(file, label)} />
            </p>
            <CopyAction
              text={`ssh-keygen -lf /etc/ssh/ssh_host_${file}_key.pub`}
              label={COPY.copyCommand}
              accessibleName={COPY.copyCommandName}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                aria-disabled={running || undefined}
                aria-busy={running || undefined}
                onClick={() => !running && void finish(() => trustHostKey(name, key.sha256))}
              >
                {running && <Spinner />}
                {COPY.trust}
              </Button>
              <Button variant="ghost" aria-disabled={running || undefined} onClick={cancel}>
                {COPY.cancel}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            ref={connectRef}
            className="w-fit"
            aria-disabled={running || heldBy ? true : undefined}
            aria-describedby={heldBy}
            aria-busy={running || undefined}
            onClick={() => void connect()}
          >
            {running && <Spinner />}
            {COPY.connect}
          </Button>
        )}
        <InlineOutcome
          multiline
          tone={running ? "pending" : failed && !heldBy ? "error" : undefined}
        >
          {running ? (
            <>
              {COPY.connecting} {since && <Elapsed since={since} hideUnderMs={ELAPSED_AFTER_MS} />}
            </>
          ) : (
            failed && !heldBy && <NoBreakCodeText text={failed} />
          )}
        </InlineOutcome>
      </div>
    </section>
  );
}
