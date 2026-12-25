import {
  ApiError,
  type CreateChiefOfStaffBody,
  chiefDisplayNameSchema,
  HARNESSES,
  type HarnessId,
  type HarnessModel,
  type Onboarding,
} from "@brownie/shared";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CircleAlert, Pencil } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { Elapsed } from "@/components/elapsed";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  FullAccessBadge,
  sandboxRiskCopy,
  sshIdentityOf,
  unsandboxed,
} from "@/features/agents/sandbox-risk";
import { defaultLabels } from "@/features/agents/use-create-agent-state";
import { effortLabel } from "@/features/config/effort-field";
import {
  createChiefOfStaff,
  onboardingQueryOptions,
  skipOnboarding,
} from "@/features/onboarding/api";
import { ONBOARDING_FALLBACK, safeNext } from "@/features/onboarding/next";
import type { OnboardingSearch } from "@/features/onboarding/onboarding-page";
import { RUNNER_COPY } from "@/features/runners/messages";
import { credentialsQueryOptions, harnessModelsQueryOptions } from "@/features/settings/api";
import { MoreOptions } from "@/features/sheets/more-options";
import { FORM_MSG } from "@/lib/form-messages";
import { refreshSession } from "@/lib/session";

/** Both of step 2's ways out share one key, so the page's ← Back (drawn by the frame) knows one is under way. */
export const STEP_MEET_FINISHING = ["onboarding", "finish"] as const;

/** Design §4: who it is and that it's private. */
const ABOUT =
  "Tell it what you want done, in plain words. It builds your team of agents, hands out work and keeps you posted. Only you can message it.";
/** Design §4.2: no runner at all, when the server gives no reason (its 409 `docker_unavailable` names the runner's). */
const DOCKER_OFF = "Docker isn't available on this server and Host runners are turned off.";
/**
 * Spec §7.5: Settings is behind the gate, so the design's "Check it in Settings" sentence can't be used; the link after
 * it ("Choose another account") is the way on.
 */
const REJECTED = "That AI account was rejected.";
const START_FAILED = "Couldn't start your Chief of Staff. Try again.";
const SKIP_FAILED = "Couldn't skip for now. Try again.";
/** CPO: a Host runner, chosen because Docker is missing. */
const LOCAL_RISK =
  "Docker isn't available on this server, so your Chief of Staff will run directly on this machine with full access. It has no sandbox, and it can do anything on this machine that the user running Brownie can. You can move it to Docker later, once Docker is installed.";
/** CPO cl.60: a Host runner that is an SSH machine (the team's default), the same for both harnesses. */
const sshRisk = (runner: string, user: string) =>
  `Your team's default runner is ${runner}, a Host runner, so your Chief of Staff will run directly on ${runner} as ${user}, with no sandbox: it can do anything there that ${user} can. You can move it to a Docker runner later.`;
const TICK = "Tick this to continue.";
const STARTING = "Starting…";
/** Elapsed time joins the pending Start after 10 s (DESIGN.md: long operations). */
const ELAPSED_AFTER_MS = 10_000;
/**
 * What `acknowledgedRisk` carries for a harness with no `localRisk` id: the Chief of Staff asks for consent to any run
 * on a runner that isn't sandboxed (spec §7.5), and the server only needs a non-empty acknowledgement then.
 */
const LOCAL_ACK = "local";
/** The Effort select's value for "the harness's own default": nothing is sent. */
/** The unset row of Model and Effort: the harness decides, and nothing is sent. */
const UNSET = "__default";

/** `retry` names the button that tries again, which a failure focuses. */
type Failure = { kind: "rejected" } | { kind: "message"; text: string; retry?: "skip" };

/** What a failed create says (spec §7.5, design §4.2): the server's plain refusal, else the generic sentence. */
function failureOf(e: unknown): Failure {
  if (!(e instanceof ApiError)) return { kind: "message", text: START_FAILED };
  if (e.code === "credential_rejected") return { kind: "rejected" };
  if (e.code === "docker_unavailable") return { kind: "message", text: e.message || DOCKER_OFF };
  if (e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403 && e.message)
    return { kind: "message", text: e.message };
  return { kind: "message", text: START_FAILED };
}

/** The validated name `draft` commits to: blank is the default, too long is refused (design §4: on leave). */
function nameOf(draft: string, fallback: string): { name: string } | { error: string } {
  const v = draft.trim();
  if (v === "") return { name: fallback };
  return chiefDisplayNameSchema.safeParse(v).success
    ? { name: v }
    : { error: FORM_MSG.displayNameLength };
}

/**
 * Step 2's body (spec §7.5, design §4): the plate with the face kept, the name edited in place and the handle it
 * resolves to; Options only when there is a real choice; a Host runner's risk acknowledgement; then Start and Skip.
 */
export function StepMeetBody({
  credential,
  initial,
  search,
  onRejected,
}: {
  credential: string;
  /** The preview for the default name, already loaded by the page. */
  initial: Onboarding;
  search: OnboardingSearch;
  /** The create refused the credential as rejected: the page keeps this step up while the alert shows. */
  onRejected(): void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const ids = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  // Set while Esc moves focus away, so that blur doesn't commit the draft Esc abandoned.
  const reverting = useRef(false);
  const boxRef = useRef<HTMLButtonElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLAnchorElement>(null);
  const skipRef = useRef<HTMLButtonElement>(null);
  const startingRef = useRef(false);

  const defaultName = initial.defaultName;
  const [draft, setDraft] = useState<string>(defaultName);
  const [committed, setCommitted] = useState<string>(defaultName);
  const [nameError, setNameError] = useState<string>();
  // The handle follows the committed name only (never per keystroke). The previous one stays while it loads, muted and
  // describing nothing; a failed load shows none rather than a handle that isn't the name's.
  const handleQuery = useQuery({
    ...onboardingQueryOptions(credential, committed === defaultName ? undefined : committed),
    placeholderData: keepPreviousData,
  });
  const handle =
    committed === defaultName
      ? (handleQuery.data ?? initial).handle
      : handleQuery.isError
        ? undefined
        : handleQuery.data?.handle;
  const handlePending = handleQuery.isPlaceholderData;
  const { options } = initial;

  const [harness, setHarness] = useState<HarnessId | undefined>(options.harnesses[0]);
  const [model, setModel] = useState<string>();
  const [effort, setEffort] = useState<string>();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [ticked, setTicked] = useState(false);
  const [tickRefused, setTickRefused] = useState(false);
  // Bumped to ask for the checkbox's focus once it can take it (it is disabled while a create runs).
  const [tickAsked, setTickAsked] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [since, setSince] = useState("");

  // The first harness's models come with the preview; another one's from its own list.
  const otherModels = useQuery({
    ...harnessModelsQueryOptions(harness ?? "claude", credential),
    enabled: harness !== undefined && harness !== options.harnesses[0],
  }).data;
  const models: readonly HarnessModel[] =
    harness === options.harnesses[0] ? options.models : (otherModels ?? []);
  // Nothing is picked until the human picks it: unset, the harness's own default model and effort run (sent as nothing),
  // as in the New agent form. Never the list's first model.
  const chosenModel = model !== undefined && models.some((m) => m.id === model) ? model : undefined;
  // The model in use: the picked one, else the one the harness marks as its default (Codex does; Claude doesn't).
  const inUse = models.find((m) => m.id === chosenModel) ?? models.find((m) => m.default);
  // A model's own efforts (Codex) where it lists them, else the harness's (Claude's are harness-level): the preview's
  // for the first harness, the registry's otherwise.
  const efforts: readonly string[] =
    inUse?.efforts ??
    (harness === options.harnesses[0] ? options.efforts : undefined) ??
    (harness ? HARNESSES[harness].efforts : []);
  const chosenEffort = effort !== undefined && efforts.includes(effort) ? effort : undefined;
  // The unset rows read as the New agent form's do ("Default (gpt-5)", "Model default").
  const { unsetModel, unsetEffort } = defaultLabels(models, chosenModel, harness);
  // Design §4: drawn only when a control has a real choice (the unset row is one); the runner is the server's.
  const hasOptions = options.harnesses.length > 1 || models.length > 0 || efforts.length > 0;
  const host = unsandboxed(options.runner);
  const ssh = sshIdentityOf(options.runner);
  const risk = sandboxRiskCopy(ssh);
  const riskParagraph = ssh ? sshRisk(ssh.runner, ssh.user) : LOCAL_RISK;

  const start = useMutation({
    mutationKey: STEP_MEET_FINISHING,
    mutationFn: async (body: CreateChiefOfStaffBody): Promise<string> => {
      try {
        const agent = await createChiefOfStaff(body);
        // The guard's session is cached for 60 s: it must see `done` before the chat opens. A failed refresh still
        // goes on: the gate sends a stale session back here, where Start lands in the same chat.
        await refreshSession(qc).catch(() => undefined);
        return agent.ref;
      } catch (e) {
        // Created in another tab (Review Focus 1): not an error, its chat is where this goes.
        if (e instanceof ApiError && e.status === 409 && e.code === "chief_of_staff_exists") {
          const ref = (await refreshSession(qc))?.user.chiefOfStaff?.ref;
          if (ref) return ref;
        }
        throw e;
      }
    },
    onSettled: () => {
      startingRef.current = false;
    },
    onSuccess: (ref) => void navigate({ to: "/agents/$ref/chat", params: { ref } }),
    onError: (e) => {
      if (
        e instanceof ApiError &&
        e.body.fields &&
        "acknowledgedRisk" in (e.body.fields as object)
      ) {
        // The server's backstop: the tick is asked for again.
        setTicked(false);
        setTickRefused(true);
        setTickAsked(true);
        return;
      }
      const f = failureOf(e);
      // Step 1 must list the accounts afresh, so going back can't land on the rejected one as it was.
      if (f.kind === "rejected") {
        onRejected();
        void qc.invalidateQueries({ queryKey: credentialsQueryOptions.queryKey });
      }
      setFailure(f);
    },
  });
  const skip = useMutation({
    mutationKey: STEP_MEET_FINISHING,
    mutationFn: async () => {
      await skipOnboarding();
      await refreshSession(qc).catch(() => undefined);
    },
    onSuccess: () => void navigate({ href: safeNext(search.next) ?? ONBOARDING_FALLBACK }),
    onError: () => setFailure({ kind: "message", text: SKIP_FAILED, retry: "skip" }),
  });
  const busy = start.isPending || skip.isPending;

  // A failure moves focus on purpose, once the controls are enabled again: to the link when only another account
  // helps, else to the button that retries.
  useEffect(() => {
    if (busy || !failure) return;
    if (failure.kind === "rejected") backRef.current?.focus();
    else if (failure.retry === "skip") skipRef.current?.focus();
    else startRef.current?.focus();
  }, [failure, busy]);
  useEffect(() => {
    if (busy || !tickAsked) return;
    // Consumed: later busy flips (a failed Start or Skip) must not pull focus back to the checkbox.
    boxRef.current?.focus();
    setTickAsked(false);
  }, [tickAsked, busy]);

  /** Commits the draft: the name it settled on, or undefined (the length note shown) when it can't be committed. */
  const commit = (): string | undefined => {
    const r = nameOf(draft, defaultName);
    if ("error" in r) {
      setNameError(r.error);
      return undefined;
    }
    setNameError(undefined);
    setDraft(r.name);
    setCommitted(r.name);
    return r.name;
  };

  const onStart = () => {
    // A second click before the pending state renders must not create twice.
    if (busy || startingRef.current) return;
    setFailure(undefined);
    const name = commit();
    if (name === undefined) {
      nameRef.current?.focus();
      return;
    }
    if (options.runner.status !== "ready") {
      setFailure({ kind: "message", text: options.runner.reason ?? DOCKER_OFF });
      return;
    }
    if (host && !ticked) {
      setTickRefused(true);
      setTickAsked(true);
      return;
    }
    // The harness's own risk id (the shared registry's, as the server checks it) goes back as the acknowledgement.
    const acknowledgedRisk = host
      ? ((harness ? HARNESSES[harness].localRisk : undefined) ?? LOCAL_ACK)
      : undefined;
    setSince(new Date().toISOString());
    startingRef.current = true;
    start.mutate({
      displayName: name,
      credential,
      ...(harness !== undefined ? { harness } : {}),
      ...(chosenModel !== undefined ? { model: chosenModel } : {}),
      ...(chosenEffort !== undefined ? { effort: chosenEffort } : {}),
      ...(acknowledgedRisk !== undefined ? { acknowledgedRisk } : {}),
    });
  };

  const handleId = `${ids}-handle`;
  const nameNoteId = `${ids}-name-note`;
  const tickNoteId = `${ids}-tick-note`;
  const riskId = `${ids}-risk`;
  return (
    <div className="grid gap-6">
      <div className="grid gap-4">
        <div className="grid gap-3 rounded-md border border-border p-3">
          <div className="flex min-w-0 items-start gap-3">
            <AgentAvatar agentRef={initial.chief.ref} color={null} size={48} />
            <div className="grid min-w-0 flex-1 gap-0.5">
              <div className="flex min-w-0 items-center gap-1">
                <input
                  ref={nameRef}
                  aria-label="Name"
                  aria-describedby={
                    [
                      handle !== undefined && !handlePending ? handleId : "",
                      nameError ? nameNoteId : "",
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  aria-invalid={nameError ? true : undefined}
                  value={draft}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => {
                    // Esc already put the committed name back: the draft this render holds is the abandoned one.
                    if (reverting.current) reverting.current = false;
                    else void commit();
                  }}
                  onKeyDown={(e) => {
                    // Both end the edit where it began: on Rename. A name that can't be committed keeps focus here.
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (commit() !== undefined) renameRef.current?.focus();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setDraft(committed);
                      setNameError(undefined);
                      reverting.current = true;
                      renameRef.current?.focus();
                      reverting.current = false;
                    }
                  }}
                  // Archivo 20 on touch too: the unlayered coarse-pointer rule (16px inputs) beats a plain utility.
                  className="min-w-0 flex-1 rounded-sm bg-transparent font-heading text-xl leading-7 font-[650] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-invalid:outline-destructive pointer-coarse:text-xl! disabled:text-muted-foreground"
                />
                <Button
                  ref={renameRef}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  // 40px to touch (spec §7.5), the 28px button drawn.
                  className="relative hit-40"
                  aria-label="Rename"
                  disabled={busy}
                  onClick={() => {
                    nameRef.current?.focus();
                    nameRef.current?.select();
                  }}
                >
                  <Pencil aria-hidden="true" />
                </Button>
              </div>
              {handle !== undefined ? (
                <p
                  id={handleId}
                  aria-hidden={handlePending || undefined}
                  // 2px more under the name, so its focus ring (offset 2px) clears this line.
                  className="mt-0.5 text-[0.8125rem] leading-[1.125rem] text-muted-foreground [overflow-wrap:anywhere] aria-hidden:opacity-50"
                >
                  @{handle}
                </p>
              ) : null}
              {nameError ? (
                <p
                  id={nameNoteId}
                  className="flex items-start gap-1.5 text-[0.8125rem] leading-[1.125rem] text-destructive"
                >
                  <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  {nameError}
                </p>
              ) : null}
            </div>
          </div>
          <p className="text-sm leading-[1.375rem]">{ABOUT}</p>
        </div>
        {hasOptions ? (
          <MoreOptions label="Options" open={optionsOpen} onOpenChange={setOptionsOpen}>
            {options.harnesses.length > 1 ? (
              <Choice
                label="Harness"
                value={harness ?? ""}
                disabled={busy}
                onChange={(v) => {
                  setHarness(v as HarnessId);
                  setModel(undefined);
                  setEffort(undefined);
                }}
                items={options.harnesses.map((h) => ({ value: h, label: HARNESSES[h].label }))}
              />
            ) : null}
            {models.length > 0 ? (
              <Choice
                label="Model"
                value={chosenModel ?? UNSET}
                disabled={busy}
                onChange={(v) => {
                  setModel(v === UNSET ? undefined : v);
                  setEffort(undefined);
                }}
                items={[
                  { value: UNSET, label: unsetModel },
                  ...models.map((m) => ({ value: m.id, label: m.label ?? m.id })),
                ]}
              />
            ) : null}
            {efforts.length > 0 ? (
              <Choice
                label="Effort"
                value={chosenEffort ?? UNSET}
                disabled={busy}
                onChange={(v) => setEffort(v === UNSET ? undefined : v)}
                items={[
                  { value: UNSET, label: unsetEffort },
                  ...efforts.map((x) => ({ value: x, label: effortLabel(x) })),
                ]}
              />
            ) : null}
          </MoreOptions>
        ) : null}
        {host ? (
          <div className="grid gap-1.5">
            <ReadOnlyLine label={RUNNER_COPY.label}>
              {options.runner.label} <FullAccessBadge runner={options.runner.label} />
            </ReadOnlyLine>
            <div className="grid min-w-0 gap-2 border-l border-border pl-3">
              {riskParagraph ? (
                <p
                  id={riskId}
                  className="text-[0.8125rem] leading-[1.125rem] [overflow-wrap:anywhere]"
                >
                  {riskParagraph}
                </p>
              ) : null}
              <div className="flex min-h-7 items-start gap-2 pointer-coarse:min-h-10 pointer-coarse:items-center">
                <Checkbox
                  ref={boxRef}
                  id={`${ids}-ack`}
                  checked={ticked}
                  disabled={busy}
                  aria-invalid={tickRefused && !ticked ? true : undefined}
                  // What the box consents to is heard with it, and the refusal once shown.
                  aria-describedby={
                    [riskParagraph ? riskId : null, tickRefused && !ticked ? tickNoteId : null]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  onCheckedChange={(c) => {
                    setTicked(c === true);
                    setTickRefused(false);
                  }}
                  className="mt-0.5 pointer-coarse:mt-0"
                />
                <label htmlFor={`${ids}-ack`} className="text-[0.8125rem] leading-[1.125rem]">
                  {risk.checkbox}
                </label>
              </div>
              {/* The checkbox's note line, reserved, so the refusal moves nothing below it (DESIGN.md Inputs). */}
              <p
                id={tickNoteId}
                className="flex min-h-[1.125rem] items-start gap-1.5 text-[0.8125rem] leading-[1.125rem] text-destructive"
              >
                {tickRefused && !ticked ? (
                  <>
                    <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    {TICK}
                  </>
                ) : null}
              </p>
            </div>
          </div>
        ) : null}
      </div>
      <div className="grid gap-2">
        <Button
          ref={startRef}
          aria-disabled={busy || undefined}
          aria-busy={start.isPending || undefined}
          className="w-full sm:w-auto sm:justify-self-start"
          onClick={onStart}
        >
          {start.isPending ? <Spinner /> : null}
          {start.isPending ? STARTING : "Start"}
          {start.isPending && since ? (
            // Quieter than the label, yet at least 7:1 on the primary fill in both themes (muted text is ~3:1 there).
            <span className="text-primary-foreground/75">
              <Elapsed since={since} hideUnderMs={ELAPSED_AFTER_MS} />
            </span>
          ) : null}
        </Button>
        {/* One outcome line under Start, reserved, so a failure doesn't push Skip down. */}
        <div className="min-h-5">
          {failure ? (
            <StartFailure>
              {failure.kind === "rejected" ? (
                <>
                  {REJECTED}{" "}
                  <Link
                    ref={backRef}
                    to="/onboarding"
                    search={search.next ? { next: search.next } : {}}
                    // One box (it wraps whole), so its ring never crosses the sentence; the inline-link radius.
                    className="inline-block rounded-[4px] underline underline-offset-2"
                  >
                    Choose another account
                  </Link>
                </>
              ) : (
                failure.text
              )}
            </StartFailure>
          ) : null}
        </div>
        <Button
          ref={skipRef}
          variant="ghost"
          disabled={busy}
          // From `sm` its label lines up under Start's edge, pulled back by its padding as step 1's toggle is.
          className="w-full sm:-ml-2.5 sm:w-auto sm:justify-self-start"
          onClick={() => {
            setFailure(undefined);
            skip.mutate();
          }}
        >
          {skip.isPending ? <Spinner /> : null}
          Skip for now
        </Button>
      </div>
    </div>
  );
}

/** Design §4.2: inline under Start, a crimson icon and the reason; Start stays and is the retry. */
function StartFailure({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="flex items-start gap-1.5 text-sm text-destructive">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/** One labelled Select inside Options (design §4). */
function Choice({
  label,
  value,
  items,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  items: { value: string; label: string }[];
  disabled: boolean;
  onChange(v: string): void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((i) => (
            <SelectItem key={i.value} value={i.value}>
              {i.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
