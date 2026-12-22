import {
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  humanText,
  type profileSummarySchema,
  type SpawnRefusal,
  spawnCheck,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus, TriangleAlert } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import type { ComboOption } from "@/components/ui/combobox";
import { UntrustedProse } from "@/components/untrusted-text";
import { FullAccessBadge, useFullAccess } from "@/features/agents/sandbox-risk";
import { profilesQueryOptions } from "@/features/profiles/api";
import { credentialsQueryOptions } from "@/features/settings/api";
import type { AddSlot } from "./config-list";
import { consentNote } from "./consent-note";
import { FIELD_PATHS } from "./fields";
import { ListField } from "./list-field";
import { CONFIG_COPY, profileMissing } from "./messages";
import { PickAddMany, pickEmpty } from "./pick-add";
import { useConfigScope } from "./scope";
import { Section } from "./section";
import { isRec, readAt, readList } from "./tolerant";

type ProfileSummary = z.infer<typeof profileSummarySchema>;

const NONE: readonly string[] = [];
const NO_PROFILES: readonly ProfileSummary[] = [];

/**
 * The agent that would spawn a profile: what the spawn check reads of it (spec §17.6). Its runner is never a reason: a
 * spawned agent runs on its spawner's runner (runners spec §5.3).
 */
export type Spawner = { harness: HarnessId };

type NamedCredential = { name: string; harness: string };

/**
 * The profiles an agent may spawn: those without errors (spec §9: the names that exist and are valid), and, once the
 * credentials are known, whose named credential still exists on its harness (the scan only warns, §17.3).
 */
export const validOf = (
  profiles: readonly ProfileSummary[],
  credentials?: readonly NamedCredential[],
) =>
  new Map(
    profiles
      .filter(
        (t) =>
          t.errors === 0 &&
          (!t.credential ||
            !credentials ||
            credentials.some((c) => c.name === t.credential && c.harness === t.harness)),
      )
      .map((t) => [t.name, t] as const),
  );

/** The spawn check's refusal for a profile, or null: it runs only once both sides' harness is known. */
export const refusalOf = (p: ProfileSummary, spawner: Spawner | undefined): SpawnRefusal | null =>
  spawner && p.harness
    ? spawnCheck({
        spawner,
        profile: {
          name: p.name,
          harness: p.harness,
          ...(p.credential ? { credential: p.credential } : {}),
        },
      })
    : null;

/**
 * The refusal in words (spec §17.6): a warning icon (accessible name "Warning") with the human text, never colour
 * alone. With `link`, a link to the profile when a credential is what it lacks: only on the saved list row, because a
 * link inside a cmdk `role=option` is invalid ARIA. The option and the footer carry the words alone.
 */
export function RefusalNote({
  refusal,
  id,
  link = false,
}: {
  refusal: SpawnRefusal;
  id?: string;
  link?: boolean;
}) {
  return (
    <span
      id={id}
      className="flex items-start gap-1.5 text-xs whitespace-normal text-muted-foreground"
    >
      <TriangleAlert
        role="img"
        aria-label="Warning"
        className="mt-0.5 size-3.5 shrink-0 text-warning"
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {humanText(refusal)}
        {link && refusal.kind === "no_credential" ? (
          <>
            {" "}
            <Link
              to="/profiles/$name"
              params={{ name: refusal.profile }}
              className="text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring"
            >
              Set a credential
            </Link>
          </>
        ) : null}
      </span>
    </span>
  );
}

/** A description's trailing full stop dropped before a " · <Harness>" separator ("Helper on the host. · Codex"). */
export const beforeSeparator = (text: string): string => text.replace(/\.+\s*$/, "");

/** An option: the name (mono), the harness line `<description> · <Harness>`, the full-access badge, then any refusal. */
function ProfileOptionText({
  p,
  refusal,
  fullAccess,
}: {
  p: ProfileSummary;
  refusal: SpawnRefusal | null;
  fullAccess: boolean;
}) {
  const harness = p.harness ? HARNESSES[p.harness].label : undefined;
  return (
    <span className="grid min-w-0 gap-0.5">
      <span className="font-mono text-[0.8125rem] whitespace-normal [overflow-wrap:anywhere]">
        {p.name}
      </span>
      {p.description || harness ? (
        <span className="text-xs whitespace-normal text-muted-foreground">
          {p.description ? (
            <UntrustedProse text={harness ? beforeSeparator(p.description) : p.description} />
          ) : null}
          {p.description && harness ? " · " : null}
          {harness}
        </span>
      ) : null}
      {fullAccess ? <FullAccessBadge /> : null}
      {refusal ? <RefusalNote refusal={refusal} id={refusalId(p.name)} /> : null}
    </span>
  );
}

const refusalId = (name: string) => `spawn-refusal-${name}`;

/**
 * Spec §9, §13.3 "Spawning": agent.yaml `may_spawn`. Empty reads "Off" with "Allow profiles…". A name that no
 * longer names a valid profile is a red row, never removed by itself.
 */
export function SpawningSection() {
  const q = useQuery(profilesQueryOptions);
  const profiles = q.data?.profiles ?? NO_PROFILES;
  const credentials = useQuery(credentialsQueryOptions).data;
  const valid = useMemo(() => validOf(profiles, credentials), [profiles, credentials]);
  const { doc } = useConfigScope().state;
  const own = readList(readAt(doc, FIELD_PATHS.maySpawn));
  const spawner = spawnerOf(doc.yaml);
  const fullAccess = useFullAccess();
  const picked = own.ok ? own.items : NONE;
  // Only once a list is in (a failed refetch keeps the last one): a row isn't missing while it loads.
  const loaded = q.data !== undefined;
  const rowCheck = useCallback(
    (name: string) => (loaded && !valid.has(name) ? profileMissing(name) : undefined),
    [loaded, valid],
  );
  const format = useCallback(
    (name: string) => {
      const p = valid.get(name);
      return (
        <ProfileRowText
          name={name}
          description={p?.description}
          credential={p?.credential}
          refusal={p && refusalOf(p, spawner)}
        />
      );
    },
    [valid, spawner],
  );
  return (
    <Section id="spawning" title="Spawning">
      <ListField
        field="maySpawn"
        label="May spawn"
        noun="profile"
        format={format}
        rowCheck={rowCheck}
        empty={
          <p className="px-2 py-1.5 text-sm text-muted-foreground">{CONFIG_COPY.spawningOff}</p>
        }
        labelAction={(slot) => (
          <SpawnPicker
            slot={slot}
            valid={valid}
            spawner={spawner}
            fullAccess={fullAccess}
            picked={picked}
            isPending={q.isPending}
            isError={q.isError}
          />
        )}
      />
    </Section>
  );
}

/** The spawner as the agent's own agent.yaml says it; undefined while its harness isn't known (nothing is checked). */
function spawnerOf(yaml: unknown): Spawner | undefined {
  if (!isRec(yaml)) return undefined;
  const harness = harnessIdSchema.safeParse(yaml.harness);
  return harness.success ? { harness: harness.data } : undefined;
}

function ProfileRowText({
  name,
  description,
  credential,
  refusal,
}: {
  name: string;
  description?: string | undefined;
  /** The credential the profile names: spawned agents use it (the saved row says so, like the picker's note). */
  credential?: string | undefined;
  refusal?: SpawnRefusal | null | undefined;
}) {
  return (
    <span className="grid">
      <span className="font-mono text-[0.8125rem] [overflow-wrap:anywhere]">{name}</span>
      {description ? (
        <span className="text-[0.8125rem] text-muted-foreground">
          <UntrustedProse text={description} />
        </span>
      ) : null}
      {credential ? (
        <span className="text-[0.8125rem] text-muted-foreground">
          They use credential {credential}.
        </span>
      ) : null}
      {refusal ? <RefusalNote refusal={refusal} link /> : null}
    </span>
  );
}

/** The "Allow profiles…" Multi-pick over `valid`, with the consent note of the highlighted profile. */
export function SpawnPicker({
  slot,
  valid,
  spawner,
  fullAccess,
  picked,
  isPending,
  isError,
}: {
  slot: AddSlot;
  valid: ReadonlyMap<string, ProfileSummary>;
  /** The agent that would spawn them: each option is checked against it (spec §17.6). Unknown, nothing is. */
  spawner?: Spawner | undefined;
  /** Whether a profile runs locally with full access (its option carries the badge, spec §17.1a). */
  fullAccess: (p: ProfileSummary) => boolean;
  /** The profiles already allowed. */
  picked: readonly string[];
  isPending: boolean;
  isError: boolean;
}) {
  const options = useMemo(
    () =>
      [...valid.values()].map(
        (t): ComboOption => ({
          value: t.name,
          label: t.name,
          keywords: [t.description, t.displayName],
          ...(refusalOf(t, spawner) ? { describedBy: refusalId(t.name) } : {}),
        }),
      ),
    [valid, spawner],
  );
  const renderOption = useCallback(
    (o: ComboOption) => {
      const p = valid.get(o.value);
      return p ? (
        <ProfileOptionText p={p} refusal={refusalOf(p, spawner)} fullAccess={fullAccess(p)} />
      ) : (
        o.label
      );
    },
    [valid, spawner, fullAccess],
  );
  // The footer says what spawning ONE profile adds (`consentNote`, derived here from the summary: its secrets, the
  // kits' included, its credential and permissions): the highlighted option's (hover or arrow keys), else the last
  // one picked (the highlight is cleared by a pick and when the popover closes). A refusal for it reads first.
  const [highlighted, setHighlighted] = useState("");
  const shownName = highlighted || picked[picked.length - 1] || "";
  const shown = valid.get(shownName);
  const refusal = shown ? refusalOf(shown, spawner) : null;
  const text = shown ? consentNote(shown, spawner?.harness) : null;
  const footer =
    refusal || text ? (
      <div className="grid gap-1 border-t border-border px-3 py-2 text-xs text-muted-foreground">
        {refusal ? <RefusalNote refusal={refusal} /> : null}
        {text ? <p>{text}</p> : null}
      </div>
    ) : undefined;
  const label = picked.length === 0 ? CONFIG_COPY.allowProfiles : CONFIG_COPY.addProfile;
  return (
    <PickAddMany
      slot={slot}
      label={label}
      options={options}
      emptyText={pickEmpty({ isPending, isError }, "No profiles to allow.")}
      renderOption={renderOption}
      footer={footer}
      onHighlight={setHighlighted}
      picked={picked}
      trigger={
        <Button
          type="button"
          variant="ghost"
          inForm
          id={slot.id}
          aria-describedby={slot.describedBy}
          aria-invalid={slot.invalid || undefined}
        >
          <Plus aria-hidden="true" data-icon="inline-start" />
          {label}
        </Button>
      }
    />
  );
}
