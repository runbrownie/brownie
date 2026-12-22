import type { AgentSummary } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { AttributedSender } from "@/components/attributed-sender";
import { MiddleTruncate } from "@/components/middle-truncate";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentName } from "@/features/agents/agent-tree";
import { useAgent, useEndedAgent } from "@/features/agents/use-agent-index";
import { useOwnerLabel, usePrincipal } from "@/features/principals/use-principal";
import { DeletedName } from "@/features/sessions/deleted-name";
import { displayLabel } from "@/features/sessions/label";
import { cn } from "@/lib/utils";

export type AgentChipAgent = Pick<
  AgentSummary,
  "ref" | "handle" | "displayName" | "status" | "kind" | "avatarVersion" | "color" | "session"
>;

type Size = 16 | 20 | 24;

function isTruncated(root: HTMLElement): boolean {
  if (root.scrollWidth > root.clientWidth) return true;
  for (const el of root.querySelectorAll<HTMLElement>("*"))
    if (el.scrollWidth > el.clientWidth) return true;
  return false;
}

/** Wraps a truncating element. At rest it is a plain span; the Radix tooltip mounts only while a
 *  pointer or focus that found the content cut off stays, so a list of chips carries no tooltip roots. With `always`
 *  (the sidebar rows, whose tooltip states the harness and runner) it mounts one Radix tooltip root per row. */
export function TruncTooltip({
  text,
  className,
  dir,
  alsoWhen,
  always,
  children,
}: {
  /** A string, or lines (a session row's brief). */
  text: ReactNode;
  className?: string;
  /** "auto" for names: a right-to-left name sets its own direction (bidi). */
  dir?: "auto";
  /** Another reason to show the tooltip, checked on hover or focus (a chip's hidden handle). */
  alsoWhen?(el: HTMLElement): boolean;
  /** Tooltip whether or not the content is cut off (a sidebar row's facts): it waits the provider's delay, then
   *  neighbours open at once (DESIGN.md → Popovers), unlike the armed tooltip, which opens as it mounts. */
  always?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [armed, setArmed] = useState(false);
  const check = () => {
    const el = ref.current;
    if (el && (isTruncated(el) || alsoWhen?.(el))) setArmed(true);
  };
  const span = (
    // biome-ignore lint/a11y/noStaticElementInteractions: measures on hover/focus only; it adds no interaction
    <span
      ref={ref}
      onPointerEnter={check}
      onFocus={check}
      onPointerLeave={() => setArmed(false)}
      onBlur={() => setArmed(false)}
      dir={dir}
      className={cn("flex min-w-0", className)}
    >
      {children}
    </span>
  );
  if (!armed && !always) return span;
  return (
    // Unmounted on leave or blur, not on close: Radix closes on pointer down, and dropping the
    // trigger then would swallow the click meant for an enclosing link.
    <Tooltip defaultOpen={!always}>
      <TooltipTrigger asChild>{span}</TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}

/** What a chip shows: a full summary, or a projection of one (a speaker index, U3 §7.2). */
export type ChipAgent = {
  ref: string;
  handle: string;
  displayName: string;
  kind?: AgentSummary["kind"];
  avatarVersion?: string | null;
  color?: number | null;
  status?: AgentSummary["status"];
  /** The name is the `@handle` stand-in: never repeat it as the handle. */
  stub?: boolean;
  /** A session's parent: its face is the parent's, with no cache read (a list no cache holds: archived sessions). */
  session?: { parentRef: string; name?: string | null; nameRepeats?: boolean };
};

/** The chip's handle is hidden (a narrow speaker line hides it below 20rem): the name's tooltip
 *  carries it instead. */
const handleHidden = (name: HTMLElement) => {
  // The chip's second line: the name's line comes first.
  const handle = name.closest("[data-chip]")?.children[1];
  return !!handle && handle.getClientRects().length === 0;
};

function ChipView({
  a,
  size,
  showHandle,
  badge,
  link,
  inline,
  handleInTooltip,
  idInHandle,
  className,
  handleClassName,
  afterName,
}: {
  a: ChipAgent;
  size: Size;
  showHandle: boolean;
  badge: boolean;
  link: boolean;
  inline: boolean;
  handleInTooltip: boolean;
  idInHandle: boolean;
  className?: string;
  handleClassName?: string;
  afterName?: ReactNode;
}) {
  const classes = cn(
    "inline-flex min-w-0 items-center gap-1.5",
    !inline && "@max-[24rem]:flex-col @max-[24rem]:items-start @max-[24rem]:gap-0",
    link && "rounded-sm hover:underline",
    className,
  );
  const handleShown = showHandle && !a.stub;
  // The handle without its own line: only in the name's tooltip.
  const tipHandle = handleInTooltip && !handleShown && !a.stub;
  // A row that draws the handle (it ends in the id) adds no id to the name, in the tooltip either.
  const label = idInHandle ? a.displayName : displayLabel(a);
  // Each line is capped at the chip's width: stacked (items-start), a line would otherwise size to
  // its content and the name would never truncate.
  const body = (
    <>
      <span className="flex min-w-0 max-w-full items-center gap-1.5">
        <AgentAvatar
          agentRef={a.ref}
          parentRef={a.session?.parentRef}
          avatarVersion={a.avatarVersion}
          color={a.color ?? null}
          size={size}
          status={badge ? a.status : undefined}
        />
        <TruncTooltip
          text={handleShown || tipHandle ? `${label} @${a.handle}` : label}
          dir="auto"
          className="min-w-[min(8rem,45%)]"
          {...(handleShown
            ? { alsoWhen: handleHidden }
            : tipHandle
              ? { alsoWhen: () => true }
              : {})}
        >
          <AgentName
            agent={{
              displayName: a.displayName,
              kind: a.kind ?? "persistent",
              handle: a.handle,
              session: a.session,
            }}
            idInHandle={idInHandle}
          />
        </TruncTooltip>
        {afterName}
      </span>
      {handleShown ? (
        <TruncTooltip
          text={`@${a.handle}`}
          className={cn(
            "max-w-full font-mono text-muted-foreground",
            !inline && "@max-[24rem]:text-xs",
            handleClassName,
          )}
        >
          <MiddleTruncate text={`@${a.handle}`} />
        </TruncTooltip>
      ) : null}
    </>
  );
  if (link && a.ref)
    return (
      <Link data-chip to="/agents/$ref/chat" params={{ ref: a.ref }} className={classes}>
        {body}
      </Link>
    );
  return (
    <span data-chip className={classes}>
      {body}
    </span>
  );
}

type ChipProps = {
  size?: Size;
  showHandle?: boolean;
  badge?: boolean;
  /** Wrap the chip in a link to the agent's page. Never inside another link (a task-list row). */
  link?: boolean;
  className?: string;
  /** Extra classes for the `@handle` (a speaker line hides it below a 20rem container). */
  handleClassName?: string;
  /** Name and handle stay on one line at any width, truncating (a speaker line); otherwise the
   *  chip stacks them below a 24rem container. */
  inline?: boolean;
  /** The handle shows in the name's tooltip, with no line of its own (a list row's chip). */
  handleInTooltip?: boolean;
  /** The handle is drawn on this row and ends in the id, so a repeated name adds no id of its own. */
  idInHandle?: boolean;
  /** Drawn on the name's line, right after it (the Chief of Staff's star). */
  afterName?: ReactNode;
};

/** An agent no list holds (one named by a mention, or by a row from another page): the principals cache names it. */
function UnlistedChip({
  agentRef,
  name,
  ...view
}: ChipProps & { agentRef: string; name?: string }) {
  const p = usePrincipal(agentRef).principal;
  const ownerLabel = useOwnerLabel(agentRef);
  // A Chief of Staff the viewer can't see: its owner label, never "@…" or a link to its pages (vis §5.1).
  if (!p && ownerLabel !== undefined)
    return (
      <AttributedSender
        principalRef={agentRef}
        ownerLabel={ownerLabel}
        size={view.size === 16 ? "row" : "sender"}
        className={view.className}
      />
    );
  // B4 Q117: a deleted session has no page: its stored name, marked, with no "@" and no link.
  if (p?.deleted) return <DeletedName name={p.name} className={view.className} />;
  const handle = p?.handle ?? "…";
  const a: ChipAgent = {
    ref: agentRef,
    handle,
    displayName: name ?? p?.name ?? `@${handle}`,
    stub: !name && !p,
  };
  return <ChipView a={a} {...chipViewProps(view)} />;
}

const chipViewProps = ({
  size = 20,
  showHandle = false,
  badge = false,
  link = false,
  inline = false,
  handleInTooltip = false,
  idInHandle = false,
  className,
  handleClassName,
}: ChipProps) => ({
  size,
  showHandle,
  badge,
  link,
  inline,
  handleInTooltip,
  idInHandle,
  className,
  handleClassName,
});

function RefChip({ agentRef, name, ...props }: ChipProps & { agentRef: string; name?: string }) {
  const live = useAgent(agentRef);
  const ended = useEndedAgent(agentRef);
  const found = live ?? ended;
  if (found) return <ChipView a={found} {...chipViewProps(props)} />;
  return <UnlistedChip agentRef={agentRef} name={name} {...props} />;
}

/** Avatar, display name and optionally the muted `@handle`. Pass the agent when you have it; pass
 *  `agentRef` to resolve it from the cached lists (live, then ended), else the principals cache names it. */
export function AgentChip(
  props: ({ agent: AgentChipAgent | ChipAgent } | { agentRef: string; name?: string }) & ChipProps,
) {
  if ("agent" in props) {
    const {
      agent,
      size = 20,
      showHandle = false,
      badge = false,
      link = false,
      inline = false,
      handleInTooltip = false,
      idInHandle = false,
      className,
      handleClassName,
      afterName,
    } = props;
    return (
      <ChipView
        a={agent}
        size={size}
        showHandle={showHandle}
        badge={badge}
        link={link}
        inline={inline}
        handleInTooltip={handleInTooltip}
        idInHandle={idInHandle}
        className={className}
        handleClassName={handleClassName}
        afterName={afterName}
      />
    );
  }
  return <RefChip {...props} />;
}

export function PrincipalChip({
  principal,
  size,
  link,
}: {
  /** A Chief of Staff the viewer can't see comes `private`: the attributed sender, never a link (vis §5.1). */
  principal:
    | { kind: "agent" | "human"; ref: string; handle: string; deleted?: true }
    | { kind: "agent"; ref: string; private: { ownerLabel: string } };
  size?: Size;
  /** Links an agent to its page; a human has none. */
  link?: boolean;
}) {
  if ("private" in principal)
    return (
      <AttributedSender
        principalRef={principal.ref}
        ownerLabel={principal.private.ownerLabel}
        size={size === 16 ? "row" : "sender"}
      />
    );
  // B4 Q117: a deleted session's handle is its stored name: marked, with no "@" and no link.
  if (principal.deleted) return <DeletedName name={principal.handle} />;
  if (principal.kind === "agent")
    return <AgentChip agentRef={principal.ref} size={size} link={link} />;
  return <span className="min-w-0 truncate">@{principal.handle}</span>;
}
