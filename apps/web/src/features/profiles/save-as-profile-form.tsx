import {
  ApiError,
  type CapabilityView,
  createProfileBodySchema,
  profileDescriptionSchema,
  RESERVED_PROFILE_NAMES,
} from "@brownie/shared";
import { useSuspenseQueries } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { FieldShell } from "@/components/field-shell";
import { FormField } from "@/components/form-field";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { Button } from "@/components/ui/button";
import { SheetBody } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/components/ui/toaster";
import { deriveHandle } from "@/features/agents/derive-handle";
import { agentConfigQueryOptions } from "@/features/config/api";
import { useConfigDirty } from "@/features/config/dirty-store";
import { SheetFormFooter } from "@/features/sheets/form-footer";
import type { BodyProps } from "@/features/sheets/sheet-bodies";
import { getSheetState } from "@/features/sheets/sheet-store";
import { isMobileNow } from "@/hooks/use-mobile";
import { FORM_MSG } from "@/lib/form-messages.ts";
import { profilesQueryOptions, useSaveAsProfile } from "./api";
import { FOLDER_NAME_HELP } from "./profile-name";

type Field = "displayName" | "name" | "description";
const FIELDS: readonly Field[] = ["displayName", "name", "description"];

const SAVED_NOTE =
  "Saved: persona, settings, MCP, skills, env, secrets, kits. Not saved: credential, spawning, notes.";
const DIRTY_NOTE = "Saves the last saved version, not your unsaved changes.";
/** The counter shows from here; the description's own limit is the shared schema's (200). */
const COUNTER_FROM = 160;
const DESCRIPTION_MAX = 200;

/** The secrets the profile will carry from one source: the agent's own (no `viaKit`) or one kit's. Names sorted. */
export type CarriedSecrets = { viaKit?: string; names: string[] };

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * What saving carries that the user should consent to (DR13, D5), from the agent's effective view: the winning env
 * names whose value is a secret, grouped by source, the agent's own first, then each kit's in layer order. An
 * overridden value, a missing key and the `default` kit's (every agent has them) are skipped; a kit's group is named,
 * because kits stay live references. Names only, never a value.
 */
export function carriedSecrets(view: CapabilityView | null): CarriedSecrets[] {
  if (!view) return [];
  const own: string[] = [];
  const byKit = new Map<string, string[]>();
  for (const e of view.env) {
    if (e.value.kind !== "secret" || e.missing !== undefined || e.source.kind === "default")
      continue;
    if (e.source.kind === "kit") {
      const names = byKit.get(e.source.name) ?? [];
      names.push(e.key);
      byKit.set(e.source.name, names);
    } else own.push(e.key);
  }
  const kitOrder = view.kits.map((k) => k.name);
  const kits = [...byKit.keys()].sort(
    (a, b) => (kitOrder.indexOf(a) + 1 || Infinity) - (kitOrder.indexOf(b) + 1 || Infinity),
  );
  return [
    ...(own.length > 0 ? [{ names: own.sort(byName) }] : []),
    ...kits.map((viaKit) => ({ viaKit, names: (byKit.get(viaKit) ?? []).sort(byName) })),
  ];
}

/** The kits the agent carries beyond `default`, in layer order; one that is missing carries nothing. */
export function carriedKits(view: CapabilityView | null): string[] {
  return (view?.kits ?? []).filter((k) => k.source.kind === "kit" && !k.missing).map((k) => k.name);
}

function check(field: Field, v: { displayName: string; name: string; description: string }) {
  if (field === "displayName") {
    if (v.displayName.trim() === "") return FORM_MSG.addName;
    return createProfileBodySchema.shape.displayName.safeParse(v.displayName).success
      ? undefined
      : FORM_MSG.displayNameRequired;
  }
  if (field === "name") {
    // An empty display name has its own error; an empty folder name beside a typed one is a name with no Latin letters.
    if (v.name === "") return v.displayName.trim() === "" ? undefined : FORM_MSG.addFolderName;
    return createProfileBodySchema.shape.name.safeParse(v.name).error?.issues[0]?.message;
  }
  // The shared schema's first rule: "Add a one-line description." / "200 characters at most." / "One line only.".
  return profileDescriptionSchema.safeParse(v.description).error?.issues[0]?.message;
}

const SHEET_CONTENT = "[data-slot=sheet-content], [data-slot=drawer-content]";

type Spec = { kind: "save-as-profile"; agentRef: string };

/**
 * The Save as profile sheet body (spec §8.2, §13.4): a display name with its permanent folder name, a one-line
 * description (both prefilled from the agent), what is and isn't saved, and the secrets and kits it carries. It reads
 * the agent's last saved config; the server copies the saved files and stays the authority on every rule.
 */
export default function SaveAsProfileSheet({ spec, sheetId, close }: BodyProps<Spec>) {
  const [config, profiles] = useSuspenseQueries({
    queries: [agentConfigQueryOptions(spec.agentRef), profilesQueryOptions],
  });
  const { displayName, description } = config.data.identity.values;
  return (
    <SaveAsProfileForm
      agentRef={spec.agentRef}
      sheetId={sheetId}
      close={close}
      start={{ displayName, description }}
      view={config.data.capabilities}
      taken={useMemo(
        () => new Set([...profiles.data.profiles.map((p) => p.name), ...RESERVED_PROFILE_NAMES]),
        [profiles.data],
      )}
    />
  );
}

function SaveAsProfileForm({
  agentRef,
  sheetId,
  close,
  start,
  view,
  taken,
}: {
  agentRef: string;
  sheetId: number;
  close(): void;
  start: { displayName: string; description: string };
  view: CapabilityView | null;
  taken: ReadonlySet<string>;
}) {
  const router = useRouter();
  const save = useSaveAsProfile();
  const unsaved = useConfigDirty(agentRef);
  const o = useOutcome();
  const form = useRef<HTMLFormElement>(null);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [v, setV] = useState({
    displayName: start.displayName,
    description: start.description,
    revealed: false,
    name: "",
  });
  const derived = useMemo(() => deriveHandle(v.displayName, taken), [v.displayName, taken]);
  const name = v.revealed ? v.name : derived;
  // A display name that derives no folder (no Latin letters) opens the folder field at once: it is required.
  const showName = v.revealed || (v.displayName.trim() !== "" && derived === "");
  const secrets = useMemo(() => carriedSecrets(view), [view]);
  const kits = useMemo(() => carriedKits(view), [view]);

  const f = useFieldErrors<Field>({
    form,
    fields: FIELDS,
    checks: {
      displayName: () => check("displayName", { ...v, name }),
      name: () => check("name", { ...v, name }),
      description: () => check("description", { ...v, name }),
    },
  });

  // Focus on open: phones the drawer content (the keyboard doesn't rise mid-slide), desktop Display name. Not when focus
  // is already somewhere in the sheet. Once, on mount.
  useEffect(() => {
    const el = form.current;
    const content = el?.closest<HTMLElement>(SHEET_CONTENT);
    const at = document.activeElement;
    if (!el || (at && at !== content && content?.contains(at))) return;
    if (isMobileNow()) {
      content?.focus({ preventScroll: true });
      return;
    }
    el.querySelector<HTMLElement>("#field-save-displayName")?.focus({ preventScroll: true });
  }, []);
  // The description arrives prefilled and is judged as it is: leaving it unedited still checks it on blur, so an empty or
  // multi-line one is named before Save profile is pressed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the body mounts
  useEffect(() => f.change("description"), []);

  const stillOpen = () => getSheetState().parent?.id === sheetId;
  // The prefilled name is selected on its first focus, so typing replaces it.
  const selected = useRef(false);

  async function submit() {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      o.clear();
      if (!f.submit()) return;
      setPending(true);
      const body = {
        name,
        displayName: v.displayName.trim(),
        description: v.description.trim(),
        fromAgent: agentRef,
      };
      try {
        const profile = await save.mutateAsync(body);
        if (stillOpen()) close();
        notify({
          text: `Saved profile ${body.displayName}`,
          action: {
            label: "View profile",
            run: () =>
              void router.navigate({ to: "/profiles/$name", params: { name: profile.name } }),
          },
        });
      } catch (err) {
        const api = err instanceof ApiError ? err : undefined;
        const fields: Record<string, string> = {
          ...((api?.body.fields ?? {}) as Record<string, string>),
        };
        // A taken folder says it in the field's short words.
        if (api?.code === "folder_exists" && fields.name) fields.name = FORM_MSG.nameInUse;
        // The name field must exist when it takes focus.
        if (fields.name && !v.revealed) setV((s) => ({ ...s, revealed: true, name }));
        // A late failure has no form to land in: a toast says it, since the surface is gone.
        if (!stillOpen()) notify({ text: api?.message ?? FORM_MSG.saveFailed });
        else if (!f.server(fields))
          // A 404, a 409 or a path outside the agent's folder says why (the agent is gone, its files have errors, a
          // link to delete); anything else is the generic line.
          o.fail(
            api && (api.status === 404 || api.status === 409 || api.code === "outside_folder")
              ? api.message
              : FORM_MSG.saveFailed,
          );
      } finally {
        setPending(false);
      }
    } finally {
      inFlight.current = false;
    }
  }

  const count = v.description.length;
  return (
    <form
      ref={form}
      aria-label="Save as profile"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending) void submit();
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack content-start">
        <fieldset disabled={pending} className="field-stack content-start">
          <legend className="sr-only">Save as profile</legend>
          <FormField
            name="save-displayName"
            label="Display name"
            error={f.errors.displayName}
            value={v.displayName}
            onChange={(e) => {
              setV((s) => ({ ...s, displayName: e.target.value }));
              f.change("displayName");
            }}
            onFocus={(e) => {
              if (selected.current) return;
              selected.current = true;
              e.currentTarget.select();
            }}
            onBlur={(e) => f.blur("displayName", e)}
            autoComplete="off"
          />
          {showName ? (
            <FormField
              name="save-name"
              label="Folder name"
              help={FOLDER_NAME_HELP}
              error={f.errors.name}
              value={name}
              onChange={(e) => {
                setV((s) => ({ ...s, revealed: true, name: e.target.value }));
                f.change("name");
              }}
              onBlur={(e) => f.blur("name", e)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="font-mono"
            />
          ) : (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-2 text-[0.8125rem] leading-[1.125rem]">
              <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{name}</span>
              <span className="text-muted-foreground">{FOLDER_NAME_HELP}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                inForm
                data-skip-validate
                onClick={() => setV((s) => ({ ...s, revealed: true, name }))}
              >
                Change
              </Button>
            </p>
          )}
          <FieldShell
            name="save-description"
            label="Description"
            error={f.errors.description}
            help={count >= COUNTER_FROM ? `${count}/${DESCRIPTION_MAX}` : undefined}
          >
            {(a) => (
              <Textarea
                id={a.id}
                name="save-description"
                rows={1}
                aria-invalid={a.invalid || undefined}
                aria-describedby={a.describedBy}
                autoComplete="off"
                // One row that grows; a pasted line break stays visible so "One line only." can name it.
                className="min-h-9 resize-none py-1.5"
                value={v.description}
                onChange={(e) => {
                  setV((s) => ({ ...s, description: e.target.value }));
                  f.change("description");
                }}
                onBlur={(e) => f.blur("description", e)}
                onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                  // Enter submits, as in a one-line field; IME composition's Enter confirms the candidate.
                  if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  form.current?.requestSubmit();
                }}
              />
            )}
          </FieldShell>
          <div className="grid gap-1.5 text-[0.8125rem] leading-[1.125rem]">
            <p className="text-muted-foreground">{SAVED_NOTE}</p>
            {secrets.length > 0 && (
              <p className="[overflow-wrap:anywhere]">
                Carries secrets:{" "}
                {secrets.map((g, i) => (
                  <span key={g.viaKit ?? ""}>
                    {i > 0 && ", "}
                    {g.names.map((name, j) => (
                      <span key={name}>
                        {j > 0 && ", "}
                        <span className="font-mono">{name}</span>
                      </span>
                    ))}
                    {g.viaKit !== undefined && (
                      <span className="text-muted-foreground">
                        {" (via kit "}
                        {g.viaKit}
                        {")"}
                      </span>
                    )}
                  </span>
                ))}
              </p>
            )}
            {kits.length > 0 && (
              <p className="[overflow-wrap:anywhere]">
                Carries kits:{" "}
                {kits.map((k, i) => (
                  <span key={k}>
                    {i > 0 && ", "}
                    <span className="font-mono">{k}</span>
                  </span>
                ))}
              </p>
            )}
            {unsaved && <p className="text-muted-foreground">{DIRTY_NOTE}</p>}
          </div>
        </fieldset>
      </SheetBody>
      <SheetFormFooter
        submitLabel="Save profile"
        pendingLabel="Saving…"
        pending={pending}
        restored={false}
        onDiscard={() => {}}
        outcome={o.outcome}
      />
    </form>
  );
}
