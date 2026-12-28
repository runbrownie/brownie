import { useSuspenseQuery } from "@tanstack/react-query";
import { CircleAlert, X } from "lucide-react";
import {
  createContext,
  type FormEvent,
  type ReactNode,
  type RefObject,
  use,
  useMemo,
  useState,
} from "react";
import { FieldNote, noteDescribedBy } from "@/components/field-note";
import { FieldShell } from "@/components/field-shell";
import { FormField } from "@/components/form-field";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { AddressLine } from "@/features/agents/address-line";
import { DescriptionField, DisplayNameField, ManagerField } from "@/features/agents/identity";
import { MissingSecretLine, ProfileField, ProfileSummary } from "@/features/agents/profile-field";
import { SandboxRiskBlock, unsandboxed, useFullAccess } from "@/features/agents/sandbox-risk";
import type { CreateAgentState } from "@/features/agents/use-create-agent-state";
import { effortLabel } from "@/features/config/effort-field";
import { KitPicker } from "@/features/config/kits-section";
import { KITS_COPY } from "@/features/config/messages";
import { RefusalNote, refusalOf, SpawnPicker, validOf } from "@/features/config/spawning-section";
import { HarnessPicker } from "@/features/harnesses/harness-picker";
import { profilesQueryOptions } from "@/features/profiles/api";
import { ProjectsField } from "@/features/projects/projects-field";
import { RUNNER_COPY } from "@/features/runners/messages";
import { RunnerField } from "@/features/runners/runner-field";
import { GOOGLE_SIGN_IN_MSG } from "@/features/settings/agy-sign-in/google-sign-in";
import { credentialsQueryOptions, secretsQueryOptions } from "@/features/settings/api";
import { AddCredentialForm } from "@/features/settings/forms/add-credential-form";
import { AddSecretForm } from "@/features/settings/forms/add-secret-form";
import { withItem, withSecret } from "@/features/sheets/add-to-list";
import { InlineAddTrigger } from "@/features/sheets/inline-add";
import { MoreOptions } from "@/features/sheets/more-options";

const KIND_LABEL = {
  oauth_token: "OAuth token",
  api_key: "API key",
  chatgpt: "ChatGPT account",
  google: "Google account",
} as const;
/** An option's second line: the kind, then any state that matters (spec §17.1). */
const credentialLine = (c: {
  kind: keyof typeof KIND_LABEL;
  rejected: boolean;
  rateLimit: unknown;
}) =>
  [KIND_LABEL[c.kind], c.rejected ? "Rejected" : c.rateLimit ? "Rate limited" : undefined]
    .filter(Boolean)
    .join(" · ");
/** The zero-credential state: its own action, which opens the inline New credential form. */
const ZERO_CREDENTIALS = "Add a credential";
const RUNNER_NOTE = "Only people can change this later, in Configure.";
const IMAGE_HELP = "Leave empty to use the default image.";

const Ctx = createContext<CreateAgentState | null>(null);
function useCreate(): CreateAgentState {
  const s = use(Ctx);
  if (!s) throw new Error("CreateAgentForm parts render inside <CreateAgentForm>");
  return s;
}
const byId = (id: string) => () => document.getElementById(id);

/**
 * The create form as one compound form (composition: explicit parts, no boolean variants): the root owns the <form>
 * and shares the state; `.StartFrom`, `.Harness`, `.ModelEffort`, `.Runner`, `.Credential`, `.Identity`, `.Manager`, `.Projects` and `.More` are the pieces a
 * sheet composes, in order.
 */
function CreateAgentFormRoot({
  state,
  formRef,
  onSubmit,
  children,
}: {
  state: CreateAgentState;
  formRef: RefObject<HTMLFormElement | null>;
  onSubmit(e: FormEvent): void;
  children: ReactNode;
}) {
  return (
    <Ctx.Provider value={state}>
      <form ref={formRef} onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        {children}
      </form>
    </Ctx.Provider>
  );
}

/**
 * The harness: choice cards of the known harnesses (or the read-only line while only one is installed), each with its
 * credential state. A profile that is picked locks it. A polite region carries the switch note until the next edit.
 */
function Harness() {
  const s = useCreate();
  if (!s.harnessOptions)
    // The list is on its way: the line holds its height, so nothing jumps when it lands.
    return (
      <ReadOnlyLine label="Harness">
        <Skeleton
          role="status"
          aria-busy="true"
          aria-label="Loading the harness"
          className="inline-block h-3 w-24 rounded-sm align-middle"
        />
      </ReadOnlyLine>
    );
  return (
    <HarnessPicker
      value={s.harnessId}
      onChange={s.pickHarness}
      options={s.harnessOptions}
      lockedBy={s.lockedBy}
    >
      <p role="status" className="empty:hidden">
        {s.switchNote}
      </p>
    </HarnessPicker>
  );
}

/** Display name (required), then the address it derives: the line reads `Handle @backend-dev · Change`. The sheet focuses the name on open. */
function Identity() {
  const s = useCreate();
  return (
    <>
      <DisplayNameField
        value={s.d.displayName}
        onChange={s.set.displayName}
        onBlur={() => s.blur("displayName")}
        error={s.errors.displayName}
        help={s.fromNote("displayName")}
      />
      <AddressLine
        name={s.d.displayName}
        handle={s.handleInput}
        handleTouched={s.d.handleTouched}
        onHandle={s.set.handle}
        onResume={s.resumeHandle}
        onBlur={() => s.blur("handle")}
        error={s.errors.handle}
        suggestion={s.handleSuggestion}
        className="handle-line"
      />
    </>
  );
}

/** Defaults to you, or to the agent whose menu opened the sheet. Every live principal is a valid manager. */
function Manager() {
  const s = useCreate();
  return (
    <ManagerField
      value={s.d.managerRef}
      onChange={s.set.manager}
      error={s.errors.reportsTo}
      help={s.notes.reportsTo}
    />
  );
}

/** The projects it is added to once created. Nothing is preselected. */
function Projects() {
  const s = useCreate();
  return (
    <ProjectsField
      value={s.d.projects}
      onChange={s.set.projects}
      handle={s.d.handle.trim() || undefined}
      host={unsandboxed(s.runner)}
      error={s.errors.projects}
    />
  );
}

/** Start from: Blank or any profile of any harness; not rendered when no profile exists. The chosen profile's summary, and its missing secrets, sit below. */
function StartFrom() {
  const s = useCreate();
  const profiles = useSuspenseQuery(profilesQueryOptions).data.profiles;
  // A run on a runner that isn't sandboxed, of a harness with a `localRisk`, is marked on its option (spec §17.1a).
  const isFullAccess = useFullAccess();
  const fullAccess = new Set(profiles.filter((p) => isFullAccess(p)).map((p) => p.name));
  const secretForm = s.secretAdd.open && (
    <AddSecretForm
      key={s.secretAdd.round}
      frame="embedded"
      embed={s.secretAdd.embed}
      initialName={s.secretAdd.embed.start.name ?? ""}
      existing={(s.secrets ?? []).map((x) => x.key)}
      onCancel={s.secretAdd.cancel}
      // The warning goes with the secrets cache; Start from is the field it served.
      onDone={(x) =>
        void s.secretAdd.finish(
          secretsQueryOptions.queryKey,
          withSecret(x),
          () => {},
          byId("field-profile"),
        )
      }
    />
  );
  return (
    <ProfileField
      value={s.d.profile ?? ""}
      onChange={s.setProfile}
      profiles={profiles}
      describedBy={s.config ? "profile-summary" : undefined}
      fullAccess={fullAccess}
    >
      {s.config && (
        <ProfileSummary
          config={s.config}
          issues={s.profileIssues}
          missingSecrets={s.missingSecrets}
          addSecret={s.secretAdd}
          secretForm={secretForm}
        />
      )}
    </ProfileField>
  );
}

function Kits() {
  const s = useCreate();
  const [said, setSaid] = useState("");
  const kits = s.d.kits;
  // A server refusal (a kit a local agent carries) is the field's note, as on Configure's Kits.
  const error = s.errors.kits;
  return (
    <div data-field="" className="grid min-w-0 gap-1.5">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <p className="text-[0.8125rem] font-medium">Kits</p>
        <KitPicker
          kits={kits}
          data={s.kits.data?.kits}
          isPending={s.kits.isPending}
          isError={s.kits.isError && !s.kits.data}
          describedBy={noteDescribedBy("field-kits", { error })}
          invalid={Boolean(error)}
          onAdd={(name) => s.set.kits(kits.includes(name) ? kits : [...kits, name])}
          announce={setSaid}
        />
      </div>
      <ol aria-label="Kits" className="grid">
        <li className="flex min-h-9 items-center gap-2">
          <span className="min-w-0 flex-1 font-mono text-[0.8125rem]">default</span>
          <span className="shrink-0 text-[0.8125rem] text-muted-foreground">
            {KITS_COPY.alwaysFirst}
          </span>
        </li>
        {kits.map((name) => (
          <li key={name} data-kit={name} className="flex min-h-9 items-center gap-2">
            <span className="min-w-0 flex-1 font-mono text-[0.8125rem] [overflow-wrap:anywhere]">
              {name}
            </span>
            {s.missingKits.includes(name) ? (
              <>
                <span className="inline-flex shrink-0 items-center gap-1 text-[0.8125rem] text-destructive">
                  <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" />
                  Missing
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  inForm
                  aria-label={`${KITS_COPY.remove} ${name}`}
                  onClick={() => s.set.kits(kits.filter((k) => k !== name))}
                >
                  Remove
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`${KITS_COPY.remove} ${name}`}
                onClick={() => s.set.kits(kits.filter((k) => k !== name))}
              >
                <X aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ol>
      <FieldNote id="field-kits" error={error} />
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  );
}

function Spawning() {
  const s = useCreate();
  const profiles = useSuspenseQuery(profilesQueryOptions);
  const valid = useMemo(
    () => validOf(profiles.data.profiles, s.credentialsAll),
    [profiles.data, s.credentialsAll],
  );
  const fullAccess = useFullAccess();
  // The agent being created is the spawner: its harness, once known.
  const spawner = s.harnessId ? { harness: s.harnessId } : undefined;
  const picked = s.d.maySpawn;
  const error = s.errors.maySpawn;
  const slot = {
    id: "field-maySpawn",
    invalid: Boolean(error),
    describedBy: noteDescribedBy("field-maySpawn", { error }),
    add: (v: string) => s.set.maySpawn(picked.includes(v) ? picked : [...picked, v]),
    reveal: () => {},
    remove: (v: string) => s.set.maySpawn(picked.filter((p) => p !== v)),
  };
  return (
    <div data-field="" className="grid min-w-0 gap-1.5">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <p className="text-[0.8125rem] font-medium">May spawn</p>
        <SpawnPicker
          slot={slot}
          valid={valid}
          spawner={spawner}
          fullAccess={fullAccess}
          picked={picked}
          isPending={false}
          isError={false}
        />
      </div>
      {picked.length === 0 ? (
        <p className="text-sm text-muted-foreground">Off</p>
      ) : (
        <ul aria-label="May spawn" className="grid">
          {picked.map((name) => (
            <li key={name} className="flex min-h-9 items-center gap-2">
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="font-mono text-[0.8125rem] [overflow-wrap:anywhere]">{name}</span>
                {(() => {
                  const p = valid.get(name);
                  const refusal = p && refusalOf(p, spawner);
                  return refusal ? <RefusalNote refusal={refusal} link /> : null;
                })()}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove ${name}`}
                onClick={() => slot.remove(name)}
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <FieldNote id="field-maySpawn" error={error} />
    </div>
  );
}

function Credential() {
  const s = useCreate();
  const [added, setAdded] = useState<string>();
  const trigger = <InlineAddTrigger add={s.credentialAdd}>New credential</InlineAddTrigger>;
  const form = s.credentialAdd.open && (
    <AddCredentialForm
      key={`${s.credentialAdd.round}-${s.harnessId}`}
      frame="embedded"
      harness={s.harness}
      embed={s.credentialAdd.embed}
      existing={s.credentialNames}
      onCancel={s.credentialAdd.cancel}
      onDone={(c, signedInAs) =>
        void s.credentialAdd.finish(
          credentialsQueryOptions.queryKey,
          withItem(c),
          () => {
            s.set.credential(c.name);
            // A ChatGPT sign-in toasts "Added <name>" itself: no second line. A Google sign-in names its account once.
            if (c.kind !== "chatgpt")
              setAdded(
                signedInAs ? GOOGLE_SIGN_IN_MSG.added(c.name, signedInAs) : `Added ${c.name}.`,
              );
          },
          byId("field-credential"),
        )
      }
    />
  );
  if (s.noCredentials)
    // Nothing to pick: the field is the action that adds one; it opens itself, and Create opens it again until one exists.
    return (
      <div data-field="" className="grid min-w-0 gap-1.5">
        <p className="text-[0.8125rem] leading-none font-medium">Credential</p>
        <div>
          <InlineAddTrigger add={s.credentialAdd}>{ZERO_CREDENTIALS}</InlineAddTrigger>
        </div>
        <FieldNote id="field-credential" error={s.errors.credential} />
        {form}
      </div>
    );
  return (
    <FieldShell
      name="credential"
      label="Credential"
      error={s.errors.credential}
      help={s.notes.credential ?? added ?? s.fromNote("credential")}
      warning={s.credentialWarning}
      action={trigger}
      below={form}
    >
      {(a) => (
        <Select
          value={s.choice.credential ?? ""}
          onValueChange={(v) => {
            s.set.credential(v);
            setAdded(undefined);
          }}
        >
          <SelectTrigger
            id={a.id}
            aria-invalid={a.invalid || undefined}
            aria-describedby={a.describedBy}
            onBlur={() => s.blur("credential")}
          >
            <SelectValue placeholder="Choose a credential" />
          </SelectTrigger>
          <SelectContent>
            {s.credentials?.map((c) => (
              // A rejected credential isn't pickable: it stays listed, said on its second line.
              <SelectItem
                key={c.name}
                value={c.name}
                disabled={c.rejected}
                textValue={c.name}
                description={credentialLine(c)}
              >
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </FieldShell>
  );
}

/** The image of a Docker run: optional, mono; empty is the default image. */
function ImageField() {
  const s = useCreate();
  return (
    <FormField
      name="image"
      label="Image"
      className="font-mono"
      autoComplete="off"
      spellCheck={false}
      value={s.d.image}
      onChange={(e) => s.set.image(e.target.value)}
      onBlur={() => s.blur("image")}
      error={s.errors.image}
      help={s.fromNote("image") ?? IMAGE_HELP}
    />
  );
}

/**
 * Runner: a Select of the usable runners (the read-only line "Runner · <label>" when there is one, "Add a runner first"
 * when there is none), with the chosen runner's own settings under it behind a left rule: the Image when it takes one,
 * the risk block when it isn't sandboxed and the harness gates that (§17.1a).
 */
function Runner() {
  const s = useCreate();
  const status = (
    <span role="status" aria-label="Runner changes" aria-live="polite" className="sr-only">
      {s.announced.runner}
    </span>
  );
  const note = s.errors.runner;
  const options = s.runners;
  // One runner, or none, is a line, not a control: the line names the field itself.
  const line = options !== undefined && options.length <= 1;
  // With no runner the field's own line says so (and is the error when Create is refused): no note, no settings under it.
  const none = options?.length === 0;
  return (
    <>
      <FieldShell
        name="runner"
        label={RUNNER_COPY.label}
        plainLabel={options === undefined || line}
        hideLabel={options?.length === 1}
        {...(none ? {} : { help: RUNNER_NOTE, ...(note ? { error: note } : {}) })}
      >
        {(a) => (
          <>
            {options === undefined ? (
              <Skeleton className="h-8 w-full" />
            ) : (
              <RunnerField
                options={options}
                value={s.runner?.name}
                onChange={s.set.runner}
                id={line && !none ? undefined : a.id}
                describedBy={a.describedBy}
                invalid={a.invalid}
                refused={none && Boolean(note)}
                handle={s.d.handle.trim()}
              />
            )}
            {!none && s.riskOpen ? (
              <SandboxRiskBlock
                label={s.harnessLabel ?? ""}
                ssh={s.riskSsh}
                checked={s.d.acknowledged === true}
                onChange={s.set.acknowledged}
                invalid={Boolean(note)}
                describedBy={note ? "field-runner-error" : undefined}
              />
            ) : null}
            {!none && s.takesImage ? (
              <div className="border-l pl-3">
                <ImageField />
              </div>
            ) : null}
          </>
        )}
      </FieldShell>
      {status}
    </>
  );
}

const UNSET = "__unset";

/**
 * Model and Effort (spec §17.1), side by side and stacking when narrow: the harness's own model list, the effort list
 * of the chosen (else default) model.
 */
function ModelEffort() {
  const s = useCreate();
  const { models, efforts, unsetModel, unsetEffort } = s.modelRows;
  return (
    <div className="grid grid-cols-1 gap-x-3 gap-y-3 @[22rem]:grid-cols-2">
      <FieldShell name="model" label="Model" help={s.fromNote("model")}>
        {(a) => (
          <Select
            value={s.choice.model ?? UNSET}
            onValueChange={(v) => s.set.model(v === UNSET ? undefined : v)}
          >
            <SelectTrigger id={a.id} aria-describedby={a.describedBy}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNSET}>{unsetModel}</SelectItem>
              {models?.map((m) => (
                <SelectItem key={m.id} value={m.id} textValue={m.label ?? m.id}>
                  {m.label ?? m.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FieldShell>
      <FieldShell name="effort" label="Effort" help={s.effortNote ?? s.fromNote("effort")}>
        {(a) => (
          <Select
            value={s.choice.effort ?? UNSET}
            onValueChange={(v) => s.set.effort(v === UNSET ? undefined : v)}
          >
            <SelectTrigger id={a.id} aria-describedby={a.describedBy}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={UNSET}>{unsetEffort}</SelectItem>
              {(efforts ?? []).map((e) => (
                <SelectItem key={e} value={e}>
                  {effortLabel(e)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FieldShell>
    </div>
  );
}

/**
 * More options: the toggle, then one muted line summarising the defaults it hides (derived, never stored), then
 * Description, Kits and May spawn.
 */
function More() {
  const s = useCreate();
  const missing = s.missingSecrets;
  // Opened because a secret or a kit is missing: the line under the toggle says so (D3).
  const reason: ReactNode =
    missing.length === 1 ? (
      <MissingSecretLine env={missing[0]?.env ?? ""} />
    ) : missing.length > 1 ? (
      `${missing.length} secrets aren't set.`
    ) : s.missingKits.length > 0 ? (
      s.missingKits.length === 1 ? (
        `Kit “${s.missingKits[0]}” no longer exists.`
      ) : (
        `${s.missingKits.length} kits no longer exist.`
      )
    ) : undefined;
  return (
    <MoreOptions
      open={s.more.open}
      onOpenChange={s.more.setOpen}
      reason={reason}
      summary={s.summary}
    >
      <DescriptionField
        value={s.d.description}
        onChange={s.set.description}
        onBlur={() => s.blur("description")}
        error={s.errors.description}
        help={s.fromNote("description")}
        title={s.d.description || undefined}
      />
      <Kits />
      <Spawning />
    </MoreOptions>
  );
}

export const CreateAgentForm = Object.assign(CreateAgentFormRoot, {
  StartFrom,
  Harness,
  ModelEffort,
  Runner,
  Credential,
  Identity,
  Manager,
  Projects,
  More,
});
