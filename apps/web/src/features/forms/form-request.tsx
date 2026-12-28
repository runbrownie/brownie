import {
  ANSWER_VALUE_MAX,
  type AnswerBody,
  ApiError,
  capabilityHeading,
  type FormPickerFeed,
  type FormRequestView,
  looksSecret,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, CircleAlert, Clock, Lock, Undo2, X } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { FieldShell } from "@/components/field-shell";
import { focusField } from "@/components/forms/focus-field";
import { Mention } from "@/components/mention/mention";
import { SecretTextarea } from "@/components/secret-textarea";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboOption } from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UntrustedReason, visibleControls } from "@/components/untrusted-text";
import { principalsQueryOptions } from "@/features/principals/api";
import { useHandleText } from "@/features/principals/use-principal";
import { isCoarsePointer, isSendKey } from "@/lib/send-key";
import { cn } from "@/lib/utils";
import { AccessRequest } from "./access-request";
import { notOpenOf, useAnswerForm, useDeclineForm, useFormRequest, usePickerFeed } from "./api";
import { DeleteRequest, isDeletion } from "./delete-request";
import {
  allSecret,
  answerBody,
  declineNote,
  type Field,
  initialState,
  MSG,
  type NotOpen,
  noteTooLong,
  RADIO_MAX,
  receiverOf,
  reducer,
  type SecretField,
  type SecretNote,
  type SecretValue,
  secretModeOf,
  secretNote,
  summaryKind,
  validate,
  withNotOpen,
} from "./form-request-state";
import {
  at,
  Clamped,
  CONTROL,
  DeclineRow,
  expiryOf,
  Glyph,
  LINE,
  NOTE,
  NotOpenLine,
  OpenUntil,
  RestartLine,
  SCROLL_MARGIN,
  Stamp,
  SwapLabel,
  stateWord,
  useFieldInView,
} from "./request-shell";

type FormRequestProps = {
  /** The request as the chat entry or `GET /api/form-requests/:id` carries it. */
  request: FormRequestView;
  /** The requester. */
  agentRef: string;
  /** In the chat nothing takes focus; the Inbox pane opened for it focuses the first field on fine pointers. */
  place: "chat" | "inbox";
  /** In the Inbox: false while the pane was reached by a j/k sweep, so the list keeps focus; it focuses once true. */
  autoFocus?: boolean;
  /** Arrived by a live frame: fades in once (never on load). */
  live?: boolean;
};

/** An access request (spec §5.6): a sibling card, `AccessRequest`, shares this file's shell pieces. */
const isAccess = (r: FormRequestView): r is FormRequestView & { kind: "access" } =>
  r.kind === "access";

/** One request: a form's card, an access request's or a request's to delete a project, by `kind`. */
export function FormRequest(props: FormRequestProps) {
  const { request, ...rest } = props;
  if (isDeletion(request)) return <DeleteRequest request={request} {...rest} />;
  return isAccess(request) ? (
    <AccessRequest request={request} {...rest} />
  ) : (
    <FormCard request={request} {...rest} />
  );
}

/**
 * One form request (design §10, spec §9.8): the card while it's open, and in its place its resolved entry, in the
 * chat and in the Inbox pane alike. Values live only in the open card's own state: never a query cache, URL, draft
 * store or log; a secret's value is gone from state (and so from the DOM) on submit and on a failed submit.
 */
function FormCard({ request, agentRef, place, autoFocus = true, live }: FormRequestProps) {
  // `byUs`: this person's own answer or decline resolved it (or learned it was resolved), so focus follows to the entry.
  const [local, setLocal] = useState<{ view?: FormRequestView; notOpen?: NotOpen; byUs?: boolean }>(
    {},
  );
  // After a 409 the request's true resolved entry is fetched; the 409's state shows until it lands.
  const fetched = useFormRequest(request.id, local.notOpen !== undefined).data;
  let view = request;
  if (local.view) view = local.view;
  else if (local.notOpen)
    view = fetched && fetched.state !== "open" ? fetched : withNotOpen(request, local.notOpen);
  const onResolved = useCallback((v: FormRequestView) => setLocal({ view: v, byUs: true }), []);
  const onNotOpen = useCallback((n: NotOpen, byUs: boolean) => setLocal({ notOpen: n, byUs }), []);
  const byUs = local.byUs === true;

  return (
    <section data-form-request="" data-live={live ? "" : undefined} className="min-w-0">
      {/* One polite region: "Answered" or "Provided" after a submit; a 409's line, shown and announced. */}
      <div role="status" aria-live="polite">
        {local.notOpen ? (
          <p className="mb-1 text-[0.8125rem] text-foreground">
            <NotOpenLine n={local.notOpen} agentRef={agentRef} />
          </p>
        ) : local.view ? (
          <span className="sr-only">{stateWord(local.view)}</span>
        ) : null}
      </div>
      {view.state === "open" ? (
        <OpenCard
          request={view}
          agentRef={agentRef}
          place={place}
          autoFocus={autoFocus}
          onResolved={onResolved}
          onNotOpen={onNotOpen}
        />
      ) : (
        <ResolvedEntry view={view} agentRef={agentRef} focusOnMount={byUs} />
      )}
    </section>
  );
}

/** A request's heading: its title, or for an access request (no title) its capability's name. */
const headingOf = (r: FormRequestView) =>
  r.title ?? (r.capability ? capabilityHeading(r.capability) : "");

function LabelText({ f }: { f: Field }) {
  return (
    <>
      <UntrustedReason text={f.label} />
      {f.required ? null : (
        <span className="ml-1.5 font-normal text-muted-foreground">Optional</span>
      )}
    </>
  );
}

function OpenCard({
  request,
  agentRef,
  place,
  autoFocus,
  onResolved,
  onNotOpen,
}: {
  request: FormRequestView;
  agentRef: string;
  place: "chat" | "inbox";
  autoFocus: boolean;
  onResolved(v: FormRequestView): void;
  /** `byUs`: from this person's own submit or decline, not the picker feed finding it resolved elsewhere. */
  onNotOpen(n: NotOpen, byUs: boolean): void;
}) {
  const fields = request.fields;
  const [s, dispatch] = useReducer(reducer, fields, initialState);
  const hasSecret = fields.some((f) => f.type === "secret");
  const feedQ = usePickerFeed(request.id, hasSecret);
  const feed = feedQ.data;
  const formRef = useRef<HTMLFormElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const refocusDecline = useRef(false);
  const refocusSubmit = useRef(false);
  const uid = useId();
  const answer = useAnswerForm(request.id, agentRef);
  const decline = useDeclineForm(request.id, agentRef);
  const handle = useHandleText()(agentRef);
  const principals = useQuery(principalsQueryOptions).data;
  const isArchived = (ref: string) => principals?.byRef.get(ref)?.state === "archived";

  useEffect(() => {
    if (feed) dispatch({ type: "feed", fields, feed });
  }, [feed, fields]);
  // A feed refused as no longer open: the request resolved elsewhere.
  useEffect(() => {
    const n = notOpenOf(feedQ.error);
    if (n) onNotOpen(n, false);
  }, [feedQ.error, onNotOpen]);
  useEffect(() => {
    if (s.attempt > 0) focusField(formRef.current);
  }, [s.attempt]);
  // Design §10.1: never in the chat (it must not steal the caret or raise a keyboard); the Inbox pane on fine pointers
  // focuses the first field's own control (a secret's masked field or picker, never its mode switch), on mount or
  // once a pane reached by j/k is opened deliberately (a click or Enter on its row).
  const autoFocused = useRef<HTMLElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount, and when autoFocus turns on
  useEffect(() => {
    if (place !== "inbox" || !autoFocus || isCoarsePointer()) return;
    const el = firstControl(formRef.current, uid);
    el?.focus({ preventScroll: true });
    autoFocused.current = el;
  }, [autoFocus]);
  // A late preselect swaps the focused masked field for the picker: focus moves to the picker, not out of the card.
  useLayoutEffect(() => {
    const was = autoFocused.current;
    if (!was || was.isConnected) return;
    autoFocused.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const el = firstControl(formRef.current, uid);
    el?.focus({ preventScroll: true });
    autoFocused.current = el;
  });
  useLayoutEffect(() => {
    if (s.phase === "open" && refocusDecline.current) {
      refocusDecline.current = false;
      declineRef.current?.focus();
    }
  });
  // A send that failed without naming a field: focus comes back to Submit, unless it has since gone outside the card.
  useLayoutEffect(() => {
    if (s.phase !== "open" || !refocusSubmit.current) return;
    refocusSubmit.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && !formRef.current?.contains(active)) return;
    submitRef.current?.focus();
  });

  const submitting = s.phase === "submitting";
  const declining = s.phase === "declining" || s.phase === "declineSubmitting";

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (s.phase !== "open") return;
    const invalid = Object.keys(validate(fields, s.values, feed)).length > 0;
    // Built before the reducer empties the typed secrets; it lives only in this closure for the request.
    const body = invalid ? null : answerBody(fields, s.values, feed);
    dispatch({ type: "submit", fields, feed });
    if (!body) return;
    try {
      onResolved(await answer(body));
    } catch (err) {
      const n = notOpenOf(err);
      if (n) return onNotOpen(n, true);
      const failed = failure(err, fields, () =>
        archivedReceiver(fields, body, agentRef, isArchived),
      );
      // A named field takes focus through `attempt`; otherwise Submit does.
      if (failed.type === "failed" && Object.keys(failed.fieldErrors ?? {}).length === 0)
        refocusSubmit.current = true;
      dispatch(failed);
    }
  };

  const sendDecline = () => {
    if (s.phase !== "declining") return;
    dispatch({ type: "declineSubmit" });
    if (noteTooLong(s.note)) return;
    decline.mutate(declineNote(s.note), {
      onSuccess: onResolved,
      onError: (err) => {
        const n = notOpenOf(err);
        if (n) return onNotOpen(n, true);
        if (err instanceof ApiError && err.status === 400)
          return dispatch({ type: "declineFailed", message: MSG.noteTooLong, noteError: true });
        dispatch({ type: "declineFailed", message: MSG.declineFailed });
      },
    });
  };
  const cancelDecline = () => {
    if (s.phase !== "declining") return;
    refocusDecline.current = true;
    dispatch({ type: "cancelDecline" });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    // ⌘/Ctrl+Enter submits from anywhere in the card (DESIGN.md → Composers).
    if (e.defaultPrevented || e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || s.phase !== "open")
      return;
    e.preventDefault();
    formRef.current?.requestSubmit();
  };
  const onFocus = useFieldInView(formRef);

  // Call 8: on touch, Enter in a text field moves to the next field of any type (the keyboard's Next) and sends only
  // from the form's last field; on fine pointers Enter sends from any text field. An Enter confirming an IME
  // composition does nothing.
  const coarse = isCoarsePointer();
  const last = fields.length - 1;
  const textEnter = (e: KeyboardEvent<HTMLInputElement>, i: number) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.metaKey || e.ctrlKey) return; // the card's ⌘/Ctrl+Enter
    e.preventDefault();
    if (coarse && i < last) fieldControl(formRef.current, uid, i + 1)?.focus();
    else formRef.current?.requestSubmit();
  };

  const expires = expiryOf(request.createdAt);

  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={submit}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      aria-labelledby={`${uid}-title`}
      data-form-card=""
      className="grid min-w-0 gap-3 rounded-[6px] border border-border bg-card p-4 max-sm:p-3"
    >
      <div className="grid min-w-0 gap-1">
        <h3 id={`${uid}-title`} className="text-sm font-medium [overflow-wrap:anywhere]">
          <UntrustedReason text={headingOf(request)} />
        </h3>
        <Clamped
          text={request.reason}
          quoted
          className="text-sm text-muted-foreground"
          clampClassName="max-md:line-clamp-2"
          buttonClassName="md:hidden"
        />
      </div>
      {/* N5: while sending, the fields take the light theme's greyed fill in dark too (the muted plate is too close to
          the card there to read as disabled). */}
      <fieldset
        disabled={submitting}
        className="grid min-w-0 gap-3 dark:[&_:is(input,textarea):disabled]:bg-secondary"
      >
        {fields.map((f, i) => {
          const id = `${uid}-f${i}`;
          const v = s.values[f.name];
          if (!v) return null;
          if (f.type === "secret" && v.type === "secret")
            return (
              <SecretFieldView
                key={f.name}
                id={id}
                f={f}
                v={v}
                error={s.errors[f.name]}
                feed={feed}
                feedFailed={feedQ.isError && !feed && !notOpenOf(feedQ.error)}
                onRetry={() => void feedQ.refetch()}
                requesterRef={agentRef}
                dispatch={dispatch}
              />
            );
          if (f.type === "choice" && v.type === "choice")
            return (
              <ChoiceField
                key={f.name}
                id={id}
                f={f}
                value={v.value}
                error={s.errors[f.name]}
                onChange={(value) => dispatch({ type: "text", name: f.name, value })}
                onBlur={() => dispatch({ type: "blur", field: f })}
              />
            );
          if (v.type !== "text") return null;
          return (
            <FieldShell
              key={f.name}
              name={id}
              label={<LabelText f={f} />}
              error={s.errors[f.name]}
              warning={looksSecret(f.name) || looksSecret(f.label) ? MSG.guard : undefined}
            >
              {(a) => (
                <Input
                  id={a.id}
                  aria-describedby={a.describedBy}
                  aria-invalid={a.invalid || undefined}
                  value={v.value}
                  maxLength={ANSWER_VALUE_MAX}
                  enterKeyHint={coarse && i < last ? "next" : "send"}
                  onKeyDown={(e) => textEnter(e, i)}
                  onChange={(e) => dispatch({ type: "text", name: f.name, value: e.target.value })}
                  onBlur={() => dispatch({ type: "blur", field: f })}
                  className={cn(CONTROL, SCROLL_MARGIN)}
                />
              )}
            </FieldShell>
          );
        })}
      </fieldset>
      <p className={NOTE}>
        <Summary kind={summaryKind(fields)} agentRef={agentRef} place={place} />
      </p>
      {s.failure ? (
        <p role="alert" className="flex items-start gap-1.5 text-[0.8125rem] text-destructive">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {typeof s.failure === "string" ? (
              s.failure
            ) : (
              <>
                Couldn't send it: <Mention principalRef={s.failure.archived} /> is archived. Restore
                it to answer, or decline.
              </>
            )}
          </span>
        </p>
      ) : null}
      {declining ? (
        <DeclineRow
          id={`${uid}-decline`}
          handle={handle}
          state={s}
          onNote={(value) => dispatch({ type: "note", value })}
          onDecline={sendDecline}
          onCancel={cancelDecline}
        />
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-2 max-sm:flex-col max-sm:items-stretch">
          <Button
            ref={submitRef}
            type="submit"
            inForm
            aria-disabled={submitting || undefined}
            aria-busy={submitting || undefined}
          >
            <SwapLabel
              busy={submitting}
              idle={allSecret(fields) ? "Provide" : "Submit"}
              pending="Sending…"
            />
          </Button>
          <Button
            ref={declineRef}
            type="button"
            variant="ghost"
            inForm
            aria-disabled={submitting || undefined}
            onClick={() => !submitting && dispatch({ type: "openDecline" })}
          >
            Decline
          </Button>
          <OpenUntil at={expires} />
        </div>
      )}
      {declining ? (
        <div className="flex justify-end max-sm:mt-1 max-sm:justify-start">
          <OpenUntil at={expires} />
        </div>
      ) : null}
    </form>
  );
}

/** Field `i`'s own control: a text input, a choice's Select or first radio, a secret's masked field or picker. */
function fieldControl(form: HTMLFormElement | null, uid: string, i: number): HTMLElement | null {
  const byId = (id: string) => {
    const el = document.getElementById(id);
    return el && form?.contains(el) ? el : null;
  };
  return byId(`field-${uid}-f${i}`) ?? byId(`${uid}-f${i}`) ?? byId(`field-${uid}-f${i}-o0`);
}
const firstControl = (form: HTMLFormElement | null, uid: string) => fieldControl(form, uid, 0);

/**
 * The fallback for a 409 `agent_archived` that names no `agent` ref (the server's line isn't shown): of the secret
 * fields this answer filled, the first receiver the principals list knows is archived, else the first of them, else
 * the requester. Shown as a Mention, so a receiver the viewer can't see is never named.
 */
function archivedReceiver(
  fields: readonly Field[],
  body: AnswerBody,
  requesterRef: string,
  isArchived: (ref: string) => boolean,
): string {
  const receivers = fields.flatMap((f) =>
    f.type === "secret" && body.answers[f.name] ? [receiverOf(f, requesterRef)] : [],
  );
  return receivers.find(isArchived) ?? receivers[0] ?? requesterRef;
}

function failure(
  err: unknown,
  fields: readonly Field[],
  archived: () => string,
): Parameters<typeof reducer>[1] {
  if (err instanceof ApiError && err.status === 400) {
    // Only lines for fields the card shows go under a field; a request-shape refusal (`answers`, or none) shows above
    // the buttons, so a 400 never shows nothing.
    const names = new Set(fields.map((f) => f.name));
    const named = err.body.fields;
    const fieldErrors =
      named && typeof named === "object"
        ? Object.fromEntries(
            Object.entries(named as Record<string, unknown>).filter(
              (e): e is [string, string] => names.has(e[0]) && typeof e[1] === "string",
            ),
          )
        : {};
    return {
      type: "failed",
      message: Object.keys(fieldErrors).length > 0 ? "" : err.message || MSG.checkAnswers,
      fieldErrors,
    };
  }
  // A receiver archived after the request: the card's own line names it (design §10.2), never the server's words.
  // The server names the agent by ref; the guess is only for a body without one.
  if (err instanceof ApiError && err.status === 409 && err.code === "agent_archived") {
    const named = err.body.agent;
    return {
      type: "failed",
      message: "",
      archived: typeof named === "string" ? named : archived(),
    };
  }
  // Other refusals carry the server's line.
  if (err instanceof ApiError && err.status < 500) return { type: "failed", message: err.message };
  return { type: "failed", message: MSG.sendFailed };
}

/** Design §10.1's summary line; the Inbox pane isn't the chat, so there it says "the chat" (call 9). */
function Summary({
  kind,
  agentRef,
  place,
}: {
  kind: "both" | "plain" | "secrets";
  agentRef: string;
  place: "chat" | "inbox";
}) {
  const chat = place === "chat" ? "this chat" : "the chat";
  switch (kind) {
    case "both":
      return (
        <>
          Answers go to <Mention principalRef={agentRef} /> and stay in {chat}. Secrets are stored
          encrypted and never appear in it.
        </>
      );
    case "plain":
      return (
        <>
          Your answers go to <Mention principalRef={agentRef} /> and stay in {chat}.
        </>
      );
    case "secrets":
      return <>Secrets are stored encrypted and never appear in {chat}.</>;
  }
}

function ChoiceField({
  id,
  f,
  value,
  error,
  onChange,
  onBlur,
}: {
  id: string;
  f: Extract<Field, { type: "choice" }>;
  value: string;
  error: string | undefined;
  onChange(v: string): void;
  onBlur(): void;
}) {
  // An optional choice, once picked, can be cleared (design §10.1).
  const clear =
    !f.required && value ? (
      <Button type="button" variant="ghost" size="sm" inForm onClick={() => onChange("")}>
        Clear
      </Button>
    ) : null;
  if (f.options.length <= RADIO_MAX)
    return (
      <FieldShell
        name={id}
        legend
        label={<LabelText f={f} />}
        error={error}
        legendAction={clear ? () => clear : undefined}
      >
        {(a) => (
          <RadioGroup
            value={value}
            onValueChange={onChange}
            aria-labelledby={`${a.id}-legend`}
            aria-describedby={a.describedBy}
            aria-invalid={a.invalid || undefined}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onBlur();
            }}
            className="gap-0"
          >
            {f.options.map((o, n) => (
              <label
                key={o}
                htmlFor={`${a.id}-o${n}`}
                className="flex min-h-8 cursor-pointer items-center gap-2 text-sm pointer-coarse:min-h-10"
              >
                <RadioGroupItem id={`${a.id}-o${n}`} value={o} className={SCROLL_MARGIN} />
                <UntrustedReason text={o} />
              </label>
            ))}
          </RadioGroup>
        )}
      </FieldShell>
    );
  return (
    <FieldShell name={id} label={<LabelText f={f} />} error={error} action={clear}>
      {(a) => (
        <Select value={value} onValueChange={onChange}>
          <SelectTrigger
            id={a.id}
            aria-describedby={a.describedBy}
            aria-invalid={a.invalid || undefined}
            onBlur={onBlur}
            className={cn(CONTROL, SCROLL_MARGIN)}
          >
            <SelectValue placeholder="Choose…" />
          </SelectTrigger>
          <SelectContent>
            {f.options.map((o) => (
              <SelectItem key={o} value={o} textValue={o}>
                {visibleControls(o)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </FieldShell>
  );
}

const usedByText = (count: number) => {
  if (count === 0) return "Not used yet";
  return count === 1 ? "Used by 1 agent" : `Used by ${count} agents`;
};

function SecretFieldView({
  id,
  f,
  v,
  error,
  feed,
  feedFailed,
  onRetry,
  requesterRef,
  dispatch,
}: {
  id: string;
  f: SecretField;
  v: SecretValue;
  error: string | undefined;
  feed: FormPickerFeed | undefined;
  feedFailed: boolean;
  onRetry(): void;
  requesterRef: string;
  dispatch(a: Parameters<typeof reducer>[1]): void;
}) {
  const choose = !!feed && feed.secrets.length > 0;
  const mode = secretModeOf(v, feed);
  const noteId = `${id}-note`;
  const label = visibleControls(f.label);
  // Named as its visible label reads, "Optional" included.
  const name = f.required ? label : `${label} Optional`;
  const options = useMemo(
    () =>
      (feed?.secrets ?? []).map(
        (s): ComboOption => ({
          value: s.key,
          label: s.displayName,
          keywords: [s.displayName, s.key],
        }),
      ),
    [feed],
  );
  // A picker option: names only (design §10.1), never a value, a length or a hint of one.
  const renderOption = useCallback(
    (o: ComboOption) => (
      <span className="grid min-w-0">
        <span className="whitespace-normal [overflow-wrap:anywhere]">
          {visibleControls(o.label)}{" "}
          <span className="font-mono text-xs text-muted-foreground">{o.value}</span>
        </span>
        <span className="text-xs text-muted-foreground">
          {usedByText(feed?.secrets.find((s) => s.key === o.value)?.usedBy ?? 0)}
        </span>
      </span>
    ),
    [feed],
  );
  const sendKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!isSendKey(e.nativeEvent)) return;
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  };
  return (
    <div data-field="" className="grid min-w-0 gap-1.5">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <label htmlFor={id} className="text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
          <LabelText f={f} />
        </label>
        <span className="flex shrink-0 items-center gap-1 text-[0.8125rem] text-muted-foreground">
          <Lock aria-hidden="true" className="size-3.5" />
          Secret
        </span>
      </div>
      {feedFailed ? (
        // N7: Retry runs on after the sentence when it fits and, wrapped, starts at the text's edge (no ghost inset).
        <p className={NOTE}>
          {MSG.feedFailed}{" "}
          <button
            type="button"
            onClick={onRetry}
            className="font-medium whitespace-nowrap text-foreground underline decoration-current/40 underline-offset-2 hover:decoration-current"
          >
            Retry
          </button>
        </p>
      ) : null}
      {choose ? (
        <SegmentedControl
          legend={label}
          name={`${id}-mode`}
          value={mode}
          wrap
          options={[
            { value: "existing", label: "Use an existing secret" },
            { value: "new", label: "Enter a new value" },
          ]}
          onChange={(m) => dispatch({ type: "secretMode", name: f.name, mode: m })}
          className="max-sm:w-full max-sm:[&_[data-slot=segmented-track]]:flex max-sm:[&_[data-slot=segmented-track]]:w-full max-sm:[&_label]:flex-1"
        />
      ) : null}
      {mode === "existing" ? (
        <Combobox
          id={id}
          aria-label={name}
          aria-describedby={noteId}
          aria-invalid={error ? true : undefined}
          value={v.key}
          onValueChange={(key) => dispatch({ type: "secretKey", name: f.name, key })}
          options={options}
          placeholder="Choose a secret"
          renderOption={renderOption}
          renderValue={(key) => {
            const s = feed?.secrets.find((x) => x.key === key);
            return (
              <span className="truncate">
                {visibleControls(s?.displayName ?? key)}{" "}
                <span className="font-mono text-xs text-muted-foreground">{key}</span>
              </span>
            );
          }}
          triggerClassName={cn(CONTROL, SCROLL_MARGIN)}
        />
      ) : (
        <SecretTextarea
          id={id}
          aria-label={name}
          aria-describedby={noteId}
          aria-invalid={error ? true : undefined}
          value={v.value}
          onChange={(value) => dispatch({ type: "secretValue", name: f.name, value })}
          onKeyDown={sendKey}
          className={SCROLL_MARGIN}
        />
      )}
      <p id={noteId} className="text-[0.8125rem]">
        {error ? (
          <span className="flex items-start gap-1.5 text-destructive">
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0">{error}</span>
          </span>
        ) : (
          <span className="text-muted-foreground [overflow-wrap:anywhere]">
            <SecretNoteText note={secretNote(f, v, requesterRef, feed)} />
          </span>
        )}
      </p>
    </div>
  );
}

const Env = ({ name }: { name: string }) => (
  <code className="font-mono text-[0.8125rem]">{name}</code>
);
const Name = ({ name }: { name: string }) => (
  <span className="font-medium text-foreground">
    <UntrustedReason text={name} />
  </span>
);
const Revoke = () => (
  <Link
    to="/settings/secrets"
    className="underline decoration-current/40 underline-offset-2 hover:decoration-current"
  >
    revoke
  </Link>
);

/** Design §10.1's destination note: where the value goes, to whom, as what, and what restarts. */
function SecretNoteText({ note }: { note: SecretNote }) {
  const r = <Mention principalRef={note.receiver} />;
  const env = <Env name={note.env} />;
  // Call 10: a receiver that has the chosen secret under another name keeps it, and gets it as this one too; said
  // with one chip ("@dev already has X as `A`. It also gets it as `B`…").
  const also = note.alsoAs ? <Env name={note.alsoAs} /> : null;
  let main: ReactNode;
  switch (note.kind) {
    case "grant":
      main = also ? (
        <>
          {r} already has <Name name={note.secretName ?? ""} /> as {also}. It also gets it as {env}{" "}
          until you <Revoke /> it, and restarts to use it.
        </>
      ) : (
        <>
          {r} gets <Name name={note.secretName ?? ""} /> as {env} until you <Revoke /> it, and
          restarts to use it.
        </>
      );
      break;
    case "already":
      main = (
        <>
          {r} already has <Name name={note.secretName ?? ""} /> as {env}.
        </>
      );
      break;
    case "pick":
      main = (
        <>
          {r} gets the secret you choose as {env} until you <Revoke /> it, and restarts to use it.
        </>
      );
      break;
    case "new":
      main = (
        <>
          Stored encrypted. {r} gets it as {env} until you <Revoke /> it, and restarts to use it.
        </>
      );
      break;
    case "replace":
      main = also ? (
        <>
          Replaces the current value; agents using it restart. {r} already has it as {also}. It also
          gets it as {env} until you <Revoke /> it.
        </>
      ) : (
        <>
          Replaces the current value; agents using it restart. {r} gets it as {env} until you{" "}
          <Revoke /> it.
        </>
      );
      break;
    case "unknown":
      main = (
        <>
          Stored encrypted, replacing any current value of that name. {r} gets it as {env} until you{" "}
          <Revoke /> it, and restarts to use it.
        </>
      );
      break;
  }
  return (
    <>
      {note.askedBy ? (
        <>
          Asked by <Mention principalRef={note.askedBy} /> for {r}.{" "}
        </>
      ) : null}
      {main}
      {note.replacing ? (
        <>
          {" "}
          {r}'s {env} comes from{" "}
          <em className="italic">
            <UntrustedReason text={note.replacing} />
          </em>{" "}
          now; this replaces it.
        </>
      ) : null}
    </>
  );
}

/**
 * The request's only history entry once resolved (design §10.2): the Chat's action-row style, unboxed, with a time on
 * every state (call 2: an expired one's is when it expired). A secret reads "Provided" after a lock (with the picked
 * secret's name, never a value); nothing typed is kept.
 */
function ResolvedEntry({
  view,
  agentRef,
  focusOnMount,
}: {
  view: FormRequestView;
  agentRef: string;
  focusOnMount: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const headId = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: on mount only
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, []);
  const when = at(view.resolvedAt);
  const title = <UntrustedReason text={headingOf(view)} />;
  let head: ReactNode;
  switch (view.state) {
    case "answered":
      head = (
        <>
          <Glyph Icon={Check} />
          <span>
            Answered {title}
            <Stamp when={when} />
          </span>
        </>
      );
      break;
    case "provided":
      head = (
        <>
          <Glyph Icon={Check} />
          <span>
            <ProvidedText view={view} agentRef={agentRef} />
            <Stamp when={when} />
          </span>
        </>
      );
      break;
    case "declined":
      head = (
        <>
          <Glyph Icon={X} />
          <span>
            Declined {title}
            <Stamp when={when} />
          </span>
        </>
      );
      break;
    case "expired":
      head = (
        <>
          <Glyph Icon={Clock} />
          <span>
            Expired · {title} wasn't answered in time
            <Stamp when={at(view.resolvedAt ?? expiryOf(view.createdAt))} />
          </span>
        </>
      );
      break;
    case "withdrawn":
      head = (
        <>
          <Glyph Icon={Undo2} />
          <span>
            Withdrawn · <Mention principalRef={agentRef} /> no longer needs {title}
            <Stamp when={when} />
          </span>
        </>
      );
      break;
    case "open":
      return null;
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a history entry named by its line, not a form fieldset
    <div
      ref={ref}
      role="group"
      aria-labelledby={headId}
      tabIndex={-1}
      className="grid min-w-0 gap-1 rounded-[4px] py-[5px] focus-visible:outline-2 focus-visible:outline-ring"
    >
      <p id={headId} className={cn(LINE, "text-pretty")}>
        {head}
      </p>
      <RestartLine view={view} agentRef={agentRef} />
      {view.state === "declined" && view.declineNote ? (
        <p className={cn(LINE, "pl-5")}>
          <UntrustedReason text={`“${view.declineNote}”`} />
        </p>
      ) : null}
      {view.state === "answered" && view.answers ? <Answers view={view} /> : null}
    </div>
  );
}

function ProvidedText({ view, agentRef }: { view: FormRequestView; agentRef: string }) {
  const secrets = view.fields.filter((f): f is SecretField => f.type === "secret");
  const receivers = new Set(secrets.map((f) => receiverOf(f, agentRef)));
  const [only] = receivers;
  const forWhom =
    receivers.size === 1 && only ? (
      <>
        {" "}
        for <Mention principalRef={only} />
      </>
    ) : null;
  const [first] = secrets;
  if (secrets.length === 1 && first) {
    const a = view.answers?.[first.name];
    const name = a && "provided" in a && a.secretName ? a.secretName : first.label;
    return (
      <>
        Provided <UntrustedReason text={name} />
        {forWhom}
      </>
    );
  }
  return (
    <>
      Provided {secrets.length} secrets{forWhom}
    </>
  );
}

function Answers({ view }: { view: FormRequestView }) {
  return (
    <dl className="grid min-w-0 gap-1.5 pl-5">
      {view.fields.map((f) => {
        const a = view.answers?.[f.name];
        if (a === undefined) return null;
        return (
          <div key={f.name} className="grid min-w-0 gap-0.5 text-[0.8125rem] leading-[1.125rem]">
            <dt className="text-muted-foreground [overflow-wrap:anywhere]">
              <UntrustedReason text={f.label} />
            </dt>
            <dd className="min-w-0">
              {a === null ? (
                <span className="text-muted-foreground">Skipped</span>
              ) : "value" in a ? (
                <Clamped text={a.value} className="text-foreground" clampClassName="line-clamp-3" />
              ) : (
                <span className="flex flex-wrap items-center gap-x-2">
                  <span className="inline-flex min-w-0 items-center gap-1 text-foreground">
                    <Lock aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {a.secretName ? (
                        <>
                          Provided <UntrustedReason text={a.secretName} />
                        </>
                      ) : (
                        "Provided"
                      )}
                    </span>
                  </span>
                  <Button asChild variant="ghost" size="xs">
                    <Link to="/settings/secrets">Manage</Link>
                  </Button>
                </span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
