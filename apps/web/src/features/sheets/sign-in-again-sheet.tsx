import { ApiError, type HarnessId } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert } from "lucide-react";
import { useRef, useState } from "react";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { Button } from "@/components/ui/button";
import { SheetBody, SheetClose, SheetFooter } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toaster";
import { inboxQueryKey } from "@/features/inbox/api";
import {
  GOOGLE_SIGN_IN_MSG,
  GoogleSignInPanel,
} from "@/features/settings/agy-sign-in/google-sign-in";
import { useAgySignIn } from "@/features/settings/agy-sign-in/use-agy-sign-in";
import { credentialsQueryOptions, replaceCredential } from "@/features/settings/api";
import { ChatgptSignIn } from "@/features/settings/codex-sign-in/chatgpt-sign-in";
import {
  enterValueMessage,
  keyShapeWarning,
  TokenField,
  verdictOf,
} from "@/features/settings/forms/shared";
import { restartNote } from "@/features/settings/shared";
import { isLiveReplace, signInQueryOptions } from "@/features/settings/sign-in/api";
import { SignInPanel } from "@/features/settings/sign-in/sign-in-panel";
import { useSignIn } from "@/features/settings/sign-in/use-sign-in";
import { BodySkeleton } from "./body-skeleton";
import { useFocusOnOpen } from "./focus-on-open";
import { SheetFormFooter } from "./form-footer";
import type { BodyProps } from "./sheet-bodies";

const FIELDS = ["code"] as const;
const CHECKS = {};
const PRIMARY = 'button[type="submit"]';
const LINK = "[data-sign-in-link]";

/**
 * Sign in again, by the credential's kind (spec §17.3, §17.4): a ChatGPT credential signs in again with the device
 * flow (replace), a Google account with Antigravity's Google sign-in (T-23 §16 S3), an API key is replaced by pasting
 * a new one, anything else is the Claude sign-in.
 */
export default function SignInAgainSheet(
  props: BodyProps<{ kind: "sign-in-again"; name: string }>,
) {
  const { data: credentials, isError } = useQuery(credentialsQueryOptions);
  if (credentials === undefined && isError) return <LoadFailed close={props.close} />;
  if (credentials === undefined) return <BodySkeleton kind="sign-in-again" />;
  const found = credentials.find((c) => c.name === props.spec.name);
  const kind = found?.kind;
  if (kind === "chatgpt") return <ChatgptReplaceBody {...props} />;
  if (kind === "google") return <GoogleSignInBody {...props} />;
  if (kind === "api_key") return <ReplaceKeyBody {...props} harness={found?.harness ?? "claude"} />;
  return <ClaudeSignInBody {...props} />;
}

function LoadFailed({ close }: { close(): void }) {
  return (
    <>
      <SheetBody className="field-stack content-start">
        <p role="alert" className="flex items-start gap-1.5 text-sm text-destructive">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          Couldn't load this credential.
        </p>
      </SheetBody>
      <SheetFooter className="pt-2">
        <Button type="button" variant="ghost" onClick={close}>
          Close
        </Button>
      </SheetFooter>
    </>
  );
}

function ChatgptReplaceBody({ spec, close }: BodyProps<{ kind: "sign-in-again"; name: string }>) {
  const root = useRef<HTMLFormElement>(null);
  useFocusOnOpen(root, "[data-chatgpt-sign-in] button");
  return (
    <form
      ref={root}
      aria-label="Sign in again"
      noValidate
      onSubmit={(e) => e.preventDefault()}
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack content-start">
        <ChatgptSignIn
          purpose="replace"
          name={spec.name}
          onDone={(r) => {
            notify({ text: `Updated ${r.name}` });
            close();
          }}
        />
      </SheetBody>
      <SheetFooter className="pt-2">
        <SheetClose asChild>
          <Button type="button" variant="ghost" data-skip-validate>
            Close
          </Button>
        </SheetClose>
      </SheetFooter>
    </form>
  );
}

function ReplaceKeyBody({
  spec,
  close,
  harness,
}: BodyProps<{ kind: "sign-in-again"; name: string }> & { harness: HarnessId }) {
  const qc = useQueryClient();
  const [value, setValue] = useState("");
  const [warning, setWarning] = useState<string>();
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const o = useOutcome();
  const f = useFieldErrors<"value">({
    form,
    fields: ["value"],
    checks: { value: () => (value.trim() === "" ? enterValueMessage("api_key") : undefined) },
  });
  useFocusOnOpen(form);

  async function submit() {
    o.clear();
    setWarning(undefined);
    if (!f.submit()) return;
    setPending(true);
    try {
      await replaceCredential(spec.name, value);
      void qc.invalidateQueries({ queryKey: credentialsQueryOptions.queryKey });
      void qc.invalidateQueries({ queryKey: inboxQueryKey });
      notify({ text: `Replaced the key for ${spec.name}.` });
      close();
    } catch (err) {
      setPending(false);
      const v = verdictOf(err);
      if (v?.error) f.set("value", v.error, { focus: true });
      else if (v?.warning) {
        setWarning(v.warning);
        o.fail("Couldn't verify this key. Try again.");
      } else o.fail(err instanceof ApiError ? err.message : "Couldn't replace the key. Try again.");
    }
  }

  return (
    <form
      ref={form}
      aria-label="Replace API key"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending) void submit();
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack content-start">
        <TokenField
          name="credential-replace-key"
          label="Replace key"
          value={value}
          onChange={(v) => {
            setValue(v);
            setWarning(undefined);
            f.change("value");
          }}
          onBlur={(e) => f.blur("value", e)}
          verdict={{ error: f.errors.value, warning: warning ?? keyShapeWarning(harness, value) }}
          kind="api_key"
        />
      </SheetBody>
      <SheetFormFooter
        outcome={o.outcome}
        submitLabel="Verify and replace"
        pendingLabel="Verifying…"
        pending={pending}
        restored={false}
        onDiscard={() => {}}
      />
    </form>
  );
}

/**
 * The Claude sign-in body (spec §8.5): the sign-in panel for `replace`, no Name or Method. Start sign-in, then
 * Sign in and replace. A restored attempt moves focus itself (to Open sign-in page), so the mount focus follows it.
 */
function ClaudeSignInBody({ spec, close }: BodyProps<{ kind: "sign-in-again"; name: string }>) {
  // Two independent reads, both warm from `prefetch` (no `enabled` chain). The credentials one is unused here:
  // it keeps the list observed. The sign-in answer decides the mount focus.
  useQuery(credentialsQueryOptions);
  const { data: status } = useQuery(signInQueryOptions);
  const restoring = isLiveReplace(status, spec.name);
  const form = useRef<HTMLFormElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const o = useOutcome();
  const f = useFieldErrors<"code">({ form, fields: FIELDS, checks: CHECKS });
  const s = useSignIn({
    purpose: "replace",
    name: spec.name,
    fields: f,
    outcome: o,
    onDone(c) {
      notify({ text: `Signed in again: ${c.name}. ${restartNote(c.usedBy)}`.trim() });
      close();
    },
  });
  useFocusOnOpen(form, restoring ? LINK : PRIMARY);

  // Without python3 on the server the panel says why and the footer has no primary (spec §8.2, R1).
  const unavailable = !s.available && s.phase === "idle";
  const label =
    s.phase === "ready"
      ? "Sign in and replace"
      : s.line?.tone === "error"
        ? "Start again"
        : "Start sign-in";

  return (
    <form
      ref={form}
      aria-label="Sign in again"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (s.pendingLabel !== undefined || unavailable) return;
        if (s.phase === "ready") void s.submit();
        else void s.start();
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack content-start">
        <SignInPanel s={s} frame="sheet" codeRef={codeRef} />
      </SheetBody>
      <SheetFormFooter
        outcome={o.outcome}
        submitLabel={label}
        pendingLabel={s.pendingLabel ?? ""}
        pending={s.pendingLabel !== undefined}
        restored={false}
        onDiscard={() => {}}
        hideSubmit={unavailable}
      />
    </form>
  );
}

/**
 * A Google account's Sign in again (T-23 §16 S2, S3): the Google sign-in panel for `replace`, no consent note (it is
 * the same person's account). Another Google account is refused with the CPO's sentence; the token is replaced in
 * place, so every agent on the account keeps its link.
 */
function GoogleSignInBody({ spec, close }: BodyProps<{ kind: "sign-in-again"; name: string }>) {
  const form = useRef<HTMLFormElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const o = useOutcome();
  const f = useFieldErrors<"code">({ form, fields: FIELDS, checks: CHECKS });
  const s = useAgySignIn({
    purpose: "replace",
    name: spec.name,
    fields: f,
    outcome: o,
    onDone({ credential: c, email }) {
      notify({ text: `${GOOGLE_SIGN_IN_MSG.signedInAs(email)}. ${restartNote(c.usedBy)}`.trim() });
      close();
    },
  });
  useFocusOnOpen(form, PRIMARY);

  // Without agy on the server the panel says why and the footer has no primary (as Claude's python3 line).
  const unavailable = !s.available && s.phase === "idle";
  const label =
    s.phase === "ready"
      ? "Sign in and replace"
      : s.line?.tone === "error"
        ? "Start again"
        : "Start sign-in";

  return (
    <form
      ref={form}
      aria-label="Sign in again"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (s.pendingLabel !== undefined || unavailable) return;
        if (s.phase === "ready") void s.submit();
        else void s.start();
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack content-start">
        <GoogleSignInPanel s={s} frame="sheet" codeRef={codeRef} />
      </SheetBody>
      <SheetFormFooter
        outcome={o.outcome}
        submitLabel={label}
        pendingLabel={s.pendingLabel ?? ""}
        pending={s.pendingLabel !== undefined}
        restored={false}
        onDiscard={() => {}}
        hideSubmit={unavailable}
      />
    </form>
  );
}
