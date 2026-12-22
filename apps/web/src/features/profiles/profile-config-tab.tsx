import {
  type HarnessId,
  harnessIdSchema,
  type ProfileConfigResponse,
  type ProfileFile,
  type ProfileIssue,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ClipboardEvent, memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { FieldShell } from "@/components/field-shell";
import { SaveBar } from "@/components/save-bar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { BrowserSection } from "@/features/config/browser-section";
import {
  type ConfigFormProps,
  ConfigFormShell,
  type RawTarget,
} from "@/features/config/config-form";
import { DockerSection } from "@/features/config/docker-section";
import { runnerIn } from "@/features/config/docker-section-state";
import { EnvironmentSection } from "@/features/config/environment-section";
import type { ConfigField } from "@/features/config/fields";
import { KitsSection } from "@/features/config/kits-section";
import { McpSection } from "@/features/config/mcp-section";
import {
  CONFIG_PAGE_MSG,
  fileHasEdits,
  openFileLabel,
  PROFILE_TAB_COPY,
} from "@/features/config/messages";
import {
  clearTransient,
  NO_PAGE_OUTCOME,
  toBarOutcome,
  usePageOutcome,
  useReorderLine,
} from "@/features/config/page-outcome";
import { PermissionsSection } from "@/features/config/permissions-section";
import { ProfileRunSettingsSection } from "@/features/config/run-settings-section";
import {
  runnerNamed,
  runnerNeedsAck,
  SandboxRiskContext,
  useSandboxRiskState,
} from "@/features/config/sandbox-risk-state";
import { useFieldNote } from "@/features/config/scope";
import { Section, WrongType } from "@/features/config/section";
import { SkillsSection } from "@/features/config/skills-section";
import { readString } from "@/features/config/tolerant";
import { useScalar } from "@/features/config/use-scalar";
import { runnersQueryOptions } from "@/features/runners/api";
import { harnessesQueryOptions } from "@/features/settings/api";
import { PermanentName } from "./profile-name";
import type { ProfileConfigDraft } from "./use-profile-config-draft";

/** The profile's harness, read from its parsed doc; null while it has errors (its harness is then not guessed). */
function harnessOf(data: ProfileConfigResponse): HarnessId | null {
  const parsed = harnessIdSchema.safeParse(data.doc?.yaml.harness);
  return parsed.success ? parsed.data : null;
}

/** profile.yaml's limits (shared `profileYamlShape`): the counter shows from 160 characters (spec §13.5). */
const DISPLAY_NAME_MAX = 80;
const DESCRIPTION_MAX = 200;
const COUNTER_FROM = 160;

export const PROFILE_IDENTITY_COPY = {
  title: "Profile",
  displayName: "Display name",
  description: "Description",
} as const;

/** The profile.yaml fields the profile form renders that own their issues (the Browser setting); the rest of its
 *  profile.yaml issues (credential, projects, spawning, unknown keys) show in the issues block. */
const PROFILE_FIELDS: ReadonlySet<ConfigField> = new Set([
  "browserEnabled",
  "proxyServer",
  "proxyUsername",
  "proxyPassword",
  "dockerEnabled",
]);

/**
 * A profile's Configuration form (spec §13.5): the same sections as an agent's Configure in profile mode, under the
 * profile's identity. Run settings read "Claude Code default" for an unset model and effort; there's no credential, projects, persona
 * (AGENTS.md is its own tab) or spawning. The profile's own `skills/` folders are its bundled skills, and its Browser
 * setting is copied into each agent made from it.
 */
export function ProfileConfigForm({
  name,
  harness,
  ...props
}: ConfigFormProps & { name: string; harness: HarnessId | null }) {
  return (
    <ConfigFormShell {...props} scopeRef={{ kind: "profile", name }} profileFields={PROFILE_FIELDS}>
      <IdentitySection name={name} />
      <ProfileRunSettingsSection />
      <KitsSection />
      <EnvironmentSection />
      <McpSection />
      <SkillsSection />
      <BrowserSection />
      <DockerSection />
      <PermissionsSection harness={harness} />
    </ConfigFormShell>
  );
}

/** The display name (empty falls back to the folder name), the permanent folder line, then the description. */
function IdentitySection({ name }: { name: string }) {
  return (
    <Section title={PROFILE_IDENTITY_COPY.title}>
      <DisplayNameField name={name} />
      <DescriptionField />
    </Section>
  );
}

function DisplayNameField({ name }: { name: string }) {
  const { scope, own, set } = useScalar("displayName");
  const note = useFieldNote("displayName");
  const r = readString(own);
  if (!r.ok) return <WrongType field="displayName" label={PROFILE_IDENTITY_COPY.displayName} />;
  const folderId = "profile-folder-name";
  return (
    <FieldShell
      name="displayName"
      label={PROFILE_IDENTITY_COPY.displayName}
      error={note.error}
      warning={note.warning}
      describedBy={folderId}
      below={<PermanentName id={folderId} name={name} />}
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          value={r.value ?? ""}
          // Unset, the display name is the folder name.
          placeholder={name}
          maxLength={DISPLAY_NAME_MAX}
          autoComplete="off"
          readOnly={scope.meta.readOnly}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => set(e.target.value.trim() === "" ? undefined : e.target.value)}
        />
      )}
    </FieldShell>
  );
}

/**
 * The required one-line description, checked when it is left (`Add a one-line description.` / `200 characters at
 * most.` / `One line only.`). An input can't hold a line break, so a pasted one is kept in the draft as typed and
 * refused on blur instead of being silently joined.
 */
function DescriptionField() {
  const { scope, own, set } = useScalar("description");
  const note = useFieldNote("description");
  const counterId = "field-description-counter";
  const r = readString(own);
  if (!r.ok) return <WrongType field="description" label={PROFILE_IDENTITY_COPY.description} />;
  const { fieldErrors, readOnly } = scope.meta;
  const value = r.value ?? "";
  const counted = value.length >= COUNTER_FROM;
  const change = (next: string) => {
    fieldErrors.change("description");
    set(next);
  };
  function onPaste(e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData("text");
    if (readOnly || !/[\r\n]/.test(text)) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? start;
    change(value.slice(0, start) + text + value.slice(end));
  }
  return (
    <FieldShell
      name="description"
      label={PROFILE_IDENTITY_COPY.description}
      error={note.error}
      warning={note.warning}
      describedBy={counted ? counterId : undefined}
      below={
        counted ? (
          <p
            id={counterId}
            className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground tabular-nums"
          >
            {value.length}/{DESCRIPTION_MAX}
          </p>
        ) : null
      }
    >
      {({ id, describedBy, invalid }) => (
        <Input
          id={id}
          value={value}
          autoComplete="off"
          readOnly={readOnly}
          aria-required="true"
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onChange={(e) => {
            // The input shows a kept line break stripped: the change event a blur sends with only that is no edit.
            const stripped = value.replace(/[\r\n]/g, "");
            if (
              e.nativeEvent.type === "change" &&
              stripped !== value &&
              e.target.value === stripped
            )
              return;
            change(e.target.value);
          }}
          onPaste={onPaste}
          onBlur={(e) => fieldErrors.blur("description", e)}
        />
      )}
    </FieldShell>
  );
}

/** Where "Show in file" goes for a doc path with no file of its own: the part's file. */
const FILE_OF_PART: Record<string, ProfileFile> = {
  yaml: "profile.yaml",
  settings: "settings.json",
  mcp: "mcp.json",
  codex: "codex.toml",
};

/**
 * The profile editor's Configuration tab (spec §13.5): `ProfileConfigForm` over the editor-owned draft
 * (`useProfileConfigDraft`), the locks of R2 (one draft per file), and the page footer. Memoized: a keystroke in a
 * file tab doesn't re-render it (the draft keeps its identity while nothing it holds changes).
 */
export const ProfileConfigTab = memo(function ProfileConfigTab({
  name,
  data,
  loadError,
  onRetry,
  draft,
  lockedBy,
  onJump,
  onFilesChanged,
  active,
}: {
  /** The profile's permanent folder name. */
  name: string;
  data: ProfileConfigResponse | undefined;
  loadError: boolean;
  onRetry(): void;
  draft: ProfileConfigDraft;
  /** The config file whose tab holds unsaved edits: the form is read-only until it is saved or discarded. */
  lockedBy: ProfileFile | undefined;
  onJump(file: ProfileIssue["file"], line: number): void;
  /** The files on disk changed under the file tabs (a save or a reload here): they read them again. */
  onFilesChanged(): Promise<void>;
  /** The tab shows: its save bar shows and takes ⌘S only then. */
  active: boolean;
}) {
  const { state, actions, meta } = draft;
  const { outcome, outcomeKey, setOutcome } = usePageOutcome();
  // Saving a Codex profile on a runner that isn't sandboxed needs the human's acknowledgement (spec §17.1a, the
  // profile editor's variant).
  const risk = useSandboxRiskState();
  const qc = useQueryClient();
  const harnesses = useQuery(harnessesQueryOptions);
  // Discard and Reload remount the form, so an MCP dialog's kept draft doesn't bring dropped edits back on Apply.
  const [formEpoch, setFormEpoch] = useState(0);
  const saveId = useId();
  const column = useRef<HTMLDivElement>(null);
  const dirty = state.dirty.size > 0;
  const reorder = useReorderLine(state.files["agent.yaml"], state.capabilities);

  // Every edit ends a "Saved." or "Discarded.".
  const formActions = useMemo(
    (): ProfileConfigDraft["actions"] => ({
      ...actions,
      setFile: (f, next) => {
        setOutcome(clearTransient);
        actions.setFile(f, next);
      },
      setYaml: (update) => {
        setOutcome(clearTransient);
        actions.setYaml(update);
      },
    }),
    [actions, setOutcome],
  );
  const onShowRaw = useCallback(
    (at: RawTarget) => {
      const file =
        at.file && at.file !== "agent.yaml" ? at.file : FILE_OF_PART[at.path?.split(".")[0] ?? ""];
      if (file) onJump(file, at.line ?? 1);
    },
    [onJump],
  );

  if (!data)
    return loadError ? (
      <ErrorLine text={CONFIG_PAGE_MSG.couldntLoad} onRetry={onRetry} />
    ) : (
      <Skeleton className="h-40" />
    );

  const valid = data.doc !== null;

  function onDiscard() {
    setFormEpoch((n) => n + 1);
    risk.reset();
    // Only an MCP editor open, nothing edited: close it (the remount), with no "Discarded.".
    if (!dirty) return;
    actions.discard();
    setOutcome({ kind: "discarded", text: CONFIG_PAGE_MSG.discarded });
  }

  async function onSave() {
    if (meta.saving || lockedBy || !valid || !dirty) return;
    setOutcome(NO_PAGE_OUTCOME);
    // The harness's `localRisk` is the server's: a save is not judged until the list is in (an unloaded list reads as no
    // risk). A list that can't be had leaves the judgement to the server, which refuses an unacknowledged switch.
    const list =
      harnesses.data ?? (await qc.fetchQuery(harnessesQueryOptions).catch(() => undefined));
    const localRisk = list?.find((h) => h.id === (data ? harnessOf(data) : null))?.localRisk;
    const runnerData = await qc.fetchQuery(runnersQueryOptions).catch(() => undefined);
    const runners = runnerData?.runners;
    const needsAck = runnerNeedsAck(
      localRisk,
      runnerNamed(
        runners,
        runnerIn(state.saved?.["agent.yaml"]),
        undefined,
        runnerData?.defaultRunner,
      ),
      runnerNamed(
        runners,
        runnerIn(state.files["agent.yaml"]),
        undefined,
        runnerData?.defaultRunner,
      ),
    );
    if (needsAck && !risk.checked) {
      risk.refuse();
      return setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.hasErrors });
    }
    let saved: boolean;
    try {
      saved =
        (await actions.save(
          needsAck && localRisk ? { acknowledgedRisk: localRisk } : undefined,
        )) !== null;
      if (saved) risk.reset();
    } catch {
      return setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntSave });
    }
    // Not saved: refused (the issues land on their fields) or stale (the stale line shows, from `meta`).
    setOutcome(
      saved
        ? { kind: "saved", text: CONFIG_PAGE_MSG.saved }
        : { kind: "error", text: CONFIG_PAGE_MSG.hasErrors },
    );
    // The save stands even if the file tabs can't re-read the files now: a later file save's conflict line recovers.
    if (saved) await onFilesChanged().catch(() => {});
  }

  /** The stale line's Reload: the files as they are now, my edits dropped (nothing is merged). */
  async function onReload() {
    try {
      await actions.reload();
    } catch {
      return setOutcome({ kind: "error", text: CONFIG_PAGE_MSG.couldntReload });
    }
    risk.reset();
    setFormEpoch((n) => n + 1);
    setOutcome(NO_PAGE_OUTCOME);
    document.getElementById(saveId)?.focus();
    // The file tabs catch up when they can.
    await onFilesChanged().catch(() => {});
  }

  const barOutcome = toBarOutcome(outcome, {
    stale: meta.stale,
    onReload: () => void onReload(),
  });

  return (
    <div
      ref={column}
      // The save bar hands focus back here when it leaves holding it.
      tabIndex={-1}
      className="grid max-w-[44rem] min-w-0 grid-cols-[minmax(0,1fr)] gap-8 outline-none" // ui-contract:allow programmatic focus target, not interactive
    >
      {lockedBy || !valid ? (
        <div className="grid gap-3 text-sm leading-5">
          {!valid ? <p>{PROFILE_TAB_COPY.broken}</p> : null}
          {lockedBy ? (
            <div className="grid justify-items-start gap-2">
              <p>{fileHasEdits(lockedBy)}</p>
              <Button type="button" variant="ghost" size="xs" onClick={() => onJump(lockedBy, 1)}>
                {openFileLabel(lockedBy)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      <SandboxRiskContext value={risk}>
        <ProfileConfigForm
          key={formEpoch}
          name={name}
          harness={harnessOf(data)}
          state={state}
          actions={formActions}
          meta={meta}
          readOnly={!valid || lockedBy !== undefined}
          onShowRaw={onShowRaw}
        />
      </SandboxRiskContext>
      <SaveBar
        active={active}
        dirty={dirty}
        saving={meta.saving}
        consequence={dirty ? reorder : undefined}
        outcome={barOutcome}
        outcomeKey={outcomeKey}
        canSave={dirty && valid && !lockedBy}
        onSave={() => void onSave()}
        onDiscard={onDiscard}
        returnFocus={column}
        width="max-w-[44rem]"
        saveId={saveId}
      />
    </div>
  );
});
