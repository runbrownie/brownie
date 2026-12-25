import { type HarnessId, harnessIdSchema } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { credentialsQueryOptions, harnessesQueryOptions } from "@/features/settings/api";
import { usePickableCredentials } from "@/features/settings/pickable-credentials";
import { usePref } from "@/lib/prefs";

export type HarnessOption = {
  id: HarnessId;
  label: string;
  status: "ready" | "signed-out" | "not-installed";
  credentialCount: number;
};

const LAST_KEY = "bwn-last-harness";

function parseLast(raw: string): HarnessId | undefined {
  const parsed = harnessIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The harnesses a form can offer, with their credential status, and the one it should preselect: the last used when
 * it is installed, else the first installed one with a credential, else the first installed one. `options` is
 * undefined until both the harness and credential lists are in.
 */
export function useHarnessOptions(): {
  options: HarnessOption[] | undefined;
  /** Both lists are still on their way (a failed one is not pending: the form then goes on without options). */
  pending: boolean;
  usable: HarnessOption[];
  preferred: HarnessId | undefined;
  remember(id: HarnessId): void;
} {
  const harnesses = useQuery(harnessesQueryOptions);
  // Only what the person can pick counts: another person's Google sign-in doesn't (spec §16 M3).
  const pickable = usePickableCredentials();
  const credentials = useQuery({ ...credentialsQueryOptions, select: pickable });
  const [last, setLast] = usePref<HarnessId | undefined>(LAST_KEY, undefined, parseLast);

  const options = useMemo<HarnessOption[] | undefined>(() => {
    if (!harnesses.data || !credentials.data) return undefined;
    return harnesses.data.map((h) => {
      const credentialCount = credentials.data.filter((c) => c.harness === h.id).length;
      const status = !h.installed ? "not-installed" : credentialCount > 0 ? "ready" : "signed-out";
      return { id: h.id, label: h.label, status, credentialCount };
    });
  }, [harnesses.data, credentials.data]);

  const usable = useMemo(
    () => (options ?? []).filter((o) => o.status !== "not-installed"),
    [options],
  );

  const preferred = useMemo<HarnessId | undefined>(() => {
    if (last && usable.some((o) => o.id === last)) return last;
    return usable.find((o) => o.credentialCount > 0)?.id ?? usable[0]?.id;
  }, [last, usable]);

  return {
    options,
    pending: harnesses.isPending || credentials.isPending,
    usable,
    preferred,
    remember: setLast,
  };
}
