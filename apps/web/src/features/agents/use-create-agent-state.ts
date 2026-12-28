import {
  ApiError,
  type CreateAgentBody,
  createAgentBodySchema,
  HARNESS_NOT_INSTALLED,
  HARNESSES,
  type HarnessId,
  type HarnessModel,
  handleSchema,
  imageRefSchema,
  MSG,
  type ProfileConfig,
} from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import {
  blankDraft,
  type Choices,
  type CreateDraft,
  choicesOf,
  dropUnusableRunner,
  edit,
  effectiveHandle,
  isFromProfile,
  moreSummary,
  type PickableProfile,
  pickProfile,
  setChoice,
  setHarness,
  setModel,
  submitLabel,
  toCreateBody,
} from "@/features/agents/agent-form-state";
import { agentsListQueryOptions } from "@/features/agents/api";
import { deriveHandle, useTakenNames } from "@/features/agents/derive-handle";
import type { MissingSecret } from "@/features/agents/profile-field";
import { sandboxRiskCopy, sshIdentityOf, unsandboxed } from "@/features/agents/sandbox-risk";
import { effortLabel } from "@/features/config/effort-field";
import { fieldForPath } from "@/features/config/fields";
import { RUN_SETTINGS_COPY } from "@/features/config/messages";
import { useModelRows } from "@/features/config/run-settings-section";
import { useHarnessOptions } from "@/features/harnesses/use-harness-options";
import { kitsQueryOptions } from "@/features/kits/api";
import { useHandleTaken } from "@/features/principals/use-handle-taken";
import { profileQueryOptions, profilesQueryOptions } from "@/features/profiles/api";
import { projectsOptions } from "@/features/projects/api";
import { runnersQueryOptions } from "@/features/runners/api";
import { RUNNER_COPY } from "@/features/runners/messages";
import { runnerOptions } from "@/features/runners/runner-field";
import {
  credentialsQueryOptions,
  harnessesQueryOptions,
  secretsQueryOptions,
  usersQueryOptions,
} from "@/features/settings/api";
import { usePickableCredentials } from "@/features/settings/pickable-credentials";
import { inlineKey, useSheetDraft } from "@/features/sheets/drafts";
import { useInlineAdd, usePrerequisiteGuards } from "@/features/sheets/inline-add";
import { FORM_MSG } from "@/lib/form-messages.ts";
import { sessionQueryOptions } from "@/lib/session";

/** The New agent copy that is this form's own. */
export const CREATE_MSG = {
  addHandle: "Add a handle.",
  addCredential: "Add a credential first.",
} as const;

/** What a harness switch says, until the next edit: the model, effort and credential are the new harness's own. */
export const switchNote = (label: string) => `Model, effort and credential now use ${label}.`;

export const FIELDS = [
  "displayName",
  "handle",
  "reportsTo",
  "projects",
  "description",
  "credential",
  "runner",
  "image",
  "kits",
  "maySpawn",
] as const;
export type Field = (typeof FIELDS)[number];
export type SubmitResult = "ok" | "invalid" | "failed" | "nothing";

type Issue = { severity?: string; file?: string; path?: string; message?: string };

/**
 * A refused create's errors by field: the body's `fields` (a schema failure names the top-level key: `kits`,
 * `maySpawn`, `runner`) and the `agent.yaml` errors a `config_invalid` lists (`kits.N`, `may_spawn`, `runner`), read
 * the way Configure reads them (`fieldForPath`). A field the form doesn't show is left out, so its message goes to the
 * outcome line instead.
 */
export function createFieldErrors(
  body: Record<string, unknown>,
  shown: (f: Field) => boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (f: string | undefined, m: unknown) => {
    const field = FIELDS.find((x) => x === f);
    if (field && shown(field) && typeof m === "string" && !out[field]) out[field] = m;
  };
  const fields = (body?.fields ?? {}) as Record<string, unknown>;
  for (const [k, m] of Object.entries(fields)) put(k.split(".")[0], m);
  const issues = Array.isArray(body?.issues) ? (body.issues as Issue[]) : [];
  for (const i of issues)
    if (i.severity === "error" && i.file === "agent.yaml" && i.path)
      put(fieldForPath(`yaml.${i.path}`)?.field, i.message);
  return out;
}

/**
 * The labels of the unset Model and Effort rows: the harness's default model and the default effort of the chosen (else
 * default) model, or `Model default` when the list doesn't say. Create only: Configure keeps its own words.
 */
export function defaultLabels(
  models: readonly HarnessModel[] | undefined,
  model: string | undefined,
  harness?: string | null,
): { unsetModel: string; unsetEffort: string } {
  // Antigravity words both unset rows as the Configure tab does, from the one string.
  if (harness === "antigravity")
    return { unsetModel: RUN_SETTINGS_COPY.agyDefault, unsetEffort: RUN_SETTINGS_COPY.agyDefault };
  const def = models?.find((m) => m.default);
  const chosen = model === undefined ? def : models?.find((m) => m.id === model);
  // Only the model in use decides: a model with no default effort never borrows another's.
  const effort = chosen?.defaultEffort;
  return {
    unsetModel: def ? `Default (${def.id})` : "Model default",
    unsetEffort: effort ? `Default (${effort})` : chosen ? "Default" : "Model default",
  };
}

/** What the opener asked for lands on the draft it reopened: an explicit manager replaces the draft's, the rest stays. */
const startFrom = (
  start: CreateDraft,
  spec: { profile?: string; manager?: string },
): CreateDraft => ({
  ...start,
  // A draft kept from before this field has none.
  projects: start.projects ?? [],
  ...(spec.manager ? { managerRef: spec.manager } : {}),
  ...(spec.profile && start.profile !== spec.profile ? { profile: spec.profile } : {}),
});

/**
 * The fast-create form's state (spec §13.1, DR3–DR9): one `CreateDraft` kept as the sheet draft, validation timing and
 * server field errors from `useFieldErrors`, and everything the form shows derived from the draft and the queries (the
 * summary, the stale notes, the manager that stands in). A profile named in the draft fills its fields once its detail
 * lands; clearing it takes back exactly what it filled (`pickProfile`).
 */
export function useCreateAgentState({
  form,
  spec,
}: {
  /** The form root: `useFieldErrors` focuses the first invalid field in it. */
  form: RefObject<HTMLElement | null>;
  spec: { profile?: string; manager?: string };
}) {
  const draft = useSheetDraft<CreateDraft>("new-agent", blankDraft);
  const [d, setD] = useState<CreateDraft>(() => startFrom(draft.start, spec));
  /** The latest draft for handlers: two updates in one event must both land, and the stored draft never lags. */
  const latest = useRef(d);
  useEffect(() => {
    latest.current = d;
  });
  const { save: saveDraft, clear: clearDraft, rebase } = draft;
  /** A fresh open as the opener asked for it, until its profile fills in: applying that prefill is not an edit. */
  const prefill = useRef<CreateDraft | undefined>(draft.restored ? undefined : d);
  const update = (next: CreateDraft) => {
    latest.current = next;
    setD(next);
    saveDraft(next);
    setEffortNote(undefined);
  };

  const [restored, setRestored] = useState(draft.restored);
  const o = useOutcome();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const credentials = useQuery(credentialsQueryOptions).data;
  const pickable = usePickableCredentials();
  const agents = useQuery(agentsListQueryOptions("exclude"));
  const users = useQuery(usersQueryOptions);
  const me = useQuery(sessionQueryOptions).data?.user.ref;
  const secrets = useQuery(secretsQueryOptions);
  const projectList = useQuery(projectsOptions);
  const liveProjects = projectList.data?.projects;
  const qc = useQueryClient();
  const kits = useQuery(kitsQueryOptions);
  const { options: harnessOptions, usable, preferred } = useHarnessOptions();
  const harnessList = useQuery(harnessesQueryOptions).data;
  const profileList = useQuery(profilesQueryOptions).data?.profiles;
  const [effortNote, setEffortNote] = useState<string>();
  const handleTaken = useHandleTaken(undefined);
  /** Every address the server refuses: the handle a blank display name derives from is one that is free. */
  const taken = useTakenNames(true);
  const runners = useQuery(runnersQueryOptions).data;
  /** The runners New agent offers: the usable ones (no agent names one yet). Undefined while the list loads. */
  const runnerList = runners ? runnerOptions(runners.runners) : undefined;
  const usableRunner = runnerList
    ? (name: string) => runnerList.some((r) => r.name === name)
    : undefined;

  // A profile named in the draft fills its fields once its detail lands (the opener's prefill, or a pick).
  const detail = useQuery({
    ...profileQueryOptions(d.profile ?? ""),
    enabled: Boolean(d.profile),
    retry: false,
  });
  const config: ProfileConfig | undefined = d.profile ? detail.data?.config : undefined;
  // The harness scopes every field below it: a picked profile's own, else the user's pick, else the preselected one.
  const profileHarness = profileList?.find((p) => p.name === d.profile)?.harness ?? config?.harness;
  // A picked profile's harness stays the harness even when it isn't installed (the card says so, Create refuses),
  // so the form never quietly shows another one under a locked picker.
  const harnessId: HarnessId | undefined =
    profileHarness ?? [d.harness, preferred].find((id) => usable.some((o) => o.id === id));
  const current = harnessList?.find((h) => h.id === harnessId);
  const localRisk = current?.localRisk;
  /** The profile that fixes the harness (the picker locks while it is picked). */
  const lockedBy = profileHarness ? d.profile : undefined;
  const switchedLabel = d.switchedTo ? HARNESSES[d.switchedTo].label : undefined;
  const [announced, setAnnounced] = useState({ runner: "" });
  const applied = useRef(draft.start.profile);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the named profile or its detail changes
  useEffect(() => {
    const name = latest.current.profile;
    if (!name || name === applied.current || !config) return;
    applied.current = name;
    const p: PickableProfile = {
      name,
      displayName: config.displayName,
      description: config.description,
      kits: config.kits,
      ...(config.runner ? { runner: config.runner } : {}),
      ...(config.image ? { image: config.image } : {}),
      ...(config.model ? { model: config.model } : {}),
      ...(config.effort ? { effort: config.effort } : {}),
      harness: config.harness,
      ...(config.credential ? { credential: config.credential } : {}),
    };
    const next = pickProfile(latest.current, p, {
      ...(usableRunner ? { usable: usableRunner } : {}),
      credentials: credentials ?? [],
    });
    // Untouched since the open, the filled form is the new baseline, so closing it now leaves no draft.
    if (prefill.current && JSON.stringify(latest.current) === JSON.stringify(prefill.current))
      rebase(next);
    prefill.current = undefined;
    update(next);
  }, [d.profile, config]);
  const setProfile = (name: string) => {
    if (name === "") {
      applied.current = undefined;
      update(pickProfile(latest.current, undefined, {}));
    } else update({ ...latest.current, profile: name });
    o.clear();
  };

  // The credentials this harness can use: another harness's are never offered, nor another person's Google sign-in
  // (spec §16 M3).
  const harnessCredentials =
    credentials && pickable(credentials).filter((c) => !harnessId || c.harness === harnessId);

  // References a restored draft holds that no longer point at anything read as empty, with the reason under the field.
  const notes: Partial<Record<"reportsTo" | "credential", string>> = {};
  if (
    d.managerRef &&
    d.managerRef !== me &&
    agents.data &&
    users.data &&
    !agents.data.some(
      (a) => a.ref === d.managerRef && a.kind === "persistent" && !a.archivedAt && !a.terminatedAt,
    ) &&
    !users.data.some((u) => u.ref === d.managerRef && !u.disabledAt)
  )
    notes.reportsTo = FORM_MSG.agentEnded;
  // The model, effort and credential this harness remembers (each harness keeps its own).
  const stored: Choices = harnessId ? choicesOf(d, harnessId) : {};
  if (
    stored.credential &&
    harnessCredentials &&
    !harnessCredentials.some((c) => c.name === stored.credential)
  )
    notes.credential = MSG.credentialDeleted;

  const credentialNames = (harnessCredentials ?? []).map((c) => c.name);
  // The credential the From profile named that doesn't exist, and the user hasn't picked another since: the field stays empty and says why.
  const wanted = config?.credential;
  const profileCredentialMissing = Boolean(
    d.profile &&
      wanted &&
      credentials &&
      !credentials.some((c) => c.name === wanted && c.harness === config?.harness) &&
      (!stored.credential || stored.credential === wanted),
  );
  // The only credential is preselected: shown and sent without being stored in the draft (it is not an edit).
  // Not while a profile's missing credential is unresolved: the user chooses, with the warning showing.
  let credential = notes.credential ? undefined : stored.credential;
  if (!credential && !profileCredentialMissing && credentialNames.length === 1)
    credential = credentialNames[0];
  // The credential the From profile named, still the one picked: the form says where it came from.
  const credentialFromProfile = isFromProfile(d, "credential");
  /** What the form shows and submits: the signed-in human manages it unless another manager was picked. */
  const eff: CreateDraft = {
    ...dropUnusableRunner(d, usableRunner),
    handle: effectiveHandle(d, taken ?? new Set<string>()).handle,
    managerRef: notes.reportsTo ? (me ?? "") : d.managerRef || me || "",
    ...(harnessId ? { choices: { ...d.choices, [harnessId]: { ...stored, credential } } } : {}),
  };
  const choice: Choices = harnessId ? choicesOf(eff, harnessId) : {};
  const noCredentials = harnessCredentials !== undefined && harnessCredentials.length === 0;
  // Unpicked, the only credential stands in; none or several need a pick.
  const credentialUsable =
    Boolean(choice.credential) || (credentialNames.length === 1 && !profileCredentialMissing);
  // The runner the form shows: the draft's, else the default when it can be used, else the first usable one.
  const runnerName =
    eff.runner ??
    (runners && usableRunner?.(runners.defaultRunner)
      ? runners.defaultRunner
      : runnerList?.[0]?.name);
  const runner = runners?.runners.find((r) => r.name === runnerName);
  const takesImage = runner?.capabilities.image ?? true;
  const riskOpen = Boolean(localRisk) && unsandboxed(runner);
  // A typed handle that is taken: the free one the line offers (`Try @…`). Only once the taken names have answered.
  const handleSuggestion =
    d.handleTouched && taken && handleTaken(d.handle) ? deriveHandle(d.handle, taken) : undefined;
  const summary = moreSummary(eff);
  const rows = useModelRows(harnessId ?? null, choice.model, choice.credential);
  const modelRows = { ...rows, ...defaultLabels(rows.models, choice.model, harnessId) };
  // The kits the draft names that no longer exist (a profile's kit that was removed): each says so, with Remove.
  const kitNames = kits.data?.kits.map((k) => k.name);
  const missingKits = kitNames ? d.kits.filter((k) => !kitNames.includes(k)) : [];
  const credentialWarning = profileCredentialMissing
    ? `Credential “${wanted}” no longer exists.`
    : undefined;
  /** "From <profile>." under a field the profile filled and the user hasn't edited. */
  const fromNote = (field: Parameters<typeof isFromProfile>[1]): string | undefined => {
    const p = isFromProfile(d, field);
    return p ? `From ${p}.` : undefined;
  };

  function check(f: Field, v: CreateDraft): string | undefined {
    switch (f) {
      case "handle": {
        // The effective handle. A blank display name says so on its own; the empty handle it derives is no second complaint.
        if (v.handle.trim() === "")
          return v.displayName.trim() === "" ? undefined : CREATE_MSG.addHandle;
        const r = handleSchema.safeParse(v.handle);
        return r.success ? handleTaken(v.handle) : FORM_MSG.handleSyntax;
      }
      case "reportsTo":
        return v.managerRef === "" ? FORM_MSG.chooseManager : undefined;
      case "displayName": {
        const name = v.displayName.trim();
        if (name === "") return FORM_MSG.enterDisplayName;
        return createAgentBodySchema.shape.displayName.safeParse(name).success
          ? undefined
          : FORM_MSG.displayNameLength;
      }
      case "description":
        return createAgentBodySchema.shape.description.safeParse(v.description.trim()).success
          ? undefined
          : FORM_MSG.descriptionLength;
      case "credential":
        return credentialUsable || noCredentials ? undefined : "Pick a credential.";
      case "image": {
        const image = v.image.trim();
        if (!takesImage || image === "") return undefined;
        const r = imageRefSchema.safeParse(image);
        return r.success
          ? undefined
          : (r.error.issues[0]?.message ?? "Not a valid image reference.");
      }
      case "runner":
        if (runnerList && runnerList.length === 0) return RUNNER_COPY.none;
        return localRisk && unsandboxed(runner) && !v.acknowledged
          ? sandboxRiskCopy(sshIdentityOf(runner)).error
          : undefined;
      default:
        return undefined;
    }
  }
  const f = useFieldErrors<Field>({
    form,
    fields: FIELDS,
    checks: Object.fromEntries(FIELDS.map((x) => [x, () => check(x, eff)])),
  });

  const patch = (field: Field, next: CreateDraft) => {
    update(next);
    f.change(field);
    // The line describes the last submit; an edit makes it stale.
    o.clear();
  };
  /**
   * Picking another harness: every choice stays (each harness keeps its own model, effort and credential), the switch
   * note says whose they are now. A harness with no credential opens Add credential (nothing takes focus); one that has
   * some closes a form opened for the other. The picker is locked while a profile is picked, so the harness switched
   * from is always the user's own pick.
   */
  const pickHarness = (id: HarnessId) => {
    if (id === harnessId || lockedBy) return;
    const meta = harnessList?.find((h) => h.id === id);
    update(setHarness(latest.current, id));
    f.change("runner");
    f.change("credential");
    o.clear();
    setAnnounced({
      runner: meta?.localRisk && unsandboxed(runner) ? sandboxRiskCopy().announce : "",
    });
    autoOpened.current = id;
    if (!credentials) return;
    if (credentials.some((c) => c.harness === id)) credentialAdd.close();
    else credentialAdd.show();
  };
  const pickRunner = (name: string) => {
    patch("runner", { ...edit(latest.current, "runner", name), acknowledged: false });
    const opens = Boolean(localRisk) && unsandboxed(runners?.runners.find((r) => r.name === name));
    setAnnounced((a) => ({
      ...a,
      runner: opens ? sandboxRiskCopy().announce : "",
    }));
  };
  /** The handle follows the display name again (Match name, Esc, or an emptied field). */
  const resumeHandle = () =>
    patch("handle", { ...edit(latest.current, "handle", ""), handleTouched: false });
  const set = {
    // Emptying the handle gives it back to the display name.
    handle: (v: string) =>
      v === "" ? resumeHandle() : patch("handle", edit(latest.current, "handle", v)),
    manager: (v: string | null) => patch("reportsTo", { ...latest.current, managerRef: v ?? "" }),
    displayName: (v: string) => patch("displayName", edit(latest.current, "displayName", v)),
    description: (v: string) => patch("description", edit(latest.current, "description", v)),
    runner: pickRunner,
    acknowledged: (v: boolean) => patch("runner", { ...latest.current, acknowledged: v }),
    model: (v: string | undefined) => {
      if (!harnessId) return;
      // Default model picks the harness's default one: its efforts decide what stays.
      const picked =
        v === undefined
          ? modelRows.models?.find((m) => m.default)
          : modelRows.models?.find((m) => m.id === v);
      // An effort the new model doesn't have goes with the old model, with a note until the next edit.
      const { draft: next, effortReset } = setModel(latest.current, harnessId, v, picked?.efforts);
      update(next);
      setEffortNote(
        effortReset === undefined
          ? undefined
          : `Effort reset: ${picked?.label ?? v} has no ${effortLabel(effortReset)} effort.`,
      );
      o.clear();
    },
    image: (v: string) => patch("image", edit(latest.current, "image", v)),
    effort: (v: string | undefined) => {
      if (!harnessId) return;
      update(setChoice(latest.current, harnessId, { effort: v }));
      o.clear();
    },
    credential: (v: string) => {
      if (!harnessId) return;
      patch(
        "credential",
        setChoice(latest.current, harnessId, { credential: v === "" ? undefined : v }),
      );
    },
    projects: (next: string[]) => patch("projects", { ...latest.current, projects: next }),
    kits: (next: string[]) => patch("kits", edit(latest.current, "kits", next)),
    maySpawn: (next: string[]) => patch("maySpawn", edit(latest.current, "maySpawn", next)),
  };

  // Inline prerequisites: each is an expansion under its field; Create asks them first (`guards.block`).
  const guards = usePrerequisiteGuards();
  const credentialAdd = useInlineAdd({
    draftKey: inlineKey("new-agent", "credential"),
    guards,
    noun: "credential",
  });
  // The harness first resolved to has no credential: Add credential opens (a switch does it in `pickHarness`).
  const autoOpened = useRef<HarnessId>(undefined);
  useEffect(() => {
    if (!noCredentials || !harnessId || autoOpened.current === harnessId) return;
    autoOpened.current = harnessId;
    credentialAdd.show();
  });
  const secretAdd = useInlineAdd({
    draftKey: inlineKey("new-agent", "secret"),
    guards,
    noun: "secret",
  });

  // More options opens itself when a field inside needs the user, and the user can fold it again (§6.5). A new reason
  // opens it once; an error inside reopens it on every failing submit.
  const inner = (["description", "kits", "maySpawn"] as const).filter((x) => f.errors[x]);
  const autoKey = [
    // A kit the profile names that doesn't exist: its Missing line sits in Kits.
    missingKits.length > 0 ? "missing-kits" : "",
    inner.length > 0 ? `errors:${inner.join(",")}` : "",
    inner.length > 0 ? `attempt:${f.attempt}` : "",
  ]
    .filter(Boolean)
    .join("|");
  const [moreOpen, setMoreOpen] = useState(false);
  const [openedFor, setOpenedFor] = useState("");
  if (autoKey && autoKey !== openedFor) {
    setOpenedFor(autoKey);
    setMoreOpen(true);
  }

  // The profile's `secrets:` entries (ENV: key) whose key names no secret.
  const missingSecrets: MissingSecret[] =
    config && secrets.data
      ? Object.entries(config.secrets)
          .filter(([, key]) => !secrets.data.some((x) => x.key === key))
          .map(([env, key]) => ({ env, key }))
      : [];

  async function submit(send: (b: CreateAgentBody) => Promise<void>): Promise<SubmitResult> {
    // A ref, not `pending`: a second Enter can arrive before the first one's state has rendered.
    if (inFlight.current) return "nothing";
    o.clear();
    // An open expansion holding input takes focus first: the agent isn't created behind it.
    if (guards.block()) return "nothing";
    // The no-credential error is raised below on every press; the last one's must not block this check.
    // Nor may the server's last word on the projects: a project it didn't find has left the field.
    const stale = { projects: undefined, ...(noCredentials ? { credential: undefined } : {}) };
    if (!f.submit(undefined, stale)) return "invalid";
    if (noCredentials) {
      // Nothing to create with: Create says so and opens (or takes focus into) the inline Add credential.
      f.set("credential", CREATE_MSG.addCredential);
      if (credentialAdd.open)
        document
          .getElementById(credentialAdd.embed.id)
          ?.querySelector<HTMLElement>("input:not([type=hidden]),button,[role=combobox]")
          ?.focus();
      else credentialAdd.prompt();
      return "invalid";
    }
    // The body names the displayed harness (a profile's own, else the pick): with none to name there is nothing to send.
    if (!harnessId) {
      const only = harnessOptions?.length === 1 ? harnessOptions[0] : undefined;
      o.fail(
        only
          ? HARNESS_NOT_INSTALLED(only.label)
          : harnessOptions
            ? "Pick a harness."
            : "Still checking the installed harnesses. Try again in a moment.",
      );
      return "nothing";
    }
    // The runner list decides what is sent (the runner, the risk acknowledgement): not before it is in.
    if (!runners) {
      o.fail("Still checking the runners. Try again in a moment.");
      return "nothing";
    }
    if (!usable.some((o) => o.id === harnessId)) {
      o.fail(HARNESS_NOT_INSTALLED(HARNESSES[harnessId].label));
      return "nothing";
    }
    // Only a live project is sent, so the list decides here too.
    if (eff.projects.length > 0 && !liveProjects) {
      o.fail("Still checking the projects. Try again in a moment.");
      // A list that failed to load is read again here; one already loading is left to finish.
      void projectList.refetch();
      return "nothing";
    }
    const projects = eff.projects.filter((id) => liveProjects?.some((p) => p.id === id));
    inFlight.current = true;
    setPending(true);
    try {
      await send(
        toCreateBody(
          { ...eff, projects },
          {
            harness: harnessId,
            handle: eff.handle,
            localRisk,
            runner,
            defaultRunner: runners?.defaultRunner,
          },
        ),
      );
    } catch (err) {
      inFlight.current = false;
      // Re-enabled in the commit that focuses the field.
      setPending(false);
      if (!(err instanceof ApiError)) o.fail(FORM_MSG.unreachable);
      else {
        const fields = createFieldErrors(err.body, () => true);
        // With no live project left (the list was refetched) there is no field: the outcome line says it.
        if (
          err.code === "project_not_found" &&
          qc.getQueryData(projectsOptions.queryKey)?.projects.length
        )
          fields.projects = err.message;
        if (!f.server(fields)) o.fail(err.message);
      }
      return "failed";
    }
    inFlight.current = false;
    setPending(false);
    // Unmounted (the sheet was dismissed while creating), the draft stays; the sheet clears it when it is judged.
    if (mounted.current) clearDraft();
    return "ok";
  }

  /** Clears the draft and puts the fields back to where a fresh open starts. */
  function discard() {
    clearDraft();
    const fresh = blankDraft();
    rebase(fresh);
    prefill.current = undefined;
    applied.current = undefined;
    latest.current = fresh;
    setD(fresh);
    f.reset();
    o.clear();
    setRestored(false);
  }

  return {
    /** The harness every field below is scoped to, and every known one with its credential state (the cards). */
    harnessId,
    harnessOptions,
    /** The profile that fixes the harness. */
    lockedBy,
    /** The switch note: shown until the next edit. */
    switchNote: switchedLabel ? switchNote(switchedLabel) : undefined,
    effortNote,
    fromNote,
    missingKits,
    credentialWarning,
    /** The model and effort rows' options and unset labels for the harness (its own model list). */
    modelRows,
    harness: current,
    harnessLabel: current?.label,
    /** Whether a run of this harness on a runner that isn't sandboxed needs the acknowledgement (`localRisk`). */
    localRisk,
    riskOpen,
    riskSsh: sshIdentityOf(runner),
    /** The runners offered (undefined while the list loads), and the one the form shows and sends. */
    runners: runnerList,
    runner,
    takesImage,
    pickHarness,
    announced,
    credentials: harnessCredentials,
    /** Every credential, of any harness: a profile naming one that is gone is missing. */
    credentialsAll: credentials,
    d: eff,
    summary,
    label: submitLabel(eff.handle),
    /** The handle the user typed (the address line shows it once touched). */
    handleInput: d.handle,
    /** A free handle to offer when the typed one is taken. */
    handleSuggestion,
    resumeHandle,
    /** The model, effort and credential of the harness the form shows (its own memory). */
    choice,
    set,
    setProfile,
    errors: f.errors,
    blur: f.blur,
    notes,
    config,
    profileIssues: detail.data?.issues ?? [],
    missingSecrets,
    credentialNames,
    credentialFromProfile,
    credentialUsable,
    noCredentials,
    secrets: secrets.data,
    kits,
    guards,
    credentialAdd,
    secretAdd,
    more: { open: moreOpen, setOpen: setMoreOpen },
    pending,
    outcome: o.outcome,
    restored,
    discard,
    submit,
    attempt: f.attempt,
  };
}
export type CreateAgentState = ReturnType<typeof useCreateAgentState>;
