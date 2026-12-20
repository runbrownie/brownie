import { ApiError, RUNNER_AGENTS_PAGE, type RunnerAgent, type RunnerDetail } from "@brownie/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { createContext, type ReactNode, use, useId, useState } from "react";
import { CodeText, codeTextClass } from "@/components/code-text";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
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
import { DeleteRunner } from "./delete-runner";
import { HostKeyChange } from "./host-key-change";
import { agentCount, RUNNER_PAGE_COPY as COPY } from "./messages";
import { NoBreakHyphens } from "./runner-notice";
import { RunnerStatusLine } from "./runner-status";

type RunnerPageState = {
  runner: RunnerDetail;
  /** Starts a check; the rows read Checking… at once and the page polls until the run ends. */
  checkAgain(): void;
  /** Why the last Check again didn't start, until the next one. */
  checkFailed: string | undefined;
};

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
  const state: RunnerPageState = {
    runner,
    checkAgain: () => {
      if (!runner.checking) check.mutate();
    },
    checkFailed: check.isError ? checkFailureText(check.error) : undefined,
  };
  return <RunnerPageContext value={state}>{children}</RunnerPageContext>;
}

/** One section of the page: a heading, then its content. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-2">
      <h3 id={id} className="text-[0.8125rem] font-medium">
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
  const { runner } = useRunnerPage();
  const qc = useQueryClient();
  const [failed, setFailed] = useState<string>();
  const change = runner.connection.hostKeyChange;
  if (!change) return null;
  // The offered key as "<type> SHA256:<base64>": the server matches the SHA256 part.
  const sha256 = change.offered.split(" ").at(-1) ?? "";
  const trust = async () => {
    setFailed(undefined);
    try {
      await repinHostKey(runner.name, sha256);
    } catch (e) {
      setFailed(checkFailureText(e));
    }
    await qc.invalidateQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
  };
  return (
    <div className="grid gap-1">
      <HostKeyChange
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
  const { runner, checkAgain, checkFailed } = useRunnerPage();
  return (
    <Section title={COPY.status}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <RunnerStatusLine
          status={runner.status}
          failed={runner.failed}
          warnings={runner.warnings}
        />
        {runner.lastCheckedAt && (
          <span className={`${smallClass} text-muted-foreground`}>
            {COPY.lastChecked(formatClockTime(runner.lastCheckedAt, new Date()))}
          </span>
        )}
        {/* Held, not disabled, while a check runs: focus stays on it (design J). */}
        <Button
          variant="outline"
          size="sm"
          aria-disabled={runner.checking || undefined}
          onClick={checkAgain}
        >
          {runner.checking && <Spinner />}
          {COPY.checkAgain}
        </Button>
      </div>
      {runner.reason && (
        <p className={`${smallClass} text-muted-foreground [overflow-wrap:anywhere]`}>
          {runner.reason.split("`").map((part, i) =>
            i % 2 === 1 ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: a static split of one string
              <code key={i} className={codeTextClass}>
                {part}
              </code>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: a static split of one string
              <NoBreakHyphens key={i}>{part}</NoBreakHyphens>
            ),
          )}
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
  return (
    <Section title={COPY.checks}>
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

/** A key as selectable text on a code plate, with a named Copy button (design C1, J). */
function KeyBlock({ value, copyLabel }: { value: string; copyLabel: string }) {
  const { state, instant, copy } = useCopy();
  return (
    <div className="grid min-w-0 gap-1">
      <pre className="rounded-md border border-code-border bg-code px-2.5 py-1.5 font-mono text-[0.8125rem] whitespace-pre-wrap select-text [overflow-wrap:anywhere]">
        {value}
      </pre>
      <span className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          className="w-fit pointer-coarse:min-h-10"
          // A keyboard-triggered click (Enter/Space) has detail 0: its feedback is instant.
          onClick={(e) => void copy(value, e.detail === 0)}
        >
          <CopyIcon
            state={state}
            instant={instant}
            idle={<Copy aria-hidden="true" className="size-3.5" />}
          />
          {copyLabel}
        </Button>
        {state === "failed" && <CopyFailed />}
      </span>
    </div>
  );
}

/** Connection (SSH runners): Host, Port and User, the fixed Isolation, the public key and the pinned host key (design B4). */
function ConnectionSection() {
  const { runner } = useRunnerPage();
  const c = runner.connection;
  const noteId = useId();
  return (
    <Section title={COPY.connection}>
      <div className="grid gap-0">
        {c.host && <ReadOnlyLine label={COPY.host}>{c.host}</ReadOnlyLine>}
        {c.port !== undefined && <ReadOnlyLine label={COPY.port}>{c.port}</ReadOnlyLine>}
        {c.user && <ReadOnlyLine label={COPY.user}>{c.user}</ReadOnlyLine>}
        <ReadOnlyLine label={COPY.isolation} describedBy={noteId}>
          {c.isolation === "docker" ? "Docker" : "Host"}
        </ReadOnlyLine>
        <p id={noteId} className={`${smallClass} text-muted-foreground`}>
          {COPY.isolationNote}
        </p>
      </div>
      {c.publicKey && (
        <div className="grid gap-1">
          <h4 className={`${smallClass} text-muted-foreground`}>{COPY.publicKey}</h4>
          <KeyBlock value={c.publicKey} copyLabel={COPY.copyPublicKey} />
        </div>
      )}
      {c.hostKey && (
        <div className="grid gap-1">
          <h4 className={`${smallClass} text-muted-foreground`}>{COPY.hostKey}</h4>
          <p className={`${monoClass} select-text [overflow-wrap:anywhere]`}>{c.hostKey}</p>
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
        <ReadOnlyLine label={COPY.address}>{a.url}</ReadOnlyLine>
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
    <RunnerPage.Provider runner={runner}>
      <RunnerPage.Status />
      <RunnerPage.Checks />
      <RunnerPage.Agents />
    </RunnerPage.Provider>
  );
}

/** An SSH runner: every section, in design B4's order. */
function SshRunnerPage({ runner }: { runner: RunnerDetail }) {
  return (
    <RunnerPage.Provider runner={runner}>
      <RunnerPage.HostKeyChange />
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
