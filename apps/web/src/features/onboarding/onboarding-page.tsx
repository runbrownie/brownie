import type { CredentialSummary } from "@brownie/shared";
import { type UseQueryResult, useIsMutating, useQuery } from "@tanstack/react-query";
import { Link, Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { onboardingQueryOptions } from "@/features/onboarding/api";
import { OnboardingFrame, type StepState } from "@/features/onboarding/onboarding-frame";
import {
  STEP_ONE_HELP,
  STEP_ONE_HELP_WITH_GOOGLE,
  StepConnectBody,
  teamOffered,
} from "@/features/onboarding/step-connect";
import { STEP_MEET_FINISHING, StepMeetBody } from "@/features/onboarding/step-meet";
import { agySignInQueryOptions } from "@/features/settings/agy-sign-in/api";
import { credentialsQueryOptions } from "@/features/settings/api";
import { codexSignInQueryOptions } from "@/features/settings/codex-sign-in/api";
import { usePickableCredentials } from "@/features/settings/pickable-credentials";
import { signInQueryOptions } from "@/features/settings/sign-in/api";
import { sessionQueryOptions } from "@/lib/session";

export type OnboardingSearch = {
  step?: 1 | 2 | undefined;
  credential?: string | undefined;
  next?: string | undefined;
};

/** One state for the queries a step needs: loading until every one has settled, failed when a required one did. */
function stepState(required: UseQueryResult[], settled: UseQueryResult[] = []): StepState {
  if (required.some((q) => q.isError)) return "error";
  if ([...required, ...settled].some((q) => q.isPending)) return "loading";
  return "ready";
}
const retry = (qs: UseQueryResult[]) => {
  for (const q of qs) if (q.isError) void q.refetch();
};

/** A credential step 2 can run with: it exists and wasn't rejected. */
const usable = (c: CredentialSummary) => !c.rejected;

/** Step 2's credential (spec §7.2): the named one when usable, else (none named) the first usable one that isn't a
 *  Google sign-in (M3 own-only: it is only for its owner's agents, never picked for them); undefined sends the user
 *  to step 1. The named path keeps the person's own just-connected Google sign-in. */
export function stepTwoCredential(
  credentials: readonly CredentialSummary[],
  named: string | undefined,
): string | undefined {
  if (named !== undefined) {
    const c = credentials.find((x) => x.name === named);
    return c && usable(c) ? c.name : undefined;
  }
  return credentials.find((c) => usable(c) && c.kind !== "google")?.name;
}

export function OnboardingPage({ search }: { search: OnboardingSearch }) {
  return search.step === 2 ? <StepMeet search={search} /> : <StepConnect search={search} />;
}

/** Step 1's headings (design §3.1, §3.2): a first account to connect, or a choice among the team's. */
const CONNECT_HEADING = "Connect your AI account";
const CHOOSE_HEADING = "Which AI account should it use?";

/** Step 1: Connect your AI account (spec §7.4). */
function StepConnect({ search }: { search: OnboardingSearch }) {
  // The team's accounts on offer: never another person's Google sign-in (spec §16 M3).
  const pickable = usePickableCredentials();
  const credentials = useQuery({ ...credentialsQueryOptions, select: pickable });
  // Decided by the first list this step sees, so connecting the first account doesn't retitle the page under the
  // person (the body keeps its methods too).
  const [choosing, setChoosing] = useState<boolean>();
  if (choosing === undefined && credentials.data) setChoosing(credentials.data.some(teamOffered));
  // The live attempts decide whether the step opens on its rows or on Waiting, so it never draws Idle first (§7.3).
  // A failed GET reads as no attempt, as in Settings.
  const claude = useQuery(signInQueryOptions);
  const codex = useQuery(codexSignInQueryOptions);
  // The Google row shows only where agy can sign in: the help names it only then. Its first answer is waited for,
  // so the help never changes under the person; only the first, as the rows' own mount refetches a failed GET (an
  // errored query refetches as pending), which would unmount them again.
  const agy = useQuery(agySignInQueryOptions);
  // The route's guard has loaded the session before this renders.
  const me = useQuery(sessionQueryOptions).data?.user;
  return (
    <OnboardingFrame
      step={1}
      heading={choosing ? CHOOSE_HEADING : CONNECT_HEADING}
      // The help line belongs to the first account only: choosing among the team's has none (spec §7.3).
      help={choosing ? undefined : agy.data?.available ? STEP_ONE_HELP_WITH_GOOGLE : STEP_ONE_HELP}
      state={stepState([credentials], [claude, codex, ...(agy.isFetched ? [] : [agy])])}
      onRetry={() => retry([credentials])}
    >
      {credentials.data && me ? (
        <StepConnectBody
          credentials={credentials.data}
          search={search}
          me={me}
          googleOffered={agy.data?.available === true}
        />
      ) : null}
    </OnboardingFrame>
  );
}

/** Step 2: Meet your Chief of Staff (spec §7.5). */
function StepMeet({ search }: { search: OnboardingSearch }) {
  const pickable = usePickableCredentials();
  const credentials = useQuery({ ...credentialsQueryOptions, select: pickable });
  const live = credentials.data
    ? stepTwoCredential(credentials.data, search.credential)
    : undefined;
  // A create refused as rejected reloads the list, which then marks this credential unusable: step 2 stays, with its
  // alert and the focused link back, until the person leaves it (spec §7.5).
  const [rejected, setRejected] = useState<string>();
  const credential = live ?? rejected;
  const preview = useQuery({
    ...onboardingQueryOptions(credential ?? ""),
    enabled: credential !== undefined,
  });
  // While Start (or Skip) is under way, Back is disabled-shaped and goes nowhere (spec §7.5 Pending).
  const finishing = useIsMutating({ mutationKey: STEP_MEET_FINISHING }) > 0;
  // Only a settled, fresh list sends the person back: a cached one may predate the credential step 1 just added.
  if (credentials.isSuccess && !credentials.isFetching && credential === undefined)
    return <Navigate to="/onboarding" search={search.next ? { next: search.next } : {}} replace />;
  const back = (
    <Link
      to="/onboarding"
      search={{
        ...(live ? { credential: live } : {}),
        ...(search.next ? { next: search.next } : {}),
      }}
      aria-disabled={finishing || undefined}
      onClick={(e) => {
        if (finishing) e.preventDefault();
      }}
      className="relative hit-40 mb-3 inline-block text-[0.8125rem] leading-[1.125rem] text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:hover:text-muted-foreground"
    >
      <span aria-hidden>← </span>Back
    </Link>
  );
  return (
    <OnboardingFrame
      step={2}
      heading="Meet your Chief of Staff"
      back={back}
      state={stepState([credentials, preview])}
      onRetry={() => retry([credentials, preview])}
    >
      {credential && preview.data ? (
        <StepMeetBody
          credential={credential}
          initial={preview.data}
          search={search}
          onRejected={() => setRejected(credential)}
        />
      ) : null}
    </OnboardingFrame>
  );
}
