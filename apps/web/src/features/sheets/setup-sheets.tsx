import type { QueryKey } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { notify } from "@/components/ui/toaster";
import { GOOGLE_SIGN_IN_MSG } from "@/features/settings/agy-sign-in/google-sign-in";
import { credentialsQueryOptions, secretsQueryOptions } from "@/features/settings/api";
import { AddCredentialForm } from "@/features/settings/forms/add-credential-form";
import { AddSecretForm } from "@/features/settings/forms/add-secret-form";
import { refreshList, withItem, withSecret, writeToList } from "./add-to-list";
import { draftGeneration } from "./drafts";
import type { BodyProps } from "./sheet-bodies";
import { completeChild } from "./sheet-store";

/**
 * The top-level Add credential and Add secret sheets (a page opens them for a result; a secret's name is its key): Settings' forms in the sheet frame.
 * On success the item joins its list's cache, then the parent gets the name (`completeChild` drops it when that
 * parent instance has closed, and closes this child when it is still the open one), then the list refetches.
 * Nothing at all happens after a sign-out (the draft generation moved): the item belongs to the old session.
 */
function useFinish(sheetId: number) {
  const qc = useQueryClient();
  // This child's session: a sign-out closes every sheet and bumps the generation.
  const [generation] = useState(draftGeneration);
  return async <T,>(queryKey: QueryKey, add: (old: T) => T, name: string) => {
    if (draftGeneration() !== generation) return;
    await writeToList(qc, queryKey, add);
    if (draftGeneration() !== generation) return;
    completeChild(sheetId, name);
    refreshList(qc, queryKey);
  };
}

const names = (list: { name: string }[] | undefined) => list?.map((x) => x.name) ?? [];

export function AddCredentialSheet({ sheetId, close }: BodyProps<{ kind: "add-credential" }>) {
  const credentials = useQuery(credentialsQueryOptions);
  const finish = useFinish(sheetId);
  return (
    <AddCredentialForm
      pick
      frame="sheet"
      existing={names(credentials.data)}
      onCancel={close}
      onDone={(c, signedInAs) => {
        // The sheet closes on success: a Google sign-in's account shows once, in a toast.
        if (signedInAs) notify({ text: GOOGLE_SIGN_IN_MSG.signedInAs(signedInAs) });
        void finish(credentialsQueryOptions.queryKey, withItem(c), c.name);
      }}
    />
  );
}

export function AddSecretSheet({
  spec,
  sheetId,
  close,
}: BodyProps<{ kind: "add-secret"; name: string }>) {
  const secrets = useQuery(secretsQueryOptions);
  const finish = useFinish(sheetId);
  return (
    <AddSecretForm
      frame="sheet"
      initialName={spec.name}
      existing={secrets.data?.map((s) => s.key) ?? []}
      onCancel={close}
      onDone={(s) => void finish(secretsQueryOptions.queryKey, withSecret(s), s.key)}
    />
  );
}
