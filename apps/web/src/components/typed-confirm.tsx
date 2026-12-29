import { typedNameMatches } from "@brownie/shared";
import { type Ref, useId, useRef, useState } from "react";
import { type ConfirmDialogProps, ConfirmFrame } from "@/components/confirm-dialog";
import { Elapsed } from "@/components/elapsed";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { visibleControls } from "@/components/untrusted-text";

/** The pending label shows the time that has passed from this long on. */
const SHOW_TIME_MS = 10_000;

/** The action's width, in the dialog and on the request card: it fits "Deleting… 00s" from the start. */
export const TYPED_ACTION_WIDTH = "min-w-37";

/** The field, its prompt and its note line. The dialog and the request card use the same one. */
export function TypedName({
  name,
  value,
  onChange,
  disabled = false,
  inputRef,
  noteId,
}: {
  name: string;
  value: string;
  onChange(v: string): void;
  /** It can't be changed, and keeps the focus. */
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  /** The note's id, for an action that is held until the name matches. */
  noteId?: string;
}) {
  const id = useId();
  const note = noteId ?? `${id}-note`;
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label
        htmlFor={id}
        className="block text-[0.8125rem] leading-[1.125rem] font-normal [overflow-wrap:anywhere]"
      >
        Type “<bdi className="font-medium">{visibleControls(name)}</bdi>” to confirm.
      </Label>
      <Input
        id={id}
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        readOnly={disabled}
        aria-describedby={note}
        // A phone or a browser would change what is typed.
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        // Scrolled into view, its focus ring is whole.
        className="scroll-my-2"
      />
      <p id={note} className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        Type the project's name exactly as shown.
      </p>
    </div>
  );
}

/**
 * The confirm dialog with that field, and its action held until the name matches. It can be closed while the action
 * runs, which goes on.
 */
export function TypedConfirm({
  name,
  open,
  onConfirm,
  pendingLabel,
  ...rest
}: Omit<ConfirmDialogProps, "onConfirm"> & {
  name: string;
  /** `typed`: the name as it was typed. */
  onConfirm(typed: string): Promise<void> | void;
  /** Why it can't be done now. The action is held meanwhile. */
  blocked?: string | undefined;
  /** Why it can't be done any more: this takes the place of the body and the field, and only Close is left. */
  over?: string | undefined;
}) {
  const [typed, setTyped] = useState("");
  const [since, setSince] = useState("");
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setTyped("");
  }
  const input = useRef<HTMLInputElement>(null);
  const noteId = useId();
  return (
    <ConfirmFrame
      {...rest}
      open={open}
      closable
      actionClassName={TYPED_ACTION_WIDTH}
      focusRef={input}
      heldBy={typedNameMatches(typed, name) ? undefined : noteId}
      onConfirm={() => {
        setSince(new Date().toISOString());
        return onConfirm(typed);
      }}
      pendingLabel={
        // One element: the button puts a gap between its own children.
        <span>
          {pendingLabel}
          {/* Its ticks aren't read out. */}
          <span aria-hidden="true">
            <Elapsed since={since} hideUnderMs={SHOW_TIME_MS} before={"\u00a0"} />
          </span>
        </span>
      }
      field={({ pending, submit }) => (
        <form onSubmit={submit}>
          <TypedName
            name={name}
            value={typed}
            onChange={setTyped}
            disabled={pending}
            inputRef={input}
            noteId={noteId}
          />
        </form>
      )}
    />
  );
}
