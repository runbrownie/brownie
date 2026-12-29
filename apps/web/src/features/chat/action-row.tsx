import type { ChatEntry, SensitiveVerb, TaskStatus } from "@brownie/shared";
import { TASK_STATUSES } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { ArrowRight, CircleAlert, type LucideIcon } from "lucide-react";
import { Fragment, memo, type ReactNode, useState } from "react";
import { Mention } from "@/components/mention/mention";
import { Button } from "@/components/ui/button";
import { UntrustedReason, visibleControls } from "@/components/untrusted-text";
import { useOwnerLabel, usePrincipal } from "@/features/principals/use-principal";
import { START_OVER } from "@/features/sessions/copy";
import { STATUS } from "@/features/tasks/status-label";
import {
  ACTION_COPY,
  AGENTS_COPY,
  isAgentsVerb,
  isReviewKey,
  KEY_ICON,
  listPath,
  lowerFirst,
  REVIEW_SECTION,
  REVIEWED,
  subjectPath,
} from "./action-copy";

export type ActionEntry = Extract<ChatEntry, { kind: "action" }>;

const isStatus = (s: string | null): s is TaskStatus =>
  s !== null && (TASK_STATUSES as readonly string[]).includes(s);

/** A row's line box: 28px (an 18px line and 5px above and below), muted 13px, aligned to the message body (the
 *  speaker avatar's column); 2px apart is the caller's gap. A mention chip in it moves to the next line whole: one
 *  broken at a hyphen splits its background across two lines (the shared chip may break, in prose). */
const LINE =
  "group/action flex min-w-0 items-start py-[5px] pr-8 pl-8 text-[0.8125rem] leading-[1.125rem] text-muted-foreground [&_[data-bwn-mention]]:whitespace-nowrap";
/** A link inside a row: medium ink with a resting underline (the text's colour at 40%), so it reads as one on touch
 *  and not by colour alone; a gone subject is medium muted text with none. */
const LINK =
  "rounded-[4px] font-medium text-foreground underline decoration-current/40 underline-offset-2 hover:decoration-current";

/** The 12px glyph, in a box one line tall beside the first line of the text. */
function Glyph({ Icon, className = "" }: { Icon: LucideIcon; className?: string }) {
  return (
    <span aria-hidden="true" className="mr-2 inline-flex h-[1.125rem] shrink-0 items-center">
      <Icon className={`size-3 ${className}`} />
    </span>
  );
}

/**
 * An agent a row names, by ref, after `before` (the row's verb words, with their space): its Mention chip (an archived
 * or terminated one in its ended state, ink-muted with the avatar at 50%), a link to its Chat only when `linked`. One
 * the server confirms it can't name is plain medium muted text, never its ref: a hidden Chief of Staff's owner label,
 * else the handle the row snapshotted when it was written ("@dev"), else "an agent" (after `unnamedBefore` when given:
 * "Created an agent").
 */
function AgentChip({
  principalRef,
  linked,
  snapshot,
  before = "",
  unnamedBefore = before,
}: {
  principalRef: string;
  linked: boolean;
  snapshot: string | null;
  before?: string;
  unnamedBefore?: string;
}) {
  const found = usePrincipal(principalRef);
  const label = useOwnerLabel(principalRef);
  if (found.status !== "unknown")
    return (
      <>
        {before}
        <Mention principalRef={principalRef} interactive={linked} />
      </>
    );
  if (label !== undefined)
    return (
      <>
        {before}
        <UntrustedReason text={label} />
      </>
    );
  if (snapshot !== null)
    return (
      <>
        {before}
        <GoneName text={`@${snapshot}`} />
      </>
    );
  return (
    <>
      {unnamedBefore}
      <span className="font-medium">an agent</span>
    </>
  );
}

/** The trailing arrow of a linked subject, at the end of the sentence: on hover or focus only. Its box is zero wide, so
 *  hidden it adds no space, and showing it never moves the text (it overhangs into the row's right padding). */
const Arrow = () => (
  <span aria-hidden="true" className="inline-flex h-[1.125rem] w-0 items-center align-top">
    <ArrowRight className="ml-0.5 size-3 shrink-0 opacity-0 transition-opacity duration-150 group-focus-within/action:opacity-100 pointer-fine:group-hover/action:opacity-100" />
  </span>
);

/** Whether the row's subject is a link (`Subject`), so its sentence ends with the arrow. */
const subjectLinked = (entry: ActionEntry) =>
  entry.subjectExists &&
  Boolean(ACTION_COPY[entry.verb].shown ?? entry.subject) &&
  subjectPath(entry) !== undefined;

/** A subject name as plain text: medium muted (a gone subject), isolated with its controls shown. */
const GoneName = ({ text }: { text: string }) => (
  <span className="font-medium">
    <UntrustedReason text={text} />
  </span>
);

/** The subject, after `lead` (the row's verb words) when given: an agent as its Mention chip (to its Chat), anything
 *  else as a link to its page or list; plain text, no link, when it no longer exists or the row is a failure (the
 *  caller adds the arrow after a linked one's sentence). A key that says nothing alone takes its noun ("S-3, a
 *  message"); with no key, the noun alone, in the line's weight ("Scheduled a message"). */
function Subject({ entry, linked, lead }: { entry: ActionEntry; linked: boolean; lead?: string }) {
  const { shown, noun } = ACTION_COPY[entry.verb];
  const before = lead === undefined ? "" : `${lead} `;
  const path = subjectPath(entry);
  if (noun !== undefined) {
    if (!entry.subject) return `${before}${noun}`;
    return (
      <>
        {before}
        {linked && path !== undefined ? (
          <Link to={path} className={LINK}>
            <UntrustedReason text={entry.subject} />
          </Link>
        ) : (
          <GoneName text={entry.subject} />
        )}
        , {noun}
      </>
    );
  }
  const text = shown ?? entry.subject;
  if (!text) return lead ?? null;
  if (entry.subjectKind === "agent" && shown === undefined) {
    // A failed create's tried handle is no ref: it is never looked up (it may have a ref's shape).
    if (entry.verb === "agent_created" && entry.failed)
      return (
        <>
          {before}
          <span className="font-medium">@{entry.subject}</span>
        </>
      );
    return (
      <AgentChip
        principalRef={entry.subject}
        linked={linked}
        snapshot={entry.handle}
        before={before}
        // "Created agent an agent" says it twice.
        unnamedBefore={entry.verb === "agent_created" ? before.replace(/ agent $/, " ") : before}
      />
    );
  }
  // A name can be text an agent set (a secret's display name, a folder's name): isolated, its controls shown.
  if (!linked)
    return (
      <>
        {before}
        <GoneName text={text} />
      </>
    );
  return (
    <>
      {before}
      {path === undefined ? (
        // It exists and has no page: a link's ink, without its underline.
        <span className="font-medium text-foreground">
          <UntrustedReason text={text} />
        </span>
      ) : (
        <Link to={path} className={LINK}>
          <UntrustedReason text={text} />
        </Link>
      )}
    </>
  );
}

/** A project's added or removed agents as their chips ("Added [@dev] to "): two are named, the rest counted. The
 *  project follows (`Subject`). */
function AgentsLead({
  verb,
  agents,
}: {
  verb: keyof typeof AGENTS_COPY;
  agents: NonNullable<ActionEntry["agents"]>;
}) {
  const { did, joint } = AGENTS_COPY[verb];
  const rest = agents.length - 2;
  return (
    <>
      {did}
      {agents.slice(0, 2).map((a, i) => (
        <Fragment key={a.ref}>
          {i > 0 && (rest > 0 ? "," : " and")}
          <AgentChip principalRef={a.ref} linked snapshot={a.handle} before=" " />
        </Fragment>
      ))}
      {rest > 0 && ` and ${rest} more`} {joint}{" "}
    </>
  );
}

/** Whom a sensitive change reached: the agent's chip, or the kit (a link to its page) and how many carriers. */
function Target({ entry }: { entry: ActionEntry }) {
  const t = entry.target;
  if (t === null) return null;
  if (t.kind === "agent")
    return (
      <AgentChip
        principalRef={t.ref}
        linked={entry.subjectKind === "agent" ? entry.subjectExists : true}
        snapshot={t.handle}
      />
    );
  const n = entry.count;
  return (
    <>
      kit{" "}
      {entry.subjectExists ? (
        <Link to="/kits/$name" params={{ name: t.name }} className={LINK}>
          <UntrustedReason text={t.name} />
        </Link>
      ) : (
        <GoneName text={t.name} />
      )}
      {n !== null && ` (${n} ${n === 1 ? "agent" : "agents"})`}
    </>
  );
}

/** A sensitive row's sentence, from its parts: the change's words, the name it quotes (a secret's display name, a
 *  credential's name, isolated) and whom it reached ("Turned on Browser for [@dev]", "Granted npm token to kit [ops]
 *  (12 agents)"). Names only, never a value. */
function EffectSentence({ entry, change }: { entry: ActionEntry; change: SensitiveVerb }) {
  const object = entry.object === null ? null : <UntrustedReason text={entry.object} />;
  const to = <Target entry={entry} />;
  switch (change) {
    case "browser_on":
      return <>Turned on Browser for {to}</>;
    case "browser_off":
      return <>Turned off Browser for {to}</>;
    case "docker_on":
      return <>Turned on Docker inside for {to}</>;
    case "docker_off":
      return <>Turned off Docker inside for {to}</>;
    case "unsandboxed":
      return <>Unsandboxed {to}</>;
    case "secret_granted":
      return (
        <>
          Granted {object} to {to}
        </>
      );
    case "secret_revoked":
      return (
        <>
          Revoked {object} from {to}
        </>
      );
    case "credential_assigned":
      return (
        <>
          Gave {to} the {object} credential
        </>
      );
    case "permissions_loosened":
      return <>Loosened permissions for {to}</>;
  }
}

/**
 * The words before the subject by who acted (design §2.6; `ChatAction.actor`, set on a session's rows): an agent's
 * "Started session", a human's by their name ("Dana started session"; "A person started session" with none), and for
 * the idle end (Brownie acted, no one did) "Session @x ended after 24 hours idle", which names the session first.
 * Every other row has no actor and reads `did`.
 */
function leadOf(entry: ActionEntry, did: string): { lead: string; idle: boolean } {
  const kind = entry.actor?.kind;
  if (kind === "human")
    return { lead: `${entry.actor?.name || "A person"} ${lowerFirst(did)}`, idle: false };
  if (kind === "system" && entry.verb === "session_ended") return { lead: "Session", idle: true };
  return { lead: did, idle: false };
}

/** What follows the subject: the assignee, the new status, the schedule's target. */
function tail(entry: ActionEntry): ReactNode {
  const { verb, detail } = entry;
  if (verb === "task_status" && isStatus(detail)) return <> to {STATUS[detail].label}</>;
  if ((verb === "task_assigned" || verb === "schedule_created") && detail)
    return (
      <>
        {" "}
        to <Mention principalRef={detail} interactive={!entry.failed} />
      </>
    );
  return null;
}

/** Review: the Config section (`?section=`, the arrival tint) of the agent a sensitive change reached; a kit's row
 *  with several carriers opens the kit. None for a change that only narrows (Browser turned off, a secret revoked:
 *  `REVIEWED`), or when its
 *  subject, or the one carrier it opens, is gone (the row ends in its text). Visible "Review"; its accessible name
 *  says what it reviews. */
function Review({ entry }: { entry: ActionEntry }) {
  // Only a change that loosens or grants: whatever section a narrowing row's detail names, it has nothing to review.
  if (entry.change === null || !REVIEWED.has(entry.change)) return null;
  if (!entry.subjectExists || !isReviewKey(entry.detail)) return null;
  if (entry.carrierRef) return <CarrierReview entry={entry} carrierRef={entry.carrierRef} />;
  const section = REVIEW_SECTION[entry.detail];
  const label = reviewLabel(entry);
  if (entry.subjectKind === "agent")
    return (
      <ReviewButton>
        <Link
          to="/agents/$ref/config"
          params={{ ref: entry.subject }}
          search={{ section }}
          aria-label={label}
        >
          Review
        </Link>
      </ReviewButton>
    );
  if (entry.subjectKind === "kit")
    return (
      <ReviewButton>
        <Link to="/kits/$name" params={{ name: entry.subject }} aria-label={label}>
          Review
        </Link>
      </ReviewButton>
    );
  return null;
}

/** Review of a kit row's one carrier: only once the cache knows that agent (one gone, or hidden, has none). */
function CarrierReview({ entry, carrierRef }: { entry: ActionEntry; carrierRef: string }) {
  const carrier = usePrincipal(carrierRef);
  if (carrier.status !== "found" || !isReviewKey(entry.detail)) return null;
  return (
    <ReviewButton>
      <Link
        to="/agents/$ref/config"
        params={{ ref: carrierRef }}
        search={{ section: REVIEW_SECTION[entry.detail] }}
        aria-label={reviewLabel(entry)}
      >
        Review
      </Link>
    </ReviewButton>
  );
}

/** Review of who was added to a project or removed from it: its page, with its agents open. None once it is gone. */
function ReviewAgents({ entry }: { entry: ActionEntry }) {
  if (!entry.subjectExists || entry.projectId === undefined) return null;
  return (
    <ReviewButton>
      <Link
        to="/projects/$id/$"
        params={{ id: entry.projectId, _splat: "" }}
        search={{ details: "agents" }}
        aria-label={`Review the agents of ${visibleControls(entry.subject)}`}
      >
        Review
      </Link>
    </ReviewButton>
  );
}

const reviewLabel = (entry: ActionEntry) => `Review ${visibleControls(entry.effect ?? "")}`.trim();

/**
 * " · Review": the dot is bound to the end of the sentence (a no-break space before it), then a normal space, then
 * Review, so a wrap leaves the dot trailing its line and starts the next with Review; a line never starts with the
 * dot. Review is pulled back by its own padding, so the dot has an equal space on each side and a wrapped Review's
 * text sits at the text's edge. On touch its hit area is 40px wide, as tall as the row.
 */
function ReviewButton({ children }: { children: ReactNode }) {
  return (
    <>
      {/* U+00A0, then the dot. */}
      <span aria-hidden="true">{" ·"}</span>{" "}
      <Button
        asChild
        variant="ghost"
        size="xs"
        className="-my-1 -ml-2 hit-row text-muted-foreground"
      >
        {children}
      </Button>
    </>
  );
}

/**
 * The row that opens a conversation after Start over (design §6.2): who started over (a person by display name, an
 * agent as its chip), where the earlier conversation is and a ghost Open it. A Chief of Staff's says it is kept.
 */
function StartedOverRow({
  entry,
  chiefOfStaff,
  gap,
}: {
  entry: ActionEntry;
  chiefOfStaff: boolean | undefined;
  gap: string;
}) {
  const tail = START_OVER.row(
    chiefOfStaff === undefined ? undefined : chiefOfStaff ? "chief" : "other",
  );
  const by =
    entry.actor?.kind === "human" ? (
      <> by {entry.actor.name ? <UntrustedReason text={entry.actor.name} /> : "a person"}</>
    ) : entry.detail ? (
      <>
        {" by "}
        <Mention principalRef={entry.detail} />
      </>
    ) : null;
  return (
    <p data-action-row={entry.id} className={`${LINE} ${gap}`}>
      <Glyph Icon={ACTION_COPY.session_reset.Icon} />
      <span className="min-w-0">
        Started over{by}.{tail && ` ${tail}`}
        {entry.subjectExists && (
          <>
            {" "}
            <Button
              asChild
              variant="ghost"
              size="xs"
              className="-my-1 hit-row text-muted-foreground"
            >
              <Link to="/agents/$ref/chat" params={{ ref: entry.subject }}>
                {START_OVER.openIt}
              </Link>
            </Button>
          </>
        )}
      </span>
    </p>
  );
}

/**
 * One org write of a Chief of Staff (spec §6.2): a 12px glyph and one muted line. A sensitive change reads its stored
 * effect and ends with a ghost Review; a failure is a crimson glyph and "Couldn't …", with the reason muted after it.
 * Names only: a secret is its display name, never a value. `live` (decided at mount) fades it in once.
 */
export const ActionRow = memo(function ActionRow({
  entry,
  live,
  gap,
  chiefOfStaff,
}: {
  entry: ActionEntry;
  live: boolean;
  gap: string;
  /** The chat's agent is a Chief of Staff; undefined while unknown (the Started over row stays neutral). */
  chiefOfStaff?: boolean | undefined;
}) {
  const [fades] = useState(live);
  if (entry.verb === "session_reset")
    return <StartedOverRow entry={entry} chiefOfStaff={chiefOfStaff} gap={gap} />;
  const c = ACTION_COPY[entry.verb];
  const marks = { "data-action-row": entry.id, ...(fades ? { "data-live": "" } : {}) };
  if (entry.failed) {
    const subject = <Subject entry={entry} linked={false} />;
    return (
      <p {...marks} className={`${LINE} ${gap}`}>
        <Glyph Icon={CircleAlert} className="text-destructive" />
        <span className="min-w-0">
          <span className="text-destructive">Couldn't {c.doing}</span>
          {entry.subject || c.shown || c.noun ? <> {subject}</> : null}
          {tail(entry)}
          {/* The reason can carry an agent's words: isolated, its controls shown as tokens. */}
          {entry.reason && (
            <>
              {" · "}
              <UntrustedReason text={entry.reason} />
            </>
          )}
        </span>
      </p>
    );
  }
  // A kit's grant keeps its verb (`kit_updated`) but is about a secret: the key.
  const Icon = (entry.change || entry.effect) && entry.subjectKind === "kit" ? KEY_ICON : c.Icon;
  const { lead, idle } = leadOf(entry, c.did);
  const agents = isAgentsVerb(entry.verb) && entry.agents?.length ? entry.agents : null;
  return (
    <p {...marks} className={`${LINE} ${gap}`}>
      <Glyph Icon={Icon} />
      <span className="min-w-0">
        {entry.change !== null && entry.target !== null ? (
          <EffectSentence entry={entry} change={entry.change} />
        ) : entry.effect !== null ? (
          // A sensitive row without its parts: the stored sentence, which quotes names, isolated.
          <UntrustedReason text={entry.effect} />
        ) : (
          <>
            {agents && isAgentsVerb(entry.verb) ? (
              <>
                <AgentsLead verb={entry.verb} agents={agents} />
                <Subject entry={entry} linked={entry.subjectExists} />
              </>
            ) : (
              <Subject entry={entry} linked={entry.subjectExists} lead={lead} />
            )}
            {idle && " ended after 24 hours idle"}
            {tail(entry)}
            {subjectLinked(entry) && <Arrow />}
          </>
        )}
        <Review entry={entry} />
        {agents && <ReviewAgents entry={entry} />}
      </span>
    </p>
  );
});

/** "and N more" at the end of a turn's group, for its plain rows past the first five (a sensitive or failed row is
 *  the trust surface: it always shows and never counts): a link to the list when they are one kind of thing (Agents,
 *  Profiles, Kits …) that has a list, else it shows them in place. On touch its hit area is 40px wide, as tall as the row. */
export function MoreActions({
  rest,
  onExpand,
  gap,
}: {
  rest: readonly ActionEntry[];
  onExpand(): void;
  gap: string;
}) {
  const kinds = new Set(rest.map((e) => e.subjectKind));
  const [only] = kinds.size === 1 ? [...kinds] : [];
  const to = only && listPath(only);
  const label = `and ${rest.length} more`;
  const cls = `relative hit-row ${LINK}`;
  return (
    <p className={`${LINE} ${gap}`}>
      {/* On the text's edge, past the rows' glyph box. */}
      <span className="ml-5">
        {to ? (
          <Link to={to} className={cls}>
            {label}
          </Link>
        ) : (
          <button type="button" aria-expanded={false} onClick={onExpand} className={cls}>
            {label}
          </button>
        )}
      </span>
    </p>
  );
}
