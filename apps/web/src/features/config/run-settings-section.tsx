import {
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  type RunnerListItem,
  type RunnerView,
  runnerLabel,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useState } from "react";
import { flushSync } from "react-dom";
import { FieldNote } from "@/components/field-note";
import { FieldShell } from "@/components/field-shell";
import { MiddleTruncate } from "@/components/middle-truncate";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StaticValue } from "@/features/agents/identity";
import {
  FullAccessBadge,
  SandboxRiskBlock,
  sandboxRiskCopy,
  sshIdentityOf,
  unsandboxed,
} from "@/features/agents/sandbox-risk";
import { runnersQueryOptions } from "@/features/runners/api";
import { RUNNER_COPY } from "@/features/runners/messages";
import { RunnerField, runnerItemLabel, runnerOptions } from "@/features/runners/runner-field";
import { SpawnedRunnerLine } from "@/features/runners/runner-select";
import {
  credentialsQueryOptions,
  harnessesQueryOptions,
  harnessModelsQueryOptions,
  teamSettingsQueryOptions,
} from "@/features/settings/api";
import { usePickableCredentials } from "@/features/settings/pickable-credentials";
import { useChiefLock } from "./chief-lock";
import { EffortField } from "./effort-field";
import { FIELD_PATHS } from "./fields";
import { RUN_SETTINGS_COPY } from "./messages";
import { ModelField } from "./model-field";
import { NumberField } from "./number-field";
import {
  runnerNamed,
  runnerNeedsAck,
  type SandboxRisk,
  useSandboxRiskContext,
  useSandboxRiskState,
} from "./sandbox-risk-state";
import { ReadOnlyScope, useConfigScope, useFieldNote } from "./scope";
import { Section, WrongType } from "./section";
import { isRec, readString } from "./tolerant";
import { useScalar } from "./use-scalar";

/** A profile has no credential (spec §13.5): the agent created from it picks its own. */
type Row = "model" | "effort" | "credential" | "image" | "warmWindowMinutes";
/** The rows in the spec's order (§13.3); Runner follows them. */
const ROWS: readonly Row[] = ["model", "effort", "credential", "image", "warmWindowMinutes"];
const PROFILE_ROWS = ROWS.filter((k) => k !== "credential");

/**
 * How a harness words its unset model and effort (spec §13.6, §17.1). Each harness offers its own model list, with
 * its default's label in the unset item.
 */
const HARNESS_MODELS: Record<HarnessId, { unset: string; unsetEffort: string }> = {
  antigravity: {
    unset: RUN_SETTINGS_COPY.agyDefault,
    unsetEffort: RUN_SETTINGS_COPY.modelDefault,
  },
  claude: { unset: RUN_SETTINGS_COPY.claudeDefault, unsetEffort: RUN_SETTINGS_COPY.claudeDefault },
  codex: { unset: RUN_SETTINGS_COPY.codexDefault, unsetEffort: RUN_SETTINGS_COPY.modelDefault },
};

/**
 * The model and effort rows' labels and options for a harness. A slow or failed list reads as no list: the harness's
 * default label, no spinner, nothing shifts when it lands.
 */
export function useModelRows(
  harness: HarnessId | null,
  model: string | undefined,
  credential?: string,
) {
  const query = useQuery({
    ...harnessModelsQueryOptions(harness ?? "claude", credential),
    enabled: Boolean(harness),
  });
  if (!harness)
    return {
      unsetModel: RUN_SETTINGS_COPY.claudeDefault,
      unsetEffort: RUN_SETTINGS_COPY.claudeDefault,
    };
  const meta = HARNESS_MODELS[harness];
  const models = query.data ?? [];
  // The list is on its way: a model that is set may well be in it, so nothing reads it as custom yet.
  const pending = query.isPending;
  const def = models.find((m) => m.default);
  const chosen = model === undefined ? def : models.find((m) => m.id === model);
  return {
    models,
    pending,
    credential,
    efforts: chosen?.efforts ?? def?.efforts ?? HARNESSES[harness].efforts,
    unsetModel: def ? `${meta.unset} (${def.id})` : meta.unset,
    unsetEffort: meta.unsetEffort,
  };
}

const WARM_LABEL = "Warm window";
const OVERRIDE_ID = "run-setting-override-warmWindowMinutes";
const WARM_KEY = FIELD_PATHS.warmWindow[1] as string;

/**
 * Run settings (spec §13.3): Model, Effort, Credential and Image are the agent's own, set in agent.yaml (empty removes
 * the key; the placeholder says what applies). Only the warm window inherits the team's setting: its value with
 * "Team setting" linked to Settings and a ghost Override, or "Set here" with its editor and "Use default", which
 * removes the key. Runner is the agent's own: a human changes it with "Change" (spec §7.1a); read-only for a spawned
 * agent, which runs on its spawner's runner. Image shows while the runner takes one.
 */
export function RunSettingsSection({ harness }: { harness: HarnessId | null }) {
  return (
    <RunSettings
      rows={ROWS}
      harness={harness}
      file="agent.yaml"
      fixYaml={RUN_SETTINGS_COPY.fixYaml}
    />
  );
}

/** A profile's Run settings (spec §13.5): the same rows over profile.yaml, without the credential. */
export function ProfileRunSettingsSection() {
  const { yaml } = useConfigScope().state.doc;
  const parsed = harnessIdSchema.safeParse(isRec(yaml) ? yaml.harness : undefined);
  return (
    <RunSettings
      rows={PROFILE_ROWS}
      harness={parsed.success ? parsed.data : null}
      file="profile.yaml"
      fixYaml={RUN_SETTINGS_COPY.fixProfileYaml}
    />
  );
}

function RunSettings({
  rows,
  harness,
  file,
  fixYaml,
}: {
  rows: readonly Row[];
  /** The agent's harness; null when it can't be known (an agent.yaml that doesn't parse): shown as Unknown, never guessed. */
  harness: HarnessId | null;
  /** The file the harness is read from: named in the note when it can't be read. */
  file: "agent.yaml" | "profile.yaml";
  /** What the rows say when the yaml file doesn't parse: the file tab to fix it in. */
  fixYaml: string;
}) {
  const s = useConfigScope();
  const teamSettings = useQuery(teamSettingsQueryOptions).data;
  // Override of the warm window: the editor shows with nothing written until a number is typed.
  const [warmOpened, setWarmOpened] = useState(false);
  const { yaml } = s.state.doc;
  const { effective } = s.state;
  const { update } = s.actions;
  const { readOnly, fieldErrors } = s.meta;
  // agent.yaml that doesn't parse (a hand edit): nothing to write into, so the rows show what applies, no actions.
  const readable = isRec(yaml);
  // The page's acknowledgement of a switch to a runner that isn't sandboxed (a harness with a `localRisk`); a form on its
  // own keeps its own.
  const ownRisk = useSandboxRiskState();
  const risk = useSandboxRiskContext() ?? ownRisk;
  const runnerList = useQuery(runnersQueryOptions).data;
  const harnessMeta = useQuery(harnessesQueryOptions).data?.find((h) => h.id === harness);
  const [announce, setAnnounce] = useState("");
  const modelRows = useModelRows(
    harness,
    readable && typeof yaml.model === "string" ? yaml.model : undefined,
    readable && typeof yaml.credential === "string" && yaml.credential
      ? yaml.credential
      : undefined,
  );

  // The team's warm window follows the draft; `effective` stands in while the settings haven't loaded.
  const inheritedWarm = teamSettings
    ? teamSettings.warmWindowMinutes
    : effective?.sources.warmWindowMinutes === "default"
      ? effective.values.warmWindowMinutes
      : undefined;
  const warmSet = readable && (yaml[WARM_KEY] !== undefined || warmOpened);

  function overrideWarm() {
    flushSync(() => {
      if (inheritedWarm !== undefined) update(FIELD_PATHS.warmWindow, () => inheritedWarm);
      else setWarmOpened(true);
    });
    document.getElementById("field-warmWindow")?.focus();
  }

  function inheritWarm() {
    fieldErrors.change("warmWindow");
    flushSync(() => {
      update(FIELD_PATHS.warmWindow, () => undefined);
      setWarmOpened(false);
    });
    document.getElementById(OVERRIDE_ID)?.focus();
  }

  // The runner the draft names (a profile may name none: its agents get the team's default), and as saved. Its
  // capabilities come from the runner list, else from the payload's runner for the agent's own.
  const runnerName =
    (readable && typeof yaml.runner === "string" ? yaml.runner : undefined) ??
    (readable ? undefined : effective?.values.runner.name);
  const savedName =
    typeof s.state.savedYaml?.runner === "string" ? s.state.savedYaml.runner : undefined;
  const named = (name: string | undefined) =>
    runnerNamed(runnerList?.runners, name, effective?.values.runner, runnerList?.defaultRunner);
  const runner = named(runnerName);
  const savedRunner = named(savedName);
  // A Chief of Staff's runner, image and warm window are built in (CoS spec §3.4); its owner may still move it to a
  // sandboxed runner, the one runner change the server takes for it.
  const chief = useChiefLock();
  const offered = runnerOptions(runnerList?.runners ?? [], savedName).filter(
    (r) => !chief || r.capabilities.sandboxed || r.name === savedName,
  );
  // A profile's field also offers "Team default", so even one runner is a choice there.
  const runnerEditable =
    readable &&
    !readOnly &&
    (!chief || chief.owner) &&
    offered.length > (file === "profile.yaml" ? 0 : 1);
  const builtInRow = (k: Row) => chief !== null && (k === "image" || k === "warmWindowMinutes");
  const needsAck = runnerNeedsAck(harnessMeta?.localRisk, savedRunner, runner);

  /**
   * A human's runner change (spec §7.1a). Bypass needs a sandboxed runner, so a switch to one that isn't takes it back
   * to Auto. Choosing a sandboxed runner puts the acknowledgement back (choosing one that isn't again asks again); a
   * switch that needs it is announced.
   */
  function chooseRunner(name: string) {
    const next = named(name);
    update(FIELD_PATHS.runner, () => name);
    if (unsandboxed(next) && readable && yaml.permission_mode === "bypass")
      update(FIELD_PATHS.permissionMode, () => "auto");
    if (!unsandboxed(next)) {
      risk.reset();
      setAnnounce("");
    } else if (runnerNeedsAck(harnessMeta?.localRisk, savedRunner, next))
      setAnnounce(sandboxRiskCopy(sshIdentityOf(next)).announce);
  }

  /** A profile's unset option: the profile names no runner and its agents get the team's default. */
  function chooseTeamDefault() {
    update(FIELD_PATHS.runner, () => undefined);
    risk.reset();
    setAnnounce("");
  }

  // A runner that takes no image hides the row, unless the file still names one (so it can be removed).
  const hideImage = runner?.capabilities.image === false && !(readable && yaml.image !== undefined);
  const shownRows = rows.filter((k) => k !== "image" || !hideImage);

  function renderRow(k: Row) {
    const row = renderEditableRow(k, readOnly || builtInRow(k));
    return builtInRow(k) ? <ReadOnlyScope>{row}</ReadOnlyScope> : row;
  }

  function renderEditableRow(k: Row, readOnly: boolean) {
    // The harness can't be read, so what its model and effort default to isn't known either: never guessed.
    if (harness === null && (k === "model" || k === "effort"))
      return <UnknownRow name={k} label={k === "model" ? "Model" : "Effort"} />;
    switch (k) {
      case "model":
        return (
          <ModelField
            unsetLabel={modelRows.unsetModel}
            models={modelRows.models}
            pending={modelRows.pending}
            {...(harness === "antigravity" && modelRows.credential
              ? { credential: modelRows.credential }
              : {})}
          />
        );
      case "effort":
        return (
          <EffortField
            unsetLabel={modelRows.unsetEffort}
            {...(modelRows.efforts?.length ? { efforts: modelRows.efforts } : {})}
          />
        );
      case "credential":
        return <CredentialField harness={harness} />;
      case "image":
        return (
          // What this scope would run with the field empty: an agent's resolved image, else the server's default (a
          // profile has no effective config); nothing until either is known, never prose drawn as a reference.
          <ImageField placeholder={effective?.values.image ?? s.state.host?.defaultImage} />
        );
      default:
        return warmSet ? (
          <NumberField
            field="warmWindow"
            label={WARM_LABEL}
            help={RUN_SETTINGS_COPY.minutes}
            unit={RUN_SETTINGS_COPY.minutes}
            fallback={inheritedWarm}
            action={readOnly ? undefined : <SetHere onUseDefault={inheritWarm} />}
            onClear={() => setWarmOpened(true)}
          />
        ) : (
          <InheritedWarmRow
            value={inheritedWarm}
            onOverride={readable && !readOnly ? overrideWarm : undefined}
          />
        );
    }
  }

  return (
    <Section id="run-settings" title={RUN_SETTINGS_COPY.title}>
      <div data-run-setting="harness" className="grid gap-0.5">
        <ReadOnlyLine label="Harness">
          {harness === null ? RUN_SETTINGS_COPY.unknownHarness : HARNESSES[harness].label}
        </ReadOnlyLine>
        {harness === null ? (
          <UnreadableHarnessNote file={file} />
        ) : (
          <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
            {RUN_SETTINGS_COPY.fixed}
          </p>
        )}
      </div>
      <div data-run-setting="runner">
        {/* The row's own FieldNote is the one reserved note line (18px; an error shows there): no second blank slot. */}
        <RunnerRow
          name={runnerName}
          runner={runner}
          options={offered}
          teamDefault={runnerList?.defaultRunner}
          editable={runnerEditable}
          builtIn={chief !== null}
          onChange={chooseRunner}
          onUnset={chooseTeamDefault}
          riskLabel={harnessMeta?.localRisk ? harnessMeta.label : undefined}
          askRisk={needsAck}
          risk={risk}
          forProfile={file === "profile.yaml"}
          announce={announce}
        />
      </div>
      {shownRows.map((k) => (
        <div key={k} data-run-setting={k}>
          {renderRow(k)}
        </div>
      ))}
      {readable ? null : <p className="text-[0.8125rem] text-muted-foreground">{fixYaml}</p>}
    </Section>
  );
}

/** A row whose value can't be known (agent.yaml unreadable): a disabled select reading a muted Unknown, as Credential does. */
function UnknownRow({ name, label }: { name: string; label: string }) {
  return (
    <FieldShell name={name} label={label}>
      {({ id, describedBy }) => (
        <Select disabled>
          <SelectTrigger id={id} aria-describedby={describedBy}>
            <SelectValue placeholder={RUN_SETTINGS_COPY.unknownHarness} />
          </SelectTrigger>
          <SelectContent />
        </Select>
      )}
    </FieldShell>
  );
}

/** The Harness row's note when the file can't be read: the alert and the words, the file name a link to its tab. */
function UnreadableHarnessNote({ file }: { file: "agent.yaml" | "profile.yaml" }) {
  const { onShowRaw } = useConfigScope().meta;
  const [before, after] = RUN_SETTINGS_COPY.unreadableHarness.split("{file}");
  return (
    <p className="flex items-start gap-1.5 text-[0.8125rem] leading-[1.125rem] text-destructive">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0">
        {before}
        {onShowRaw ? (
          <button
            type="button"
            className="rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => onShowRaw({ file })}
          >
            {file}
          </button>
        ) : (
          file
        )}
        {after}
      </span>
    </p>
  );
}

function InheritedWarmRow({
  value,
  onOverride,
}: {
  value: number | undefined;
  onOverride?: () => void;
}) {
  return (
    <FieldShell
      name="run-warmWindowMinutes"
      label={WARM_LABEL}
      plainLabel
      action={
        onOverride ? (
          <Button
            id={OVERRIDE_ID}
            type="button"
            variant="ghost"
            size="xs"
            aria-label={`${RUN_SETTINGS_COPY.override} warm window`}
            onClick={onOverride}
          >
            {RUN_SETTINGS_COPY.override}
          </Button>
        ) : undefined
      }
    >
      {() => (
        <p className="flex flex-wrap items-baseline gap-x-3 text-sm leading-5 [overflow-wrap:anywhere]">
          <span>{value === undefined ? "" : `${value} ${RUN_SETTINGS_COPY.minutes}`}</span>
          <Link
            to="/settings/team"
            className="text-[0.8125rem] text-muted-foreground underline-offset-4 hover:underline"
          >
            {RUN_SETTINGS_COPY.teamSetting}
          </Link>
        </p>
      )}
    </FieldShell>
  );
}

/** The warm window's label-row action when set: "Set here" and a ghost "Use default". */
function SetHere({ onUseDefault }: { onUseDefault: () => void }) {
  return (
    <span className="flex items-center gap-2">
      <span className="text-[0.8125rem] text-muted-foreground">{RUN_SETTINGS_COPY.setHere}</span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`${RUN_SETTINGS_COPY.useDefault} warm window`}
        onClick={onUseDefault}
      >
        {RUN_SETTINGS_COPY.useDefault}
      </Button>
    </span>
  );
}

/**
 * The agent's own credential: one of the team's credentials for its harness (a name it holds that no longer exists,
 * or is for another harness, stays shown; the server refuses saving it). An unknown harness offers none.
 */
function CredentialField({ harness }: { harness: HarnessId | null }) {
  const { scope, own, set } = useScalar("credential");
  const { effective, doc } = useConfigScope().state;
  const note = useFieldNote("credential");
  // Another person's Google sign-in is never offered (spec §16 M3).
  const pickable = usePickableCredentials();
  const names =
    useQuery({ ...credentialsQueryOptions, select: pickable })
      .data?.filter((c) => c.harness === harness)
      .map((c) => c.name) ?? [];
  const r = readString(own);
  if (!r.ok) return <WrongType field="credential" label="Credential" />;
  const value = r.value ?? "";
  // A spawned agent has no credential of its own (agent.yaml has none): the one shown is its spawner's.
  const shown = effective?.values.credential || value;
  if (scope.meta.asText)
    return (
      <StaticValue
        label="Credential"
        name="credential"
        mono={shown !== ""}
        muted={shown === ""}
        error={note.error}
        warning={note.warning}
      >
        {shown || RUN_SETTINGS_COPY.none}
      </StaticValue>
    );
  const options = value && !names.includes(value) ? [value, ...names] : names;
  return (
    <FieldShell
      name="credential"
      label="Credential"
      error={note.error}
      warning={note.warning}
      help={RUN_SETTINGS_COPY.credentialNote}
    >
      {({ id, describedBy, invalid }) => (
        <Select value={value} onValueChange={(v) => set(v)} disabled={scope.meta.readOnly}>
          <SelectTrigger
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            className="font-mono"
          >
            <SelectValue
              placeholder={
                isRec(doc.yaml)
                  ? RUN_SETTINGS_COPY.credentialPlaceholder
                  : RUN_SETTINGS_COPY.unknownHarness
              }
            />
          </SelectTrigger>
          <SelectContent>
            {options.map((n) => (
              <SelectItem key={n} value={n} className="font-mono">
                {n}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </FieldShell>
  );
}

/** The agent's own image: a Docker reference, checked when the field is left. Empty removes the key. */
function ImageField({ placeholder }: { placeholder: string | undefined }) {
  const { scope, own, set } = useScalar("image");
  const note = useFieldNote("image");
  const r = readString(own);
  if (!r.ok) return <WrongType field="image" label="Image" />;
  const { fieldErrors, readOnly } = scope.meta;
  if (scope.meta.asText)
    return (
      <StaticValue
        label="Image"
        name="image"
        mono={r.value !== undefined}
        muted={r.value === undefined}
        error={note.error}
        warning={note.warning}
      >
        {r.value ?? RUN_SETTINGS_COPY.none}
      </StaticValue>
    );
  return (
    <FieldShell
      name="image"
      label="Image"
      error={note.error}
      warning={note.warning}
      help={RUN_SETTINGS_COPY.imageNote}
    >
      {({ id, describedBy, invalid }) => (
        // An empty field shows what this scope would run. A native placeholder can only cut its end, so it stays for
        // assistive tech but is drawn transparent, and the reference shows middle-truncated over it, full in the tooltip.
        <div className="relative min-w-0">
          <Input
            id={id}
            value={r.value ?? ""}
            placeholder={placeholder}
            title={r.value === undefined ? placeholder : undefined}
            readOnly={readOnly}
            autoComplete="off"
            spellCheck={false}
            className="font-mono placeholder:text-transparent"
            aria-describedby={describedBy}
            aria-invalid={invalid || undefined}
            onChange={(e) => {
              fieldErrors.change("image");
              set(e.target.value === "" ? undefined : e.target.value);
            }}
            onBlur={(e) => fieldErrors.blur("image", e)}
          />
          {r.value === undefined && placeholder !== undefined && (
            <span
              aria-hidden="true"
              data-image-placeholder=""
              className="pointer-events-none absolute inset-y-0 inset-x-[calc(0.625rem+1px)] flex items-center font-mono text-sm text-muted-foreground pointer-coarse:text-base forced-colors:hidden"
            >
              <MiddleTruncate text={placeholder} keepEnd />
            </span>
          )}
        </div>
      )}
    </FieldShell>
  );
}

/**
 * The Runner row: the agent's runner, with a ghost "Change" for a human that opens the runner field (the runners that
 * can be used, and the agent's own even when it can't). The change is saved with the rest: the footer says the agent
 * restarts when idle, on the same session. A spawned agent's is a line with the note that it runs on its spawner's.
 *
 * A harness with a local risk (spec §17.1a): a saved runner that isn't sandboxed reads with the "Host · full access"
 * badge and its note; a pending switch to one from a sandboxed runner opens the risk block under the control, validated
 * by Save in this row's note line. The block is derived from the saved and pending runners: a sandboxed runner or
 * Discard removes it, with no effect.
 */
function RunnerRow({
  name,
  runner,
  options,
  teamDefault,
  editable,
  onChange,
  onUnset,
  riskLabel,
  askRisk,
  risk,
  forProfile,
  announce,
  builtIn = false,
}: {
  /** The runner the draft names; undefined when it names none (a profile: its agents get the team's default). */
  name: string | undefined;
  /** That runner as the server has it; undefined while unknown. */
  runner: RunnerView | undefined;
  /** What the field offers. */
  options: readonly RunnerListItem[];
  teamDefault: string | undefined;
  editable: boolean;
  /** A Chief of Staff's: a runner that isn't sandboxed always carries the badge. */
  builtIn?: boolean;
  onChange: (name: string) => void;
  /** Picks the unset option (a profile's: its agents get the team's default). */
  onUnset: () => void;
  /** The harness's label when running it unsandboxed widens what an agent can touch; undefined otherwise. */
  riskLabel: string | undefined;
  /** The pending runner is a switch to one that isn't sandboxed and needs the acknowledgement. */
  askRisk: boolean;
  risk: SandboxRisk;
  /** The profile editor's wording (a profile's agents, not this agent). */
  forProfile: boolean;
  announce: string;
}) {
  const [open, setOpen] = useState(false);
  const { identity } = useConfigScope();
  const note = useFieldNote("runner");
  // Only a profile's field has the unset option (design D5), with the note about spawned agents.
  const unset =
    forProfile && teamDefault ? { label: runnerLabel(teamDefault), select: onUnset } : undefined;
  const spawned = identity?.spawned === true;
  const text = runner
    ? runnerItemLabel(runner)
    : name !== undefined
      ? runnerLabel(name)
      : RUN_SETTINGS_COPY.teamDefault(runnerLabel(teamDefault ?? ""));
  const ssh = sshIdentityOf(runner);
  const copy = sandboxRiskCopy(ssh);
  const refused = askRisk && risk.refused && !risk.checked ? copy.error : undefined;
  const error = refused ?? note.error;
  // A Chief of Staff on a runner that isn't sandboxed always carries the badge, whatever its harness, as onboarding
  // showed it (step-meet).
  const standing = unsandboxed(runner) && (riskLabel !== undefined || builtIn);
  // A spawned agent's runner is its spawner's: a line and its note, never a control.
  if (spawned && !askRisk)
    return (
      <SpawnedRunnerLine label={text} noteId="field-runner">
        {standing ? <FullAccessBadge /> : null}
      </SpawnedRunnerLine>
    );
  // A switch that needs the acknowledgement (here or from the raw tab) always shows its block.
  if (!open && !askRisk)
    return (
      <div data-field="" className="grid min-w-0 gap-1.5">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3">
            <ReadOnlyLine label={RUNNER_COPY.label}>{text}</ReadOnlyLine>
            {standing ? <FullAccessBadge /> : null}
          </div>
          {editable && !spawned && (
            <Button
              id="run-setting-change-runner"
              type="button"
              variant="ghost"
              size="xs"
              aria-label={`${RUN_SETTINGS_COPY.change} runner`}
              onClick={() => setOpen(true)}
            >
              {RUN_SETTINGS_COPY.change}
            </Button>
          )}
        </div>
        <FieldNote
          id="field-runner"
          error={error}
          help={
            standing
              ? runner?.sshUser
                ? RUN_SETTINGS_COPY.runsOn(runner.label, runner.sshUser)
                : RUN_SETTINGS_COPY.runsLocally
              : unset
                ? RUNNER_COPY.specNote
                : undefined
          }
        />
      </div>
    );
  return (
    <FieldShell
      name="runner"
      label={RUNNER_COPY.label}
      plainLabel
      error={error}
      {...(unset ? { help: RUNNER_COPY.specNote } : {})}
    >
      {({ id, describedBy, invalid }) => (
        <>
          <RunnerField
            id={id}
            options={options}
            value={name}
            onChange={onChange}
            describedBy={describedBy}
            invalid={invalid}
            handle={identity?.saved.handle}
            teamDefault={unset}
          />
          {askRisk ? (
            <SandboxRiskBlock
              label={riskLabel ?? ""}
              ssh={ssh}
              variant={forProfile ? "profile" : "agent"}
              checked={risk.checked}
              onChange={risk.setChecked}
              invalid={Boolean(refused)}
              describedBy={refused ? `${id}-error` : undefined}
            />
          ) : null}
          <p role="status" aria-live="polite" className="sr-only">
            {askRisk ? announce : ""}
          </p>
        </>
      )}
    </FieldShell>
  );
}
