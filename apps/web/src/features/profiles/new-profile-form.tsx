import {
  ApiError,
  createProfileBodySchema,
  HARNESS_NOT_INSTALLED,
  type HarnessId,
  type ProfileDetail,
  profileDescriptionSchema,
  type profilesListSchema,
  RESERVED_PROFILE_NAMES,
  type RunnerView,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import type { z } from "zod";
import { FieldNote } from "@/components/field-note";
import { FieldShell } from "@/components/field-shell";
import { FormField } from "@/components/form-field";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboOption } from "@/components/ui/combobox";
import { Skeleton } from "@/components/ui/skeleton";
import { notify } from "@/components/ui/toaster";
import { deriveHandle } from "@/features/agents/derive-handle";
import { runnerNamed } from "@/features/config/sandbox-risk-state";
import { HarnessPicker } from "@/features/harnesses/harness-picker";
import { useHarnessOptions } from "@/features/harnesses/use-harness-options";
import { runnersQueryOptions } from "@/features/runners/api";
import { FormFrame, type FormFrameKind } from "@/features/settings/forms/form-frame";
import { refreshList, withItem, writeToList } from "@/features/sheets/add-to-list";
import {
  clearDraft,
  clearDraftIf,
  draftGeneration,
  peekDraft,
  useSheetDraft,
} from "@/features/sheets/drafts";
import type { BodyProps } from "@/features/sheets/sheet-bodies";
import { closeSheet, getSheetState, openSheet } from "@/features/sheets/sheet-store";
import { FORM_MSG } from "@/lib/form-messages.ts";
import { createProfile, profilesQueryOptions } from "./api";
import { FOLDER_NAME_HELP, renderProfileOption } from "./profile-name";

type Field = "name" | "displayName" | "description";
type Values = {
  displayName: string;
  name: string;
  revealed: boolean;
  description: string;
  /** The profile to copy, "" for none. */
  from: string;
  /** The harness a blank profile names; unset means the preferred one. */
  harness?: HarnessId;
};
const blank = (): Values => ({
  displayName: "",
  name: "",
  revealed: false,
  description: "",
  from: "",
});

const FIELDS: readonly Field[] = ["displayName", "name", "description"];
/** Copy from's first option: copy nothing. */
const NONE: ComboOption = { value: "", label: "None", fixed: true };

type ProfileList = z.infer<typeof profilesListSchema>;
/** The list's row for a profile just created; its runner as the runner list has it, until the refetch. */
const summaryOf = (
  t: ProfileDetail,
  runners: readonly RunnerView[] | undefined,
): ProfileList["profiles"][number] => {
  const runner = runnerNamed(runners, t.config?.runner);
  return {
    name: t.name,
    displayName: t.config?.displayName ?? t.name,
    description: t.config?.description ?? "",
    ...(runner ? { runner } : {}),
    errors: t.issues.filter((i) => i.severity === "error").length,
    warnings: t.issues.filter((i) => i.severity === "warning").length,
    spawnableBy: t.spawnableBy.length,
    secretEnvNames: Object.keys(t.config?.secrets ?? {}).sort(),
  };
};

function check(field: Field, v: { displayName: string; name: string; description: string }) {
  if (field === "displayName") {
    if (v.displayName.trim() === "") return FORM_MSG.enterDisplayName;
    return createProfileBodySchema.shape.displayName.safeParse(v.displayName).success
      ? undefined
      : FORM_MSG.displayNameRequired;
  }
  // Name and description: the shared schema's first rule (spec §8, §5.1), so the sheet and the server say the same:
  // "Add a one-line description." / "200 characters at most." / "One line only.".
  const schema = field === "name" ? createProfileBodySchema.shape.name : profileDescriptionSchema;
  const r = schema.safeParse(v[field]);
  return r.success ? undefined : r.error.issues[0]?.message;
}

/**
 * The New profile form (§7.4, spec §13.5), identity first: Display name, the folder line (derived from it; Change makes
 * it editable; names are permanent, §18a), the required one-line Description, then Copy from (a profile or none).
 * It keeps a draft for the tab. `onDone` gets the created name.
 * A result that arrives when `stillOpen()` is false goes to `onDone` on success and `onLateError` on
 * failure, never to the form.
 */
export function NewProfileForm({
  frame,
  onDone,
  onCancel,
  stillOpen = () => true,
  onLateError,
}: {
  frame: FormFrameKind;
  /** `snapshot` is the draft as it was at submit (`peekDraft`), for judging a late success. */
  onDone(name: string, snapshot: unknown): void;
  onCancel(): void;
  stillOpen?(): boolean;
  onLateError?(message: string): void;
}) {
  const draft = useSheetDraft<Values>("new-profile", blank);
  // A draft from before Copy from existed has no `from`.
  const [v, setV] = useState<Values>(() => draft.start);
  const [restored, setRestored] = useState(draft.restored);
  const o = useOutcome();
  const { options, usable, preferred, remember } = useHarnessOptions();
  const [harnessAttempted, setHarnessAttempted] = useState(false);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const profiles = useQuery(profilesQueryOptions);
  const taken = useMemo(
    () =>
      new Set([...(profiles.data?.profiles.map((t) => t.name) ?? []), ...RESERVED_PROFILE_NAMES]),
    [profiles.data],
  );
  const qc = useQueryClient();

  const derived = useMemo(() => deriveHandle(v.displayName, taken), [v.displayName, taken]);
  const name = v.revealed ? v.name : derived;
  // Copy from offers the profiles without errors (a broken one can't be copied). A pick that has since gone or broken
  // reads as none and isn't sent.
  const copyable = useMemo(
    () => (profiles.data?.profiles ?? []).filter((p) => p.errors === 0),
    [profiles.data],
  );
  const copyOptions = useMemo(
    () => [
      NONE,
      ...copyable.map(
        (p): ComboOption => ({
          value: p.name,
          label: p.displayName || p.name,
          keywords: [p.description, p.name],
        }),
      ),
    ],
    [copyable],
  );
  const from = copyable.some((p) => p.name === v.from) ? v.from : "";
  // A copy takes its source's harness; a blank profile names the one picked, else the preferred installed one.
  const sourceHarness = from ? copyable.find((p) => p.name === from)?.harness : undefined;
  const harnessId = usable.some((o) => o.id === v.harness) ? v.harness : preferred;
  const harnessRefusal = !options
    ? "Still checking the installed harnesses. Try again in a moment."
    : options.length === 1 && usable.length === 0
      ? HARNESS_NOT_INSTALLED(options[0]?.label ?? "")
      : "Pick a harness.";
  // The reserved names are in `taken`, so "New" derives new-2: only a hand-typed one is reserved.

  // The latest values, so two updates in one event never build on a stale closure.
  const latest = useRef(v);
  const update = (patch: Partial<Values>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setV(next);
    draft.save(next);
  };
  const reveal = () => {
    if (!latest.current.revealed) update({ revealed: true, name });
  };

  // Name stays folded unless the display name is there but yields no folder ("!!!"): an empty display name is its
  // own error, not a reason to open Name.
  const checks = {
    displayName: () => check("displayName", { ...v, name }),
    name: () =>
      !v.revealed && !name
        ? v.displayName.trim() !== ""
          ? check("name", { ...v, name: "" })
          : undefined
        : check("name", { ...v, name }),
    description: () => check("description", { ...v, name }),
  };
  const f = useFieldErrors<Field>({ form, fields: FIELDS, checks });

  async function submit() {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      o.clear();
      // Name only exists once revealed; the reveal and f.submit share a commit, so focus finds it.
      if (checks.name() && !v.revealed) reveal();
      if (!f.submit()) return;
      // A blank profile names the displayed harness: with none to name there is nothing to send (never a guessed one).
      if (!from && !harnessId) {
        // The Harness picker carries the reason inline.
        setHarnessAttempted(true);
        return;
      }
      setPending(true);
      // A sign-out while creating drops the result: it belongs to the old session.
      const generation = draftGeneration();
      const snapshot = peekDraft("new-profile");
      try {
        const t = await createProfile({
          name,
          displayName: v.displayName.trim(),
          description: v.description.trim(),
          // A copy carries its source's harness; a blank profile names the one displayed.
          ...(from ? { from } : harnessId ? { harness: harnessId } : {}),
        });
        if (draftGeneration() !== generation) return;
        // The harness it was created with is the next create form's preselection.
        const created = sourceHarness ?? harnessId;
        if (created) remember(created);
        // In the list before the parent's Profile takes it (§7), then refetched in the background.
        const listKey = profilesQueryOptions.queryKey;
        await writeToList<ProfileList>(qc, listKey, (old) => ({
          ...old,
          profiles: withItem(summaryOf(t, qc.getQueryData(runnersQueryOptions.queryKey)?.runners))(
            old.profiles,
          ),
        }));
        if (draftGeneration() !== generation) return;
        onDone(t.name, snapshot);
        refreshList(qc, listKey);
      } catch (err) {
        const message =
          err instanceof ApiError ? err.message : "Couldn't create the profile. Try again.";
        if (!stillOpen()) {
          if (draftGeneration() === generation) onLateError?.(message);
          return;
        }
        // Any code's `fields` mark their fields; a taken folder (409 folder_exists) uses the short constant (spec §8).
        const fields: Record<string, string> =
          err instanceof ApiError ? { ...((err.body.fields ?? {}) as Record<string, string>) } : {};
        if (err instanceof ApiError && err.code === "folder_exists" && fields.name)
          fields.name = FORM_MSG.nameTaken;
        // Name exists at the commit that focuses it, and the form is enabled in that same commit.
        if (fields.name) reveal();
        setPending(false);
        if (!f.server(fields)) o.fail(message);
      } finally {
        setPending(false);
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <FormFrame
      frame={frame}
      label="New profile"
      onSubmit={() => void submit()}
      onCancel={onCancel}
      submitLabel="Create profile"
      pendingLabel="Creating…"
      pending={pending}
      outcome={o.outcome}
      ref={form}
      left={
        restored && (
          <span className="inline-flex items-center">
            Draft restored ·
            <Button
              type="button"
              variant="ghost"
              size="sm"
              inForm
              data-skip-validate
              onClick={() => {
                draft.clear();
                latest.current = blank();
                setV(latest.current);
                f.reset();
                o.clear();
                setRestored(false);
              }}
            >
              Discard
            </Button>
          </span>
        )
      }
    >
      {from && sourceHarness ? (
        <HarnessPicker.Line id={sourceHarness} />
      ) : options ? (
        <HarnessPicker
          value={harnessId}
          onChange={(id) => update({ harness: id })}
          options={options}
          describedBy={harnessAttempted && !harnessId ? "harness-line-error" : undefined}
        >
          {harnessAttempted && !harnessId ? (
            <div role="status">
              <FieldNote id="harness-line" error={harnessRefusal} />
            </div>
          ) : null}
        </HarnessPicker>
      ) : (
        <div className="grid gap-0.5">
          <ReadOnlyLine label="Harness">
            <Skeleton
              role="status"
              aria-busy="true"
              aria-label="Loading the harness"
              className="inline-block h-3 w-24 rounded-sm align-middle"
            />
          </ReadOnlyLine>
          {harnessAttempted ? (
            <div role="status">
              <FieldNote id="harness-line" error={harnessRefusal} />
            </div>
          ) : null}
        </div>
      )}
      <FormField
        name="profile-displayName"
        label="Display name"
        error={f.errors.displayName}
        value={v.displayName}
        onChange={(e) => {
          update({ displayName: e.target.value });
          f.change("displayName");
        }}
        onBlur={(e) => f.blur("displayName", e)}
        autoComplete="off"
      />
      {v.revealed ? (
        <FormField
          name="profile-name"
          label="Folder name"
          help={FOLDER_NAME_HELP}
          error={f.errors.name}
          value={v.name}
          onChange={(e) => {
            update({ name: e.target.value });
            f.change("name");
          }}
          onBlur={(e) => f.blur("name", e)}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="font-mono"
        />
      ) : (
        <p className="flex flex-wrap items-center gap-x-2 text-[0.8125rem] leading-[1.125rem]">
          <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{name || "…"}</span>
          <span className="text-muted-foreground">{FOLDER_NAME_HELP}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            inForm
            data-skip-validate
            onClick={() => update({ revealed: true, name })}
          >
            Change
          </Button>
        </p>
      )}
      <FormField
        name="profile-description"
        label="Description"
        error={f.errors.description}
        value={v.description}
        onChange={(e) => {
          update({ description: e.target.value });
          f.change("description");
        }}
        onBlur={(e) => f.blur("description", e)}
        autoComplete="off"
      />
      <FieldShell name="profile-from" label="Copy from">
        {(a) => (
          <Combobox
            id={a.id}
            aria-label="Copy from"
            aria-describedby={a.describedBy}
            value={from}
            onValueChange={(next) => update({ from: next })}
            options={copyOptions}
            emptyText="No profile matches."
            renderOption={renderProfileOption}
          />
        )}
      </FieldShell>
    </FormFrame>
  );
}

type Spec = { kind: "new-profile" };

/** The New profile sheet body (§7.4). Dismissed before the result: a toast, never a navigation (D19). */
export default function NewProfileSheet({ sheetId, close }: BodyProps<Spec>) {
  const router = useRouter();
  const stillOpen = () => getSheetState().parent?.id === sheetId;
  return (
    <NewProfileForm
      frame="sheet"
      onCancel={close}
      stillOpen={stillOpen}
      onLateError={(text) =>
        notify({
          text,
          action: {
            label: "Open form",
            run: () => openSheet({ kind: "new-profile" }),
          },
        })
      }
      onDone={(name, snapshot) => {
        const open = stillOpen();
        // A late success clears the draft only if it still holds the submitted values; a New profile reopened on
        // those untouched values closes, so the same profile can't be created twice. Edits made since are kept.
        if (open) clearDraft("new-profile");
        else if (
          clearDraftIf("new-profile", snapshot) &&
          getSheetState().parent?.kind === "new-profile" &&
          !getSheetState().child
        )
          closeSheet();
        if (open) {
          closeSheet();
          void router.navigate({ to: "/profiles/$name", params: { name } });
        } else {
          notify({
            text: `Created ${name}.`,
            action: {
              label: "Open",
              run: () => void router.navigate({ to: "/profiles/$name", params: { name } }),
            },
          });
        }
      }}
    />
  );
}
