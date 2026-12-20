import {
  ApiError,
  RUNNER_AGENTS_PAGE,
  RUNNER_NOT_CONNECTED,
  type RunnerAgent,
  type RunnerDetail,
} from "@brownie/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  type Ref,
  use,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { CodeText } from "@/components/code-text";
import { ErrorLine } from "@/components/error-line";
import { InlineOutcome } from "@/components/inline-outcome";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { formatClockTime } from "@/features/session/format";
import { linkClass, monoClass, smallClass } from "@/features/settings/shared";
import { FORM_MSG } from "@/lib/form-messages";
import {
  fetchRunnerAgents,
  repinHostKey,
  runnerQueryKey,
  runnerQueryOptions,
  startRunnerCheck,
} from "./api";
import { CheckList } from "./check-list";
import { KeyBlock } from "./copy-block";
import { DeleteRunner } from "./delete-runner";
import { HostKeyChange } from "./host-key-change";
import { hostKeyText } from "./host-key-format";
import { agentCount, RUNNER_PAGE_COPY as COPY } from "./messages";
import { NewKey } from "./new-key";
import { takeSetupFocus } from "./pending-focus";
import { NoBreakCodeText, NoBreakHyphens } from "./runner-notice";
import { RunnerStatusLine } from "./runner-status";
import { HttpNote, usesHttp } from "./server-address-field";
import { SetupSection } from "./setup-section";

type FocusTarget = "setup" | "checks" | "status";

/** How long a focus request waits for its heading to mount before it is dropped (a later mount must not steal focus). */
const FOCUS_REQUEST_MS = 2000;

type RunnerPageState = {
  runner: RunnerDetail;
  /** Starts a check; the rows read Checking… at once and the page polls until the run ends. */
  checkAgain(): void;
  /** Why the last Check again didn't start, until the next one. */
  checkFailed: string | undefined;
  /** Setup stays up from the first Connect until one succeeds, even when the runner's status moves on (a failed connect). */
  setupLatched: boolean;
  latchSetup(latched: boolean): void;
  /** The host-key change block's id: a held Connect points at it. */
  hostKeyBlockId: string;
  /** A connect is in flight in Setup: New key waits for it. */
  setupBusy: boolean;
  setSetupBusy(busy: boolean): void;
  /** The heading focus is waiting to move to: Setup after Add or a new key, Checks after the first connect, Status after a re-pin. */
  focusRequest: FocusTarget | undefined;
  requestFocus(target: FocusTarget): void;
  clearFocus(): void;
};

/** Whether the runner has never connected, or was given a new key and hasn't since (the server's "Not connected"). */
export const isNotConnected = (r: Pick<RunnerDetail, "status" | "reason">) =>
  r.status === "unavailable" && r.reason === RUNNER_NOT_CONNECTED;

/** Whether an SSH runner's connection is up now (its Connection check passed); a new key drops it. */
export const isConnected = (r: Pick<RunnerDetail, "status" | "checks">) =>
  r.status === "ready" || r.checks.some((c) => c.id === "connection" && c.status === "ok");

/**
 * Whether Setup shows: while the runner has never connected (or was just given a new key) and from the first Connect
 * until one succeeds. A changed host key is the block's alone, unless the server still has the runner as never connected.
 */
export const setupShowing = (r: RunnerDetail, latched: boolean) =>
  r.connection.hostKeyChange ? isNotConnected(r) : isNotConnected(r) || latched;

/** A check that didn't start: the server's refusal in its words, else that it couldn't be reached. */
const checkFailureText = (e: unknown) => (e instanceof ApiError ? e.message : FORM_MSG.unreachable);

const RunnerPageContext = createContext<RunnerPageState | null>(null);

function useRunnerPage(): RunnerPageState {
  const ctx = use(RunnerPageContext);
  if (!ctx) throw new Error("RunnerPage sections must sit inside <RunnerPage.Provider>");
  return ctx;
}

/** The runner's detail and its Check again, for the page's sections. */
function RunnerPageProvider({ runner, children }: { runner: RunnerDetail; children: ReactNode }) {
  const qc = useQueryClient();
  const key = runnerQueryKey(runner.name);
  const check = useMutation({
    mutationFn: () => startRunnerCheck(runner.name),
    onMutate: async () => {
      // A read already on its way carries the run before this one: it must not land after the swap, or the rows flip
      // back and the summary is announced twice.
      await qc.cancelQueries({ queryKey: key, exact: true });
      // Every row swaps to Checking… now; the detail's `checking` keeps the poll going until the run ends.
      qc.setQueryData(key, (d: RunnerDetail | undefined) => (d ? { ...d, checking: true } : d));
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key, exact: true }),
  });
  const hostKeyBlockId = useId();
  const [setupLatched, latchSetup] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [focusRequest, setFocusRequest] = useState<FocusTarget>();
  // A request whose heading never mounts (no checks rendered, say) expires.
  useEffect(() => {
    if (!focusRequest) return;
    const t = setTimeout(() => setFocusRequest(undefined), FOCUS_REQUEST_MS);
    return () => clearTimeout(t);
  }, [focusRequest]);
  // Add SSH runner left a note to land on Setup.
  const addedName = runner.name;
  useEffect(() => {
    if (takeSetupFocus(addedName)) setFocusRequest("setup");
  }, [addedName]);
  const state: RunnerPageState = {
    runner,
    hostKeyBlockId,
    setupLatched,
    latchSetup,
    setupBusy,
    setSetupBusy,
    focusRequest,
    requestFocus: setFocusRequest,
    clearFocus: () => setFocusRequest(undefined),
    checkAgain: () => {
      if (!runner.checking) check.mutate();
    },
    checkFailed: check.isError ? checkFailureText(check.error) : undefined,
  };
  return <RunnerPageContext value={state}>{children}</RunnerPageContext>;
}

/**
 * Focuses `ref` when the page asks for `target` (after Add, a new key or the first connect), once the heading is
 * there: the request waits until the section mounts.
 */
function useHeadingFocus(target: FocusTarget, ref: { current: HTMLElement | null }) {
  const { focusRequest, clearFocus } = useRunnerPage();
  useEffect(() => {
    if (focusRequest !== target || !ref.current) return;
    ref.current.focus();
    clearFocus();
  }, [focusRequest, target, ref, clearFocus]);
}

/** One section of the page: a heading, then its content. */
function Section({
  title,
  children,
  headingRef,
}: {
  title: string;
  children: ReactNode;
  /** A heading focus moves to (the section's own `tabIndex`). */
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-2">
      <h3
        id={id}
        ref={headingRef}
        tabIndex={headingRef ? -1 : undefined}
        className="text-[0.8125rem] font-medium outline-none" // ui-contract:allow programmatic focus target, not interactive
      >
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * The host-key change (design B6), at the top of the page while the connection is blocked on it: the pinned and offered
 * keys, and Trust the new host key re-pins the offered one (the server refuses if the host offers another by then).
 */
function HostKeyChangeSection() {
  const { runner, requestFocus, hostKeyBlockId } = useRunnerPage();
  const qc = useQueryClient();
  const [failed, setFailed] = useState<string>();
  const change = runner.connection.hostKeyChange;
  // Re-pinned but still unreachable: the block is gone, and the reason it gives is Status's (until the page has it).
  if (!change)
    return failed && !runner.reason ? <InlineOutcome tone="error">{failed}</InlineOutcome> : null;
  // The offered key as "<type> SHA256:<base64>": the server matches the SHA256 part.
  const sha256 = change.offered.split(" ").at(-1) ?? "";
  const trust = async () => {
    setFailed(undefined);
    try {
      const result = await repinHostKey(runner.name, sha256);
      if (result.state !== "ready") setFailed(result.reason ?? FORM_MSG.unreachable);
      await qc.invalidateQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
      // The block is about to go: focus moves to Status, where the runner's state reads.
      requestFocus("status");
    } catch (e) {
      setFailed(checkFailureText(e));
      await qc.invalidateQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
    }
  };
  return (
    <div className="grid gap-1">
      <HostKeyChange
        id={hostKeyBlockId}
        runnerLabel={runner.label}
        oldFingerprint={change.pinned}
        newFingerprint={change.offered}
        onTrust={trust}
      />
      <InlineOutcome tone={failed ? "error" : undefined}>{failed}</InlineOutcome>
    </div>
  );
}

/** Status: the status line, its reason when it isn't ready, "Last checked 14:32" and Check again (design B4). */
function StatusSection() {
  const { runner, checkAgain, checkFailed, setupLatched } = useRunnerPage();
  const heading = useRef<HTMLHeadingElement>(null);
  useHeadingFocus("status", heading);
  // One error, one place: Setup shows it under Connect (Status reads Not connected, no reason); a changed host key is
  // the block's alone; otherwise the reason is Status's.
  const setupShown = setupShowing(runner, setupLatched);
  const showReason =
    runner.reason && !isNotConnected(runner) && !setupShown && !runner.connection.hostKeyChange;
  return (
    <Section title={COPY.status} headingRef={heading}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <RunnerStatusLine
          status={setupShown ? "unavailable" : runner.status}
          reason={setupShown ? RUNNER_NOT_CONNECTED : runner.reason}
          failed={runner.failed}
          warnings={runner.warnings}
        />
        {runner.lastCheckedAt && (
          <span className={`${smallClass} text-muted-foreground`}>
            {COPY.lastChecked(formatClockTime(runner.lastCheckedAt, new Date()))}
          </span>
        )}
        {/* Held, not disabled, while a check runs: focus stays on it (design J). Nothing to check before Connect. */}
        {!setupShown && (
          <Button
            variant="outline"
            size="sm"
            aria-disabled={runner.checking || undefined}
            onClick={checkAgain}
          >
            {runner.checking && <Spinner />}
            {COPY.checkAgain}
          </Button>
        )}
      </div>
      {showReason && runner.reason && (
        <p className={`${smallClass} text-muted-foreground [overflow-wrap:anywhere]`}>
          <NoBreakCodeText text={runner.reason} />
        </p>
      )}
      <InlineOutcome tone={checkFailed ? "error" : undefined}>{checkFailed}</InlineOutcome>
    </Section>
  );
}

function ChecksSection() {
  const { runner } = useRunnerPage();
  // Never checked: no rows to show, and the design has no words for it; Check again stays in Status.
  if (runner.checks.length === 0 && !runner.checking) return null;
  return <ChecksBody runner={runner} />;
}

function ChecksBody({ runner }: { runner: RunnerDetail }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useHeadingFocus("checks", heading);
  return (
    <Section title={COPY.checks} headingRef={heading}>
      <CheckList
        checks={runner.checks}
        checking={runner.checking}
        lastCheckedAt={runner.lastCheckedAt}
      >
        <CheckList.Announcer />
        <CheckList.Rows />
      </CheckList>
    </Section>
  );
}

/**
 * Setup (design C1), until the first connect succeeds: while the runner has never connected (or has a new key and
 * hasn't since), and from the first Connect until one succeeds. When it does, Setup gives way to Checks.
 */
function SetupPageSection() {
  const {
    runner,
    setupLatched,
    latchSetup,
    requestFocus,
    setSetupBusy,
    setupBusy,
    hostKeyBlockId,
  } = useRunnerPage();
  const qc = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  useHeadingFocus("setup", heading);
  if (!setupShowing(runner, setupLatched)) return null;

  async function done(connected: boolean) {
    const key = runnerQueryKey(runner.name);
    await qc.invalidateQueries({ queryKey: key, exact: true });
    if (!connected) return;
    // The connect starts the checks; when none is running or has run, start them here.
    const fresh = qc.getQueryData<RunnerDetail>(key);
    if (fresh && !fresh.checking && fresh.checks.length === 0) {
      await startRunnerCheck(runner.name).catch(() => {});
      await qc.invalidateQueries({ queryKey: key, exact: true });
    }
    latchSetup(false);
    // Checks only has a heading to take focus once a run is on or has finished.
    const after = qc.getQueryData<RunnerDetail>(key);
    requestFocus(after && (after.checking || after.checks.length > 0) ? "checks" : "status");
  }

  return (
    <SetupSection
      runner={runner}
      headingRef={heading}
      onAttempt={() => latchSetup(true)}
      onBusyChange={setSetupBusy}
      onDone={done}
      heldBy={runner.connection.hostKeyChange ? hostKeyBlockId : undefined}
      newKey={
        <NewKey
          runner={runner}
          connected={isConnected(runner)}
          disabled={setupBusy}
          onRekeyed={() => {
            latchSetup(false);
            requestFocus("setup");
          }}
        />
      }
    />
  );
}

/** Connection (SSH runners): Host, Port and User, the fixed Isolation, the public key and the pinned host key (design B4). */
function ConnectionSection() {
  const { runner, setupLatched, latchSetup, requestFocus, setupBusy } = useRunnerPage();
  const c = runner.connection;
  // Setup shows the key itself.
  const setupShown = setupShowing(runner, setupLatched);
  const noteId = useId();
  const newKey = (
    <NewKey
      runner={runner}
      connected={isConnected(runner)}
      disabled={setupBusy}
      onRekeyed={() => {
        latchSetup(false);
        requestFocus("setup");
      }}
    />
  );
  return (
    <Section title={COPY.connection}>
      <div className="grid gap-0">
        {c.host && (
          <ReadOnlyLine label={COPY.host}>
            <span className={monoClass}>{c.host}</span>
          </ReadOnlyLine>
        )}
        {c.port !== undefined && <ReadOnlyLine label={COPY.port}>{c.port}</ReadOnlyLine>}
        {c.user && (
          <ReadOnlyLine label={COPY.user}>
            <span className={monoClass}>{c.user}</span>
          </ReadOnlyLine>
        )}
        <ReadOnlyLine label={COPY.isolation} describedBy={noteId}>
          {c.isolation === "docker" ? "Docker" : "Host"}
        </ReadOnlyLine>
        <p id={noteId} className={`${smallClass} text-muted-foreground`}>
          {COPY.isolationNote}
        </p>
      </div>
      {c.publicKey && !setupShown && (
        <div className="grid gap-1">
          <h4 className={`${smallClass} text-muted-foreground`}>{COPY.publicKey}</h4>
          <KeyBlock value={c.publicKey} copyLabel={COPY.copyPublicKey}>
            {newKey}
          </KeyBlock>
        </div>
      )}
      {c.hostKey && (
        <div className="grid gap-1">
          <h4 className={`${smallClass} text-muted-foreground`}>{COPY.hostKey}</h4>
          <p className={`${monoClass} select-text [overflow-wrap:anywhere]`}>
            {hostKeyText(c.hostKey)}
          </p>
        </div>
      )}
    </Section>
  );
}

/** Server address (SSH runners): the tunnel, or the typed address (design C5). */
function ServerAddressSection() {
  const { runner } = useRunnerPage();
  const a = runner.connection.serverAddress;
  if (!a) return null;
  return (
    <Section title={COPY.serverAddress}>
      {a.mode === "tunnel" ? (
        <p className="text-sm">{COPY.tunnel}</p>
      ) : (
        // Typed addresses are edited in S1; here the address is a read-only line.
        <>
          <ReadOnlyLine label={COPY.address}>{a.url}</ReadOnlyLine>
          {usesHttp(a.url) && <HttpNote />}
        </>
      )}
    </Section>
  );
}

/** Agents: links, five at a time, then "Show N more" (design B4). */
function AgentsSection() {
  const { runner } = useRunnerPage();
  const [more, setMore] = useState<RunnerAgent[]>([]);
  // The first page is read again (the check's poll, a refocus) while later pages stay: an agent that moved between
  // pages is listed once.
  const shown = [...new Map([...runner.agents.items, ...more].map((a) => [a.ref, a])).values()];
  const rest = runner.agents.total - shown.length;
  // Agents the viewer can't see are named by their owner's label, plain text (vis §8).
  const chiefs = runner.chiefsOfStaff ?? [];
  const next = useMutation({
    mutationFn: () => fetchRunnerAgents(runner.name, shown.length),
    onSuccess: (page) => setMore((m) => [...m, ...page.items]),
  });
  return (
    <Section title={COPY.agents}>
      <p className={`${smallClass} text-muted-foreground tabular-nums`}>
        {agentCount(runner.agents.total + chiefs.length)}
      </p>
      {shown.length + chiefs.length > 0 && (
        <ul className="grid gap-1">
          {shown.map((a) => (
            <li key={a.ref}>
              <Link
                to="/agents/$ref/chat"
                params={{ ref: a.ref }}
                className={`${linkClass} text-sm`}
              >
                {a.displayName}{" "}
                <span className={`${monoClass} text-muted-foreground`}>@{a.handle}</span>
              </Link>
            </li>
          ))}
          {chiefs.map((label) => (
            <li key={`cos:${label}`} className="text-sm">
              {label}
            </li>
          ))}
        </ul>
      )}
      {rest > 0 && (
        <Button
          variant="ghost"
          size="sm"
          // Pulled back by its padding, so its label lines up with the links above.
          className="-ml-2.5 w-fit"
          aria-busy={next.isPending || undefined}
          onClick={() => !next.isPending && next.mutate()}
        >
          {next.isPending && <Spinner />}
          {COPY.showMore(Math.min(rest, RUNNER_AGENTS_PAGE))}
        </Button>
      )}
    </Section>
  );
}

function DeleteSection() {
  const { runner } = useRunnerPage();
  return (
    <Section title={COPY.delete}>
      <DeleteRunner runner={runner} />
    </Section>
  );
}

/** The runner page's sections; a variant composes the ones its runner has (design B4). */
export const RunnerPage = {
  Provider: RunnerPageProvider,
  HostKeyChange: HostKeyChangeSection,
  Setup: SetupPageSection,
  Status: StatusSection,
  Checks: ChecksSection,
  Connection: ConnectionSection,
  ServerAddress: ServerAddressSection,
  Agents: AgentsSection,
  Delete: DeleteSection,
};

/** This machine's runners: Status, Checks and Agents; they can't be deleted, so no Delete at all (design B4). */
function ThisMachineRunnerPage({ runner }: { runner: RunnerDetail }) {
  return (
    <RunnerPage.Provider key={runner.name} runner={runner}>
      <RunnerPage.Status />
      <RunnerPage.Checks />
      <RunnerPage.Agents />
    </RunnerPage.Provider>
  );
}

/** An SSH runner: every section, in design B4's order. */
function SshRunnerPage({ runner }: { runner: RunnerDetail }) {
  return (
    <RunnerPage.Provider key={runner.name} runner={runner}>
      <RunnerPage.HostKeyChange />
      <RunnerPage.Setup />
      <RunnerPage.Status />
      <RunnerPage.Checks />
      <RunnerPage.Connection />
      <RunnerPage.ServerAddress />
      <RunnerPage.Agents />
      <RunnerPage.Delete />
    </RunnerPage.Provider>
  );
}

/** An unknown runner reads the server's "Runner `x` doesn't exist on this server." (spec §6.3); anything else retries. */
function LoadFailed({ error, retry }: { error: Error; retry(): void }) {
  if (error instanceof ApiError && error.status === 404)
    return (
      <p className="text-sm">
        <CodeText text={error.message} />
      </p>
    );
  return <ErrorLine text={COPY.loadFailed} onRetry={retry} />;
}

/** `/settings/runners/<name>`: the "← Runners" lead row, the runner's label, then its sections. */
export function RunnerPageView({ name }: { name: string }) {
  const query = useQuery(runnerQueryOptions(name));
  const runner = query.data;
  return (
    <div className="grid max-w-xl min-w-0 gap-6">
      <div className="grid gap-1">
        <Link
          to="/settings/runners"
          className="inline-flex w-fit items-center text-[0.8125rem] leading-[1.125rem] text-muted-foreground hover:text-foreground hover:underline pointer-coarse:min-h-10"
        >
          {COPY.back}
        </Link>
        <h2 className="font-heading text-base leading-5 font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">
          <NoBreakHyphens>{runner?.label ?? name}</NoBreakHyphens>
        </h2>
      </div>
      {!runner && query.isError && (
        <LoadFailed error={query.error} retry={() => void query.refetch()} />
      )}
      {runner &&
        (runner.connection.kind === "ssh" ? (
          <SshRunnerPage runner={runner} />
        ) : (
          <ThisMachineRunnerPage runner={runner} />
        ))}
    </div>
  );
}
