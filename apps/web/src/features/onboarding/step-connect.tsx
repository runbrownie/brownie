import { type CredentialSummary, HARNESSES, type HarnessId } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { OnboardingConnect } from "@/features/onboarding/onboarding-connect";
import type { OnboardingSearch } from "@/features/onboarding/onboarding-page";
import { principalsQueryOptions } from "@/features/principals/api";
import { credentialsQueryOptions } from "@/features/settings/api";
import { codexSignInQueryOptions } from "@/features/settings/codex-sign-in/api";
import { LIVE_STATES } from "@/features/settings/codex-sign-in/use-codex-sign-in";
import { isLiveCreate, signInQueryOptions } from "@/features/settings/sign-in/api";

/** Design §3.1: who the account serves and that it is shared (Or: credentials stay shared). */
export const STEP_ONE_HELP =
  "Your Chief of Staff and the agents you build run on this account. Everyone on this team can use it.";
/** Step 1's help while a Google row is shown (CPO, PR 7 round 1): a Google sign-in is only for its adder's agents. */
export const STEP_ONE_HELP_WITH_GOOGLE =
  "Your Chief of Staff and the agents you build run on this account. Everyone on this team can use it, except a Google account, which is only for your agents.";
/** Design §3.2: "Add my own" still adds a team-wide credential. */
const SHARED_NOTE = "Shared with everyone on this team";
/** Add my own's note while a Google sign-in is offered (M3 own-only): step 1's scoped help sentence (CPO, PR 7). */
const SHARED_NOTE_WITH_GOOGLE =
  "Everyone on this team can use it, except a Google account, which is only for your agents.";

/** The account a harness's credential is, by the name the person signed in with (design §3.1, §3.2). */
const ACCOUNT_OF: Record<Exclude<HarnessId, "antigravity">, string> = {
  claude: "Claude",
  codex: "Codex",
};

/** What the team radio offers, named by the credential's kind where its harness has two (TL, PR 7 round 1). */
function accountLabel(c: Pick<CredentialSummary, "harness" | "kind">): string {
  if (c.harness === "antigravity") return c.kind === "google" ? "Google account" : "Gemini API key";
  return `${ACCOUNT_OF[c.harness]} account`;
}

/**
 * A credential step 1 offers as the team's account: one that wasn't rejected, and never a Google sign-in, which only
 * its adder's agents may use (M3, built to the own-only reading: team API keys only, spec §8).
 */
export const teamOffered = (c: CredentialSummary) => !c.rejected && c.kind !== "google";

/**
 * Step 1's preselection (spec §7.2, §7.4): the credential named in the address, then the newest the viewer added, then
 * the first.
 */
export function preselect(
  credentials: readonly CredentialSummary[],
  named: string | undefined,
  me: string,
): string | undefined {
  if (named !== undefined && credentials.some((c) => c.name === named)) return named;
  const mine = credentials
    .filter((c) => c.createdBy === me)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  return mine?.name ?? credentials[0]?.name;
}

/** Who added the credential, for "Added by <name>" (design §3.2): the person's name, never an email; "you" for the
 *  signed-in human; undefined when nobody is recorded or the adder isn't known (yet, or visible). */
function useAddedBy(createdBy: string | null | undefined, me: string): string | undefined {
  const someoneElse = createdBy != null && createdBy !== me;
  const { data } = useQuery({ ...principalsQueryOptions, enabled: someoneElse });
  if (createdBy == null) return undefined;
  if (!someoneElse) return "you";
  return [...(data?.byRef.values() ?? [])].find((p) => p.kind === "human" && p.id === createdBy)
    ?.name;
}

/** Design §3.3 Connected: a check and the account, and Continue as the primary, focused. It never advances itself. */
function Connected({ credential, onContinue }: { credential: string; onContinue(): void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className="grid gap-6">
      <p role="status" className="flex items-center gap-2 text-sm">
        <Check aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">Connected as {credential}</span>
      </p>
      <Button ref={ref} className="w-full sm:w-auto sm:justify-self-start" onClick={onContinue}>
        Continue
      </Button>
    </div>
  );
}

/**
 * Step 1's body (spec §7.4): with no usable credential, the methods; otherwise a radio group between the team's
 * account (preselected) and "Add my own", which reveals the methods. Continue goes to step 2 with the credential.
 */
export function StepConnectBody({
  credentials,
  search,
  me,
  googleOffered,
}: {
  credentials: readonly CredentialSummary[];
  search: OnboardingSearch;
  me: { id: string; handle: string };
  /** A Google row is among Add my own's methods: its note can't call everything it adds shared. */
  googleOffered: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const ids = useId();
  const usableOnes = credentials.filter(teamOffered);
  const [connected, setConnected] = useState<string>();
  // Decided by the list the step opened with, as the heading is: a first account connecting refetches the list, and
  // the radios must not flash in before Connected (the sign-in's own fetch is what reports it).
  const [choosing] = useState(() => usableOnes.length > 0);
  // A sign-in this person left running opens on "Add my own", so its waiting state shows again (spec §7.4 Refresh).
  const [choice, setChoice] = useState<"shared" | "own">(() => {
    const claude = qc.getQueryData(signInQueryOptions.queryKey);
    const codex = qc.getQueryData(codexSignInQueryOptions.queryKey)?.attempt;
    const live =
      (claude !== undefined && isLiveCreate(claude)) ||
      (codex != null && codex.purpose === "create" && LIVE_STATES.has(codex.state));
    return live ? "own" : "shared";
  });
  const [picked, setPicked] = useState<string>();
  const selected =
    picked !== undefined && usableOnes.some((c) => c.name === picked)
      ? picked
      : preselect(usableOnes, search.credential, me.id);
  const current = usableOnes.find((c) => c.name === selected);
  // "Added by" belongs to the team radio: it describes the radio only when the line is drawn.
  const addedBy = useAddedBy(current?.createdBy, me.id);
  const go = (credential: string) =>
    void navigate({
      to: "/onboarding",
      search: { step: 2, credential, ...(search.next ? { next: search.next } : {}) },
    });

  if (connected !== undefined)
    return <Connected credential={connected} onContinue={() => go(connected)} />;
  const connect = (
    <OnboardingConnect
      existing={credentials.map((c) => c.name)}
      handle={me.handle}
      onConnected={(c) => {
        // Every method lands here (key, Claude, ChatGPT). Step 2 reads the cached list: it must hold the new
        // credential before Continue, or step 2 finds no such name and sends the person back here.
        qc.setQueryData(credentialsQueryOptions.queryKey, (old) => [
          ...(old ?? []).filter((x) => x.name !== c.name),
          c,
        ]);
        void qc.invalidateQueries({ queryKey: credentialsQueryOptions.queryKey });
        setConnected(c.name);
      }}
    />
  );
  if (!choosing || !usableOnes.length || selected === undefined) return connect;

  const harnesses = new Set(usableOnes.map((c) => c.harness));
  const mixed = harnesses.size > 1;
  // One harness: the selected credential names it (Antigravity's two kinds read differently).
  const teamLabel =
    mixed || !current ? "Use a team account" : `Use the team's ${accountLabel(current)}`;
  return (
    <div className="grid gap-6">
      <div className="grid gap-3">
        <RadioGroup
          aria-label="AI account"
          value={choice}
          onValueChange={(v) => setChoice(v as "shared" | "own")}
          className="gap-3"
        >
          <div className="grid gap-1.5">
            <label htmlFor={`${ids}-team`} className="flex items-center gap-2 text-sm">
              {/* "Added by" belongs to this radio: heard with it, though it sits under the Select. */}
              <RadioGroupItem
                id={`${ids}-team`}
                value="shared"
                aria-describedby={addedBy ? `${ids}-added-by` : undefined}
              />
              {teamLabel}
            </label>
            <div className="grid gap-1.5 pl-6">
              {usableOnes.length > 1 ? (
                <Select
                  value={selected}
                  onValueChange={(v) => {
                    setPicked(v);
                    setChoice("shared");
                  }}
                >
                  <SelectTrigger aria-label="Team account">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {usableOnes.map((c) => (
                      <SelectItem
                        key={c.name}
                        value={c.name}
                        textValue={c.name}
                        description={mixed ? HARNESSES[c.harness].label : undefined}
                      >
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              {addedBy ? (
                <p
                  id={`${ids}-added-by`}
                  className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
                >
                  Added by {addedBy}
                </p>
              ) : null}
            </div>
          </div>
          <label htmlFor={`${ids}-own`} className="flex items-center gap-2 text-sm">
            <RadioGroupItem id={`${ids}-own`} value="own" aria-describedby={`${ids}-shared`} />
            Add my own
          </label>
        </RadioGroup>
        <p
          id={`${ids}-shared`}
          className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
        >
          {googleOffered ? SHARED_NOTE_WITH_GOOGLE : SHARED_NOTE}
        </p>
      </div>
      {choice === "own" ? (
        connect
      ) : (
        <Button className="w-full sm:w-auto sm:justify-self-start" onClick={() => go(selected)}>
          Continue
        </Button>
      )}
    </div>
  );
}
