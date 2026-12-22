import type { HarnessId } from "@brownie/shared";
import type { ReactNode } from "react";
import { HarnessLogo } from "@/components/harness-logo";
import type { ComboOption } from "@/components/ui/combobox";
import { UntrustedProse } from "@/components/untrusted-text";
import { FullAccessBadge } from "@/features/agents/sandbox-risk";

/** The help under a profile's folder name: names are permanent (spec §18a), only the display name is edited. */
export const FOLDER_NAME_HELP = "Can't be changed later.";

/** A profile's display name with its permanent folder name in mono beneath (spec §13.5). The list, editor and
 *  sheet share it; `label` is the display name, as plain text, the row's link, or the editor's input. */
export function ProfileName({ name, label }: { name: string; label: ReactNode }) {
  return (
    <span className="grid min-w-0 gap-0.5">
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
      <span className="min-w-0 font-mono text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]">
        {name}
      </span>
    </span>
  );
}

/** The folder name as a permanent line (spec §13.5, §18a): mono, with "Can't be changed later." and no Change. */
export function PermanentName({ name, id }: { name: string; id?: string }) {
  return (
    <p
      id={id}
      className="flex flex-wrap items-baseline gap-x-2 text-[0.8125rem] leading-[1.125rem]"
    >
      <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{name}</span>
      <span className="text-muted-foreground">{FOLDER_NAME_HELP}</span>
    </p>
  );
}

/** A profile picker's option (New agent's Start from, New profile's Copy from): the harness mark when it has one, the
 *  display name, then the description (the option's first keyword), muted (spec §13.1). A stable renderer, not a
 *  closure per option. */
export const renderProfileOption = (o: ComboOption, fullAccess = false, harness?: HarnessId) => (
  <span className="flex min-w-0 items-start gap-2">
    {harness ? <HarnessLogo id={harness} className="mt-0.5 shrink-0" /> : null}
    <span className="grid min-w-0">
      <span className="whitespace-normal [overflow-wrap:anywhere]">{o.label}</span>
      {o.keywords?.[0] ? (
        <span className="text-xs whitespace-normal text-muted-foreground">
          <UntrustedProse text={o.keywords[0]} />
        </span>
      ) : null}
      {fullAccess ? <FullAccessBadge /> : null}
    </span>
  </span>
);
