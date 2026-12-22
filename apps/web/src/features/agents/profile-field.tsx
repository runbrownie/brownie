import {
  type HarnessId,
  isStrictEnvDisplayName,
  type ProfileConfig,
  type ProfileIssue,
} from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import {
  type FocusEvent,
  Fragment,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FieldShell } from "@/components/field-shell";
import { Combobox, type ComboOption } from "@/components/ui/combobox";
import { visibleControls } from "@/components/untrusted-text";
import { secretNotSet } from "@/features/config/messages";
import { renderProfileOption } from "@/features/profiles/profile-name";
import { type InlineAdd, InlineAddTrigger } from "@/features/sheets/inline-add";
import { LibrarySkillLink } from "@/features/skills/skill-link";

/** A profile `secrets:` entry whose key names no secret: the env name it sets, and the key to create. */
export type MissingSecret = { env: string; key: string };

export type ProfileOption = {
  name: string;
  displayName: string;
  description: string;
  errors: number;
  /** Absent only when profile.yaml doesn't parse. */
  harness?: HarnessId | undefined;
};

const linkClass =
  "text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring";

const BLANK: ComboOption = { value: "", label: "Blank", fixed: true };
const BLANK_HELP = "Blank: set its role later in Configure.";
const NO_DESCRIPTION = "No description.";

/**
 * New agent's Start from (spec §13.1) on `FieldShell`: a Combobox of every profile of every harness, each option showing
 * the harness mark, the display name and the description as the second line, and a fixed `Blank` option; profiles with errors are listed
 * disabled. It is not rendered when no profile exists, so there is never an empty picker. With every profile broken,
 * a link to fix them stands in. `onBlur` runs when the trigger loses focus with the list closed (with its event), and
 * when the list closes (after the pick has rendered, with none).
 */
export function ProfileField({
  value,
  onChange,
  profiles,
  error,
  onBlur,
  describedBy,
  fullAccess,
  children,
}: {
  value: string;
  onChange(name: string): void;
  profiles: ProfileOption[];
  error?: string;
  onBlur?(e?: FocusEvent): void;
  /** Extra ids describing the trigger (the summary below it). */
  describedBy?: string;
  /** The profiles that run on a runner that isn't sandboxed, of a harness for which that widens access: their option carries the badge. */
  fullAccess?: ReadonlySet<string>;
  /** Below the field: the chosen profile's summary. */
  children?: ReactNode;
}) {
  const [listOpen, setListOpen] = useState(false);
  const opened = useRef(false);
  // Opening the Combobox moves focus into its filter, so the trigger blurs on open: validate when the list closes,
  // once the chosen value has rendered. An effect, not the close handler: the close fires before the pick renders, and
  // this is the only moment the field has been left with its final value. No event, so the hook counts it as a blur.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the list closes
  useEffect(() => {
    if (listOpen || !opened.current) return;
    opened.current = false;
    onBlur?.();
  }, [listOpen]);

  const ready = profiles.filter((p) => p.errors === 0);
  const broken = profiles.filter((p) => p.errors > 0);
  const options = useMemo(
    () => [
      BLANK,
      ...profiles.map(
        (p): ComboOption =>
          p.errors > 0
            ? { value: p.name, label: `${p.name} (has errors)`, disabled: true }
            : {
                value: p.name,
                label: p.displayName || p.name,
                keywords: [p.description, p.name],
              },
      ),
    ],
    [profiles],
  );
  if (profiles.length === 0) return null;
  const harnessOf = new Map(profiles.map((p) => [p.name, p.harness]));
  const picked = ready.some((p) => p.name === value);
  // The picked profile's description is the help line under the select, wrapping, never cut. Profile text is
  // untrusted: its invisible and bidi characters show as tokens.
  const description = visibleControls(
    profiles.find((p) => p.name === value)?.description?.trim() ?? "",
  );
  return (
    <FieldShell
      name="profile"
      label="Start from"
      plainLabel={ready.length === 0}
      error={error}
      help={picked ? description || NO_DESCRIPTION : BLANK_HELP}
      describedBy={describedBy}
      below={children}
    >
      {(a) =>
        ready.length === 0 ? (
          <p
            id={a.id}
            tabIndex={-1}
            aria-describedby={a.describedBy}
            aria-invalid={a.invalid || undefined}
            className="text-[0.8125rem] text-muted-foreground"
          >
            No profile is ready: fix the errors in{" "}
            {broken.length === 1 ? (
              <Link
                to="/profiles/$name"
                params={{ name: broken[0]?.name ?? "" }}
                className={`font-mono ${linkClass}`}
              >
                {broken[0]?.name}
              </Link>
            ) : (
              <Link to="/profiles" className={linkClass}>
                {broken.length} profiles
              </Link>
            )}
            .
          </p>
        ) : (
          <Combobox
            id={a.id}
            aria-label="Start from"
            aria-invalid={a.invalid || undefined}
            aria-describedby={a.describedBy}
            // A name no ready profile has (an unknown or broken `profile`) shows as Blank.
            value={picked ? value : ""}
            onValueChange={onChange}
            options={options}
            placeholder="Blank"
            emptyText="No profile matches."
            renderOption={(o) =>
              renderProfileOption(o, fullAccess?.has(o.value), harnessOf.get(o.value))
            }
            onOpen={() => {
              opened.current = true;
              setListOpen(true);
            }}
            onClose={() => setListOpen(false)}
            onBlur={(e) => !listOpen && onBlur?.(e)}
          />
        )
      }
    </FieldShell>
  );
}

/** What the chosen profile brings that no field shows (its description is the select's help line): its skills and
 *  secrets, then the warnings that would stop its agents starting: the validator's runner warning and secrets that aren't set, each with "Add secret" (§7.3)
 *  when the form can stack that sheet. */
export function ProfileSummary({
  config,
  issues,
  missingSecrets,
  addSecret,
  secretForm,
}: {
  config: ProfileConfig;
  issues: ProfileIssue[];
  missingSecrets: MissingSecret[];
  /** The inline Add secret: each missing secret opens it with its name; `secretForm` is the open form. */
  addSecret?: InlineAdd;
  secretForm?: ReactNode;
}) {
  const runnerWarnings = issues
    .filter((i) => i.severity === "warning" && i.path === "runner")
    .map((i) => i.message);
  // Only names plain enough to echo (spec §6): a token pasted as a name is never shown.
  const shownSecretEnvs = Object.keys(config.secrets).filter(isStrictEnvDisplayName).sort();
  // The runner and model are the form's own fields; what is left is what no field shows.
  const parts = [
    config.skills.length > 0 && (
      <>
        skills:{" "}
        {config.skills.map((n, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a profile may list a name twice
          <Fragment key={i}>
            {i > 0 && ", "}
            <LibrarySkillLink name={n} isolate />
          </Fragment>
        ))}
      </>
    ),
    shownSecretEnvs.length > 0 && `secrets: ${shownSecretEnvs.join(", ")}`,
  ].filter(Boolean);
  // Nothing to say: no empty box, so no dead gap under the field.
  if (
    parts.length === 0 &&
    runnerWarnings.length === 0 &&
    missingSecrets.length === 0 &&
    !secretForm
  )
    return null;
  const joined = parts.map((part, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of fragments
    <Fragment key={i}>
      {i > 0 && " · "}
      {part}
    </Fragment>
  ));
  return (
    <div id="profile-summary" className="grid gap-1 text-[0.8125rem] leading-[1.125rem]">
      {parts.length > 0 && <p className="text-muted-foreground">{joined}</p>}
      {runnerWarnings.map((w) => (
        <Warning key={w}>{w}</Warning>
      ))}
      {missingSecrets.map((s) => (
        <Warning
          key={s.env}
          action={
            addSecret && (
              // Seeds the display name with the key, so the derived key is the one the profile names.
              <InlineAddTrigger add={addSecret} seed={{ name: s.key }}>
                Add secret
              </InlineAddTrigger>
            )
          }
        >
          <MissingSecretLine env={s.env} /> The agent won't start until you add it.
        </Warning>
      ))}
      {secretForm}
    </div>
  );
}

/** "Secret for GH_TOKEN isn't set." through the shared line, which echoes only a strictly plain env name (spec §6). */
export function MissingSecretLine({ env }: { env: string }) {
  const line = secretNotSet(env);
  return <>{line.endsWith(".") ? line : `${line}.`}</>;
}

function Warning({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-start gap-1.5">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">{children}</span>
      {action && <span className="-my-1 shrink-0">{action}</span>}
    </div>
  );
}
