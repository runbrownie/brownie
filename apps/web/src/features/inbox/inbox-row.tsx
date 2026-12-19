import { plainPreview, SIGN_IN_LOST_NOTICE, senderHandle } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { type ComponentProps, type MouseEvent, memo, type ReactNode, useMemo } from "react";
import { AgentChip } from "@/components/agent-chip";
import { AttributedSender } from "@/components/attributed-sender";
import { usePlainMentions } from "@/components/mention/plain-mentions";
import { ROW_GRID } from "@/components/row-grid";
import { SystemMark } from "@/components/wordmark";
import { formatInboxTime } from "@/features/session/format";
import { deletedName } from "@/features/sessions/copy";
import { DeletedName } from "@/features/sessions/deleted-name";
import { StatusLabel } from "@/features/tasks/status-label";
import { TaskBadge } from "@/features/tasks/task-badge";
import { skipFocusPreload } from "@/lib/row-nav";
import { type InboxItem, isFullWidthNotice, targetOf } from "./api";
import { aboutOf, credentialLine } from "./credential-notice";
import { formLine, requesterOf } from "./form-row";
import { HANDOFF_STATE_WORD } from "./handoff-state";

const PREVIEW_MAX = 280;
const previewOf = (markdown: string) => {
  const s = plainPreview(markdown);
  return s.length > PREVIEW_MAX ? `${s.slice(0, PREVIEW_MAX)}…` : s;
};

/** The agent as a 16px chip (a hidden Chief of Staff as the attributed sender), the Brownie mark and name (about whom) or the human's
 *  name: the first thing on line one. `trailing` is what follows the sender (the kind or state word, the Urgent badge). */
function Sender({ item, trailing }: { item: InboxItem; trailing?: ReactNode }) {
  const about = aboutOf(item);
  // Design §10.4: a form request's row starts with its requester, not the system notice that carried it.
  const requester = requesterOf(item);
  const lead = requester ? (
    requester.ownerLabel !== undefined ? (
      <AttributedSender principalRef={requester.ref} ownerLabel={requester.ownerLabel} size="row" />
    ) : (
      <AgentChip agentRef={requester.ref} size={16} />
    )
  ) : item.from.kind === "system" ? (
    <>
      <SystemMark className="size-4" />
      <span className="min-w-0 shrink truncate">Brownie</span>
    </>
  ) : "private" in item.from ? (
    <AttributedSender
      principalRef={item.from.ref}
      ownerLabel={item.from.private.ownerLabel}
      size="row"
    />
  ) : item.from.deleted ? (
    <DeletedName name={item.from.handle} />
  ) : item.from.kind === "agent" ? (
    <AgentChip agentRef={item.from.ref} size={16} />
  ) : (
    <span className="truncate font-mono">@{item.from.handle}</span>
  );
  if (requester || item.from.kind !== "system" || !about)
    return (
      <>
        {lead}
        {trailing}
      </>
    );
  return (
    <>
      {lead}
      {/* Gives way before the state word and the time: the handle truncates (down to `@b…`), then the whole "about @x"
          wraps onto a clipped second line and vanishes, taking no room. Reversed, the state word is laid out first and stays
          on line one; the sender name truncates only after this group is down to the state word. */}
      <span className="flex h-[1.125rem] min-w-min grow shrink-[1000] flex-row-reverse flex-wrap justify-end gap-x-1.5 overflow-hidden">
        {trailing && <span className="flex shrink-0 gap-x-1.5">{trailing}</span>}
        <span
          aria-hidden="true"
          className="flex w-[4.5rem] min-w-0 max-w-max flex-[1_1_4.5rem] gap-1 text-muted-foreground"
        >
          <span className="shrink-0">about</span>{" "}
          {item.deleted && typeof item.about === "string" ? (
            <span className="min-w-0 truncate">
              <DeletedName name={item.about} />
            </span>
          ) : (
            <span className="min-w-0 truncate font-mono">{about}</span>
          )}
        </span>
      </span>
    </>
  );
}

/** Line one, left of the time: the sender and the kind word (what happened). It never wraps. */
function SenderLine({ item }: { item: InboxItem }) {
  const muted = item.read ? "text-muted-foreground" : "text-foreground";
  if (item.kind === "mention")
    return (
      <Sender
        item={item}
        trailing={<span className="shrink-0 text-muted-foreground">mentioned you</span>}
      />
    );
  if (item.kind === "task_event")
    return <Sender item={item} trailing={item.fact && <StatusLabel status={item.fact} />} />;
  // A request still waiting keeps its state word in ink; the server's `waiting` flag says which.
  const stateTone = item.waiting ? "text-foreground" : "text-muted-foreground";
  const waiting = item.waiting ? "true" : undefined;
  return (
    <Sender
      item={item}
      trailing={
        <>
          {item.loopHold && (
            <span data-waiting={waiting} className={`shrink-0 font-normal ${stateTone}`}>
              · {item.loopHold.resumedAt ? "Resumed" : "Held"}
            </span>
          )}
          {item.handoff && (
            <span data-waiting={waiting} className={`shrink-0 font-normal ${stateTone}`}>
              · {HANDOFF_STATE_WORD[item.handoff.state]}
            </span>
          )}
          {item.urgent && (
            // 16px of text inside the border: the badge fits line one's 18px.
            <span className={`shrink-0 rounded-sm border border-border px-1.5 leading-4 ${muted}`}>
              Urgent
            </span>
          )}
        </>
      }
    />
  );
}

const LINE_TONE = {
  muted: "text-muted-foreground",
  warning: "text-warning",
  crimson: "text-destructive",
} as const;

/** Line two: the task (`T-6 · title`) or, for a message, the recipient unless it is the viewer. Truncates. */
function ContextLine({
  item,
  now,
  viewer,
}: {
  item: InboxItem;
  now: number;
  viewer: string | undefined;
}) {
  const tone = item.read ? "text-muted-foreground" : "text-foreground";
  // N9: an open request's ask stays in ink even once read (it still waits for an answer); a resolved one is muted.
  if (item.form)
    return (
      <span
        className={`min-w-0 truncate text-[0.8125rem] leading-[1.125rem] ${item.form.state === "open" ? "text-foreground" : "text-muted-foreground"}`}
      >
        {formLine(item.form, new Date(now))}
      </span>
    );
  if (item.kind === "credential") {
    // Live from `expiresAt` and the `now` prop, like the Credentials row; never truncated.
    const line = credentialLine(item, new Date(now));
    return (
      <span className={`flex items-start gap-1.5 ${LINE_TONE[line.tone]}`}>
        {line.tone !== "muted" && (
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        )}
        <span>{line.text}</span>
      </span>
    );
  }
  if (item.task)
    return (
      <span className={`flex min-w-0 ${tone}`}>
        <TaskBadge taskKey={item.task.key} title={item.task.title} />
      </span>
    );
  if (item.kind === "notice" && !(viewer && item.to === `@${viewer}`))
    return <span className={`min-w-0 truncate font-mono ${tone}`}>→ {item.to}</span>;
  return null;
}

/** A sender as a screen reader hears it: `@handle`, a deleted session's marked name, or a hidden Chief of Staff's
 *  owner label. */
const whoOf = (from: InboxItem["from"]) =>
  "private" in from
    ? from.private.ownerLabel
    : "deleted" in from && from.deleted
      ? deletedName(from.handle)
      : `@${senderHandle(from)}`;

function labelOf(item: InboxItem, time: string, now: number): string {
  const unread = item.read ? "" : "Unread, ";
  if (item.kind === "credential") {
    const { text } = credentialLine(item, new Date(now));
    // A lost sign-in's line names the credential itself.
    if (item.notice === SIGN_IN_LOST_NOTICE) return `${unread}Brownie, ${text}, ${time}`;
    const name = aboutOf(item) ?? "";
    return `${unread}Brownie, ${name} ${text.charAt(0).toLowerCase()}${text.slice(1)}, ${time}`;
  }
  const task = item.task ? `${item.task.key} ${item.task.title}` : "";
  if (item.kind === "mention") {
    return `${unread}${whoOf(item.from)} mentioned you on ${task}, ${time}`;
  }
  if (item.kind === "task_event")
    return `${unread}Brownie, ${item.fact === "cancelled" ? "cancelled" : "done"}, ${task}, ${time}`;
  const requester = requesterOf(item);
  if (item.form && requester) {
    const who =
      requester.ownerLabel ?? (typeof item.about === "string" ? `@${item.about}` : "An agent");
    const line = formLine(item.form, new Date(now));
    return `${unread}${who}, ${line.charAt(0).toLowerCase()}${line.slice(1)}, ${time}`;
  }
  const who =
    item.from.kind === "system"
      ? `Brownie${item.about ? ` about ${aboutOf(item)}` : ""}`
      : whoOf(item.from);
  const hold = item.loopHold ? `, ${item.loopHold.resumedAt ? "resumed" : "held"}` : "";
  const handoff = item.handoff ? `, ${HANDOFF_STATE_WORD[item.handoff.state].toLowerCase()}` : "";
  // The state word comes right after the sender: `From @dev, held, to @or, 10:22`.
  const state = `${hold}${handoff}`;
  return `${unread}From ${who}${state}${state ? "," : ""} to ${item.to}${item.urgent ? ", urgent" : ""}, ${time}`;
}

// A grid row's single track would stretch to the 4.5rem minimum, and the lines' auto tracks with it
// (a two-line row's line one grew to 27px): `content-center` keeps the track at its content and
// centres it, so line one is always one 18px line with the time on the name's baseline.
export const LINK_CLASS = "bwn-row grid min-h-[4.5rem] content-center py-2 pr-2 pl-0 text-sm";

/**
 * One inbox row: a single link, three lines, an ink dot in a fixed slot when unread.
 * Opening it (click, Cmd/Ctrl-click, middle-click via `onAuxClick`, Enter) calls `onOpen`, which may
 * `preventDefault` to select the row instead of following the link.
 */
export const InboxRow = memo(function InboxRow({
  item,
  now,
  onOpen,
  selected = false,
  selectable = false,
  viewer,
}: {
  item: InboxItem;
  /** Epoch ms rounded to the minute: a primitive, so a row that didn't change doesn't render. */
  now: number;
  onOpen(item: InboxItem, e: MouseEvent): void;
  /** The reading pane shows this row. */
  selected?: boolean;
  /** A plain click selects rather than navigates, so the link's target isn't preloaded on hover or focus
   *  (a j/k sweep would otherwise start a loader per row). */
  selectable?: boolean;
  /** The viewer's handle: a message to them doesn't repeat "→ @them". */
  viewer?: string;
}) {
  const at = new Date(item.createdAt);
  const time = formatInboxTime(at, new Date(now));
  // A credential row renders from the live `expiresAt`; its stored body is for notifications only.
  const hasPreview = item.kind !== "credential";
  const previewId = `inbox-preview-${item.id}`;
  const text = usePlainMentions(item.preview);
  // A form request's third line is its title (design §10.4): the agent's own text, plain, end-truncated.
  const formTitle = item.form?.title ?? item.form?.reason;
  const preview = useMemo(() => formTitle ?? previewOf(text), [formTitle, text]);
  const common: RowCommon = {
    "data-inbox-id": item.id,
    "data-row": "",
    "aria-label": labelOf(item, time, now),
    "aria-describedby": hasPreview ? previewId : undefined,
    "aria-current": selected ? ("true" as const) : undefined,
    preload: selectable ? (false as const) : undefined,
    // Below 1024 rows keep hover preload, but a keyboard sweep through them preloads nothing.
    onFocus: skipFocusPreload,
    onClick: (e: MouseEvent) => onOpen(item, e),
    // Middle-click only: Chrome fires auxclick for the right button too, and opening the context
    // menu must not mark the row read.
    onAuxClick: (e: MouseEvent) => {
      if (e.button === 1) onOpen(item, e);
    },
    className: `${LINK_CLASS} ${ROW_GRID}`,
  };
  const body = (
    <>
      <span
        aria-hidden="true"
        className="flex items-center justify-center self-start pt-[0.4375rem]"
      >
        {!item.read && <span className="size-1.5 rounded-full bg-foreground" />}
      </span>
      <span className="grid min-w-0 gap-0.5">
        <span
          className={`grid grid-cols-[minmax(0,1fr)_auto] gap-2 text-[0.8125rem] leading-[1.125rem] ${item.read ? "" : "font-medium"}`}
        >
          <span
            className={`flex min-w-0 items-center gap-x-1.5 overflow-hidden whitespace-nowrap ${item.read ? "text-muted-foreground" : ""}`}
          >
            <SenderLine item={item} />
          </span>
          <time
            dateTime={item.createdAt}
            title={at.toLocaleString()}
            className="shrink-0 font-normal tabular-nums text-muted-foreground"
          >
            {time}
          </time>
        </span>
        <ContextLine item={item} now={now} viewer={viewer} />
        {hasPreview && (
          <span
            id={previewId}
            dir="auto"
            className={`truncate text-[0.8125rem] leading-[1.125rem] ${item.read ? "text-muted-foreground" : "text-foreground"}`}
          >
            {preview}
          </span>
        )}
      </span>
    </>
  );
  return (
    <li className="border-b border-border last:border-b-0">
      <RowLink
        link={targetOf(item)}
        fullWidth={isFullWidthNotice(item)}
        id={item.id}
        common={common}
      >
        {body}
      </RowLink>
    </li>
  );
});

type RowCommon = Omit<ComponentProps<typeof Link>, "to" | "params" | "search" | "children"> &
  Record<`data-${string}`, string>;

/** The row's link, by kind; a new kind fails to compile here. */
function RowLink({
  link,
  fullWidth,
  id,
  common,
  children,
}: {
  /** Null for a deleted session's item with no parent to open (B4 Q132): the row is no link. */
  link: InboxItem["link"] | null;
  /** A notice whose action lives only in the Inbox: the row opens its pane, at every width. */
  fullWidth: boolean;
  id: string;
  common: RowCommon;
  children: ReactNode;
}) {
  if (fullWidth)
    return (
      <Link to="/inbox" search={(s: { read?: boolean }) => ({ ...s, item: id })} {...common}>
        {children}
      </Link>
    );
  if (!link) return <NoLinkRow common={common}>{children}</NoLinkRow>;
  switch (link.kind) {
    case "task":
      return (
        <Link
          to="/tasks/$key"
          params={{ key: link.key }}
          search={link.commentId ? { comment: link.commentId } : {}}
          {...common}
        >
          {children}
        </Link>
      );
    case "session":
      return link.seq === undefined ? (
        <Link to="/agents/$ref/chat" params={{ ref: link.agentRef }} {...common}>
          {children}
        </Link>
      ) : (
        <Link
          to="/agents/$ref/session"
          params={{ ref: link.agentRef }}
          search={{ event: link.seq }}
          {...common}
        >
          {children}
        </Link>
      );
    case "credential":
      return (
        <Link to="/settings/credentials" search={{ credential: link.name }} {...common}>
          {children}
        </Link>
      );
    default: {
      const unhandled: never = link;
      return unhandled;
    }
  }
}

/**
 * B4 Q132: a row with nothing to open (a deleted session whose parent the viewer can't see): a button, not a link. Row
 * navigation reaches it like the links; a click or Enter reads it and, at 1024px and up, selects it; it never navigates.
 */
function NoLinkRow({ common, children }: { common: RowCommon; children: ReactNode }) {
  const {
    preload: _preload,
    onFocus: _onFocus,
    onClick,
    onAuxClick,
    className,
    "aria-current": current,
    ...rest
  } = common;
  return (
    <button
      type="button"
      {...(rest as Record<string, unknown>)}
      aria-current={current}
      onClick={onClick as (e: MouseEvent) => void}
      onAuxClick={onAuxClick as (e: MouseEvent) => void}
      className={`${className ?? ""} w-full text-left`}
    >
      {children}
    </button>
  );
}
