import { type HarnessModel, MODEL_MSG } from "@brownie/shared";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { FieldShell } from "@/components/field-shell";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StaticValue } from "@/features/agents/identity";
import { CONFIG_COPY, RUN_SETTINGS_COPY } from "./messages";
import { useFieldNote } from "./scope";
import { WrongType } from "./section";
import { readString } from "./tolerant";
import { INHERIT, useScalar } from "./use-scalar";

const CUSTOM = "__custom";
/** `customAt.draft` once something was typed: the model value alone then says whether Custom still applies. */
const TYPED = Symbol("typed");

/**
 * The model picker (spec §12.3): the unset item when there is one (a profile's "Claude Code default"), the harness's
 * models, then Custom… with a checked mono input.
 */
export function ModelField({
  unsetLabel,
  models,
  pending,
  credential,
}: {
  unsetLabel?: string;
  /** The harness's own model list (spec §13.6). */
  models?: readonly HarnessModel[];
  /** The harness's list hasn't landed: a set model isn't Custom yet (nothing shifts when it does). */
  pending?: boolean;
  /**
   * The credential the list is for, when each credential lists its own models (Antigravity): a saved model it
   * doesn't list stays selected with a warning, rather than reading as Custom.
   */
  credential?: string;
}) {
  const { scope, own, set } = useScalar("model");
  const note = useFieldNote("model");
  // Where Custom… was opened: the model then (or as last typed), and, until something is typed, the draft itself.
  // Custom stays shown only while the draft still matches, so a Discard or a raw edit closes it, with no effect to
  // sync.
  const [customAt, setCustomAt] = useState<{ model: string | undefined; draft: unknown } | null>(
    null,
  );
  const trigger = useRef<HTMLButtonElement>(null);
  const custom = useRef<HTMLInputElement>(null);
  // Set when Custom… is picked: the Select's close then focuses the new input instead of its trigger.
  const focusCustom = useRef(false);

  const r = readString(own);
  if (!r.ok) return <WrongType field="model" label="Model" />;
  const model = r.value;
  const known = new Set(models?.map((m) => m.id));
  const notOffered =
    credential !== undefined &&
    model !== undefined &&
    !pending &&
    known.size > 0 &&
    !known.has(model)
      ? RUN_SETTINGS_COPY.notOffered(credential)
      : undefined;
  const showCustom =
    (model !== undefined && !pending && !known.has(model) && notOffered === undefined) ||
    (customAt !== null &&
      customAt.model === model &&
      (customAt.draft === TYPED || customAt.draft === scope.state.doc));
  // With no unset item, an unset model shows the trigger empty: the row's own line says what applies.
  const selected = showCustom ? CUSTOM : (model ?? (unsetLabel ? INHERIT : ""));
  const { fieldErrors, readOnly, disabledReason: help } = scope.meta;
  if (scope.meta.asText)
    return (
      <StaticValue
        label="Model"
        name="model"
        mono={model !== undefined}
        muted={model === undefined}
        error={note.error}
        warning={note.warning}
      >
        {model ?? unsetLabel ?? RUN_SETTINGS_COPY.none}
      </StaticValue>
    );

  const choose = (v: string) => {
    fieldErrors.change("model");
    if (v === CUSTOM) {
      focusCustom.current = true;
      flushSync(() => setCustomAt({ model, draft: scope.state.doc }));
      return;
    }
    setCustomAt(null);
    set(v === INHERIT ? undefined : v);
  };

  return (
    <div className="grid gap-2">
      <FieldShell
        name="model"
        label="Model"
        help={help}
        error={showCustom ? undefined : note.error}
        warning={note.warning ?? notOffered}
      >
        {({ id, describedBy, invalid }) => (
          <Select value={selected} onValueChange={choose} disabled={readOnly}>
            <SelectTrigger
              ref={trigger}
              id={id}
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent
              onCloseAutoFocus={(e) => {
                if (!focusCustom.current) return;
                focusCustom.current = false;
                e.preventDefault();
                custom.current?.focus();
              }}
            >
              {unsetLabel ? <SelectItem value={INHERIT}>{unsetLabel}</SelectItem> : null}
              {notOffered !== undefined && model !== undefined ? (
                <SelectItem value={model}>{model}</SelectItem>
              ) : null}
              {models?.map((m) => (
                <SelectItem key={m.id} value={m.id} textValue={m.label ?? m.id}>
                  {m.label ?? m.id}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM}>{CONFIG_COPY.custom}</SelectItem>
            </SelectContent>
          </Select>
        )}
      </FieldShell>
      {showCustom ? (
        <FieldShell
          name="model-custom"
          label="Custom model"
          hideLabel
          help={MODEL_MSG.chars}
          error={note.error}
        >
          {({ id, describedBy, invalid }) => (
            <Input
              ref={custom}
              id={id}
              value={model ?? ""}
              readOnly={readOnly}
              spellCheck={false}
              autoComplete="off"
              aria-describedby={describedBy}
              aria-invalid={invalid || undefined}
              className="font-mono"
              onChange={(e) => {
                const next = e.target.value === "" ? undefined : e.target.value;
                fieldErrors.change("model");
                setCustomAt({ model: next, draft: TYPED });
                set(next);
              }}
              onBlur={(e) => fieldErrors.blur("model", e)}
            />
          )}
        </FieldShell>
      ) : null}
    </div>
  );
}
