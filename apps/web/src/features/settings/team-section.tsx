import {
  ApiError,
  type PatchTeamSettings,
  patchTeamSettingsSchema,
  type TeamSettingsDto,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { FieldShell } from "@/components/field-shell";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { SaveBar } from "@/components/save-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FORM_MSG } from "@/lib/form-messages.ts";
import { teamIdentityQueryOptions } from "@/lib/team-identity";
import { deleteTeamIcon, patchTeamSettings, putTeamIcon, teamSettingsQueryOptions } from "./api";
import { AppsGroup } from "./apps-group";
import type { IconCropHandle } from "./icon-crop";
import { SettingsSection, smallClass } from "./shared";
import { type IconDraft, TeamIdentityGroup } from "./team-identity-group";

const FIELDS = [
  "name",
  "warmWindowMinutes",
  "loopGuardMessages",
  "loopGuardWindowMinutes",
] as const;
type Field = (typeof FIELDS)[number];
type NumberField = Exclude<Field, "name">;

type Values = Record<Field, string>;

const valuesOf = (s: TeamSettingsDto): Values => ({
  name: s.name,
  warmWindowMinutes: String(s.warmWindowMinutes),
  loopGuardMessages: String(s.loopGuardMessages),
  loopGuardWindowMinutes: String(s.loopGuardWindowMinutes),
});
const same = (a: Values, b: Values) => FIELDS.every((k) => a[k] === b[k]);
const toNumber = (s: string) => (s.trim() === "" ? Number.NaN : Number(s));

/** The shared PATCH schema's sentence for the field ("Enter a whole number from 1 to 1440."). */
function check(f: Field, raw: string): string | undefined {
  const r =
    f === "name"
      ? patchTeamSettingsSchema.shape.name.safeParse(raw)
      : patchTeamSettingsSchema.shape[f].safeParse(toNumber(raw));
  return r.success ? undefined : r.error.issues[0]?.message;
}
/** One changed key as the PATCH sends it. */
function patchOf(body: PatchTeamSettings, k: Field, raw: string) {
  if (k === "name") body.name = raw;
  else body[k] = toNumber(raw);
}

const HINTS: Record<NumberField, string> = {
  warmWindowMinutes:
    "How long an idle agent stays running before it hibernates (1–1440 min). Agents and profiles can set their own with `warm_window_minutes`.",
  loopGuardMessages:
    "Two agents that each send the other more than this many messages within the window, with no human in between, are held until someone resumes them in the Inbox (2–1000).",
  loopGuardWindowMinutes:
    "How far back the limit counts. A human message to either agent starts a new window (1–1440 min).",
};
const LABELS: Record<NumberField, string> = {
  warmWindowMinutes: "Warm window",
  loopGuardMessages: "Loop guard limit",
  loopGuardWindowMinutes: "Loop guard window",
};

/** Settings → Team (spec §12.4): the team's operating settings, one form validated on blur and on Save. */
export function TeamSection() {
  const query = useQuery(teamSettingsQueryOptions);
  return (
    <SettingsSection id="team" title="Team">
      {!query.data && query.isError ? (
        <ErrorLine text="Couldn't load team settings." onRetry={() => void query.refetch()} />
      ) : null}
      {query.data ? <TeamForm server={query.data} /> : null}
    </SettingsSection>
  );
}

function TeamForm({ server }: { server: TeamSettingsDto }) {
  const qc = useQueryClient();
  const [v, setV] = useState<Values>(() => valuesOf(server));
  // The values the form was loaded with (or last saved): edits and conflicts compare against them.
  const base = useRef<Values>(valuesOf(server));
  const [pending, setPending] = useState(false);
  const o = useOutcome();
  const [conflict, setConflict] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  // The icon is held until Save: its own draft, not a text value.
  const [icon, setIcon] = useState<IconDraft>({ kind: "keep" });
  // The image in the open crop: an open crop is a change too, and Save uses it first.
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const cropRef = useRef<IconCropHandle | null>(null);

  const changed = (k: Field) => v[k] !== base.current[k];
  const dirty = FIELDS.some(changed) || icon.kind !== "keep" || image !== null;

  const f = useFieldErrors<Field>({
    form,
    fields: FIELDS,
    checks: {
      name: () => check("name", v.name),
      warmWindowMinutes: () => check("warmWindowMinutes", v.warmWindowMinutes),
      loopGuardMessages: () => check("loopGuardMessages", v.loopGuardMessages),
      loopGuardWindowMinutes: () => check("loopGuardWindowMinutes", v.loopGuardWindowMinutes),
    },
  });

  // A `settings_changed` frame refetches the settings (the app shell invalidates them). Clean, the
  // form takes the new values; dirty, it keeps the edits and says so. Our own save's echo equals
  // `base`, so it is no conflict. No concurrency token exists: last write wins.
  const serverValues = valuesOf(server);
  const serverKey = JSON.stringify(serverValues);
  // While our own save is in flight its echo may land first (the server publishes before it
  // answers): the save's answer sets `base`, and this runs again once it has.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change on the server (or a clean form) counts
  useEffect(() => {
    if (pending) return;
    // Back to what we loaded (someone reverted their change): nothing to warn about any more.
    if (same(serverValues, base.current)) {
      setConflict(false);
      return;
    }
    if (dirty) {
      setConflict(true);
      return;
    }
    base.current = serverValues;
    setV(serverValues);
    setConflict(false);
  }, [serverKey, dirty, pending]);

  function reload() {
    base.current = serverValues;
    setV(serverValues);
    setIcon({ kind: "keep" });
    setImage(null);
    f.reset();
    o.clear();
    setConflict(false);
  }

  function discard() {
    setV(base.current);
    setIcon({ kind: "keep" });
    setImage(null);
    f.reset();
    o.clear();
  }

  function edit(k: Field, value: string) {
    setV((x) => ({ ...x, [k]: value }));
    f.change(k);
    o.clear();
  }

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (pending) return;
    o.clear();
    const changedKeys = FIELDS.filter(changed);
    if (!f.submit(changedKeys) || !dirty) return;
    const body: PatchTeamSettings = {};
    for (const k of changedKeys) patchOf(body, k, v[k]);
    setPending(true);
    let iconSaved = false;
    try {
      // An open crop is used as it stands, as if "Use this image" had been pressed. If the image can't be
      // used the crop says so itself and nothing is sent.
      let draft = icon;
      if (image) {
        const icons = await cropRef.current?.render();
        if (!icons) {
          setPending(false);
          return;
        }
        draft = { kind: "set", ...icons };
        setImage(null);
      }
      // The icon first, then the name: a failed icon leaves the name unsent and everything still unsaved.
      if (draft.kind === "set") await putTeamIcon(draft.icon, draft.maskable);
      else if (draft.kind === "reset") await deleteTeamIcon();
      iconSaved = draft.kind !== "keep";
      // The icon is on the server now: a retry after a failed PATCH must not send it again.
      setIcon({ kind: "keep" });
      const saved = changedKeys.length > 0 ? await patchTeamSettings(body) : undefined;
      const next = saved ? valuesOf(saved) : base.current;
      // `base` first: the cache update below must not read as someone else's change.
      base.current = next;
      setV(next);
      setConflict(false);
      if (saved) qc.setQueryData(teamSettingsQueryOptions.queryKey, saved);
      void qc.invalidateQueries({ queryKey: teamIdentityQueryOptions.queryKey });
      setPending(false);
      o.succeed("Saved.");
    } catch (err) {
      // The PATCH failed after the icon was saved: the team's icon changed all the same.
      if (iconSaved) void qc.invalidateQueries({ queryKey: teamIdentityQueryOptions.queryKey });
      setPending(false);
      const fields =
        err instanceof ApiError ? (err.body.fields as Record<string, string>) : undefined;
      if (!f.server(fields)) o.fail(FORM_MSG.saveFailed);
    }
  }

  const numberField = (k: NumberField, suffix: string) => (
    <FieldShell name={k} label={LABELS[k]} error={f.errors[k]} help={HINTS[k]}>
      {(a) => (
        <div className="flex items-center gap-2">
          <Input
            id={a.id}
            name={k}
            type="number"
            inputMode="numeric"
            aria-invalid={a.invalid || undefined}
            aria-describedby={a.describedBy}
            className="h-9 w-28 tabular-nums"
            value={v[k]}
            onChange={(e) => edit(k, e.target.value)}
            onBlur={(e) => f.blur(k, e)}
          />
          <span aria-hidden="true" className={`${smallClass} text-muted-foreground`}>
            {suffix}
          </span>
        </div>
      )}
    </FieldShell>
  );

  return (
    <form
      ref={form}
      noValidate
      onSubmit={submit}
      // The save bar hands focus back here when it leaves holding it.
      tabIndex={-1}
      className="field-stack max-w-xl outline-none" // ui-contract:allow programmatic focus target, not interactive
    >
      {conflict && dirty ? (
        <div role="status" className={`${smallClass} flex items-center gap-2`}>
          <span>These settings were changed elsewhere.</span>
          <Button type="button" variant="ghost" size="sm" onClick={reload}>
            Reload
          </Button>
        </div>
      ) : null}
      <fieldset disabled={pending} className="field-stack">
        <TeamIdentityGroup.Root
          name={v.name}
          nameError={f.errors.name}
          onNameChange={(value) => edit("name", value)}
          onNameBlur={(e) => f.blur("name", e)}
          icon={icon}
          image={image}
          onImageChange={setImage}
          cropRef={cropRef}
          onIconChange={(draft) => {
            setIcon(draft);
            o.clear();
          }}
        >
          <TeamIdentityGroup.Name />
          <TeamIdentityGroup.Icon />
        </TeamIdentityGroup.Root>
        <section
          aria-labelledby="agents-group-title"
          className="field-stack border-t border-border pt-2"
        >
          <h3
            id="agents-group-title"
            className="text-[0.8125rem] font-medium text-muted-foreground"
          >
            Agents
          </h3>
          {numberField("warmWindowMinutes", "min")}
          {numberField("loopGuardMessages", "messages")}
          {numberField("loopGuardWindowMinutes", "min")}
        </section>
        <AppsGroup />
      </fieldset>
      {/* Enter in a field still submits: the form's own default button, never rendered. */}
      <button type="submit" hidden />
      <SaveBar
        layout="settings"
        width="max-w-xl"
        dirty={dirty}
        saving={pending}
        outcome={
          o.outcome.error != null
            ? { kind: "error", text: o.outcome.error, action: o.outcome.action }
            : o.outcome.success != null
              ? { kind: "saved", text: o.outcome.success }
              : undefined
        }
        outcomeKey={o.outcome.outcomeKey}
        canSave
        onSave={() => form.current?.requestSubmit()}
        onDiscard={discard}
        returnFocus={form}
      />
    </form>
  );
}
