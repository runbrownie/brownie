import { capabilityName } from "./access-requests.ts";
import { secretsAsked } from "./form-requests.ts";
import type { ChatRow } from "./inbox.ts";
import { type InboxItem, signInLostKind, signInLostPush } from "./messaging.ts";
import { notificationText } from "./notification-text.ts";
import type { PushView } from "./ws.ts";

export type Burst = {
  key: string;
  tag: string;
  title: string;
  body: string;
  newestId: string;
  itemIds: string[];
  open: { to: string; search?: Record<string, string | number> };
  resolved?: boolean;
  /** The view that shows what the burst is about; a visible window on it suppresses the push. None: always pushed. */
  shownOn?: ShownOn;
};

/**
 * Where a burst is shown: a window's view, or a form request (shown on its requester's chat and on its newest item's
 * Inbox pane, `/inbox?item=<id>`).
 */
export type ShownOn = PushView | { kind: "form"; agent: string; item: string };

const PLURAL = new Intl.PluralRules("en");
const NUM = new Intl.NumberFormat();

/**
 * The sender as the row copy names it: its handle, `brownie` for the system's own items, or a hidden Chief of Staff's
 * owner label (never a handle: it has none here).
 */
export const senderHandle = (from: InboxItem["from"]): string =>
  from.kind === "system" ? "brownie" : "private" in from ? from.private.ownerLabel : from.handle;

/** `now` and `timeZone` default to the clock and the runtime's zone; the server passes the recipient's zone. */
type CopyOptions = { now?: number; timeZone?: string };

/** A chat row, with its newest message's markdown body (a prefix) when the server has it; else the row's preview. */
export type NotifyChat = ChatRow & { body?: string };
/**
 * What the copy is made from: the unread chats and items, the handle of each ref their text mentions (from the
 * server's one lookup; a mention missing from it reads as its label, or `@unknown`), and the ref of the person
 * notified (a text that starts by mentioning them leaves that out).
 */
export type NotifyPage = {
  chats: NotifyChat[];
  items: InboxItem[];
  handles?: ReadonlyMap<string, string>;
  /**
   * By ref, the owner label of each Chief of Staff the person notified can't see (vis §7): such a sender or mention
   * reads as the bare label, never its handle.
   */
  labels?: ReadonlyMap<string, string>;
  /** By ref, the display name of each Chief of Staff the person notified owns: its title reads the name, not the handle. */
  chiefNames?: ReadonlyMap<string, string>;
  recipient?: string;
};

const TITLE_MAX = 40;

const NAME_TAIL = " · ";

/**
 * Handles are middle-truncated (the `@` and the tail stay readable); names end-truncated; a `tail-name` (a session's
 * "<parent> · <name>") keeps its " · <name>" tail whole and cuts the head: "Factory C… · pricing". All at 40 characters.
 * A tail-name with no tail, or one too long to leave a head, end-truncates like a name.
 */
export function capTitle(s: string, kind: "handle" | "name" | "tail-name"): string {
  if (s.length <= TITLE_MAX) return s;
  if (kind === "tail-name") {
    const at = s.lastIndexOf(NAME_TAIL);
    const room = TITLE_MAX - 1 - (s.length - at);
    if (at > 0 && room >= 1) return `${s.slice(0, room)}…${s.slice(at)}`;
  }
  if (kind !== "handle") return `${s.slice(0, TITLE_MAX - 1)}…`;
  const head = 20;
  const tail = TITLE_MAX - 1 - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

const counted = (n: number, one: string, many: (formatted: string) => string) =>
  PLURAL.select(n) === "one" ? one : many(NUM.format(n));

/** Someone's words in a first-strong isolate (U+2068 … U+2069): RTL text never reorders the copy around it. */
const isolate = (text: string) => `\u2068${text}\u2069`;

/**
 * Someone's newest words, then how many more there are: "Tests pass (+2 more)", after `who` ("@qa: ") when given.
 * The fallback when no text is left.
 */
function said(text: string, more: number, fallback: string, who = ""): string {
  if (!text) return fallback;
  const words = `${who}${isolate(text)}`;
  return more > 0 ? `${words} (+${NUM.format(more)} more)` : words;
}

/** The web's `displayLabel`: a session whose name repeats adds its id (the handle's last segment) after it. */
const chatTitle = (a: NotifyChat["agent"]): string =>
  a.kind === "session" && a.session?.name != null && a.session.nameRepeats
    ? `${a.displayName}${NAME_TAIL}${a.handle.slice(a.handle.lastIndexOf("-") + 1)}`
    : a.displayName;

const chatBurst = (c: NotifyChat, handles: CopyText): Burst => {
  const agentRef = c.agent.ref;
  return {
    key: `chat:${agentRef}`,
    tag: `chat:${agentRef}:${c.firstUnreadId}`,
    title: capTitle(chatTitle(c.agent), c.agent.kind === "session" ? "tail-name" : "name"),
    body: said(
      notificationText(c.body ?? c.latest.preview, handles),
      c.unread - 1,
      counted(c.unread, "1 new message", (n) => `${n} new messages`),
    ),
    newestId: c.latest.messageId,
    itemIds: [],
    open: { to: `/agents/${agentRef}/chat`, search: { message: c.firstUnreadId } },
    shownOn: { kind: "chat", agent: agentRef },
  };
};

/** What `notificationText` needs from the page: the mentioned handles and labels, and the ref of the person notified. */
type CopyText = {
  handles?: ReadonlyMap<string, string>;
  labels?: ReadonlyMap<string, string>;
  chiefNames?: ReadonlyMap<string, string>;
  drop?: string;
};

/** A sender as a title names it, capped: `@handle`, its display name for a Chief of Staff the viewer owns, or a hidden Chief of Staff's label (vis §7). */
const senderTitle = (from: InboxItem["from"], o: CopyText): string => {
  const label =
    from.kind === "system"
      ? "Brownie"
      : "private" in from
        ? from.private.ownerLabel
        : (o.chiefNames?.get(from.ref.toLowerCase()) ?? o.labels?.get(from.ref.toLowerCase()));
  return label !== undefined
    ? capTitle(label, "name")
    : capTitle(`@${senderHandle(from)}`, "handle");
};

/** An item's `about` as a title names it: `@handle`, or a hidden Chief of Staff's owner label (never its handle). */
const aboutTitle = (about: InboxItem["about"]): string =>
  about === undefined
    ? "An agent"
    : typeof about === "string"
      ? capTitle(`@${about}`, "handle")
      : capTitle(about.private.ownerLabel, "name");

/** What identifies the agent an item is about, for burst keys: its handle, or the redacted ref. */
const aboutKey = (about: NonNullable<InboxItem["about"]>): string =>
  typeof about === "string" ? about : about.ref;

type Kind = "loop" | "handoff" | "form" | "error" | "credential" | "task";
type Group = { kind: Kind; items: InboxItem[] };

/** The burst key an unread item belongs to, or undefined when no notification is fired for it. */
function groupOf(i: InboxItem): { id: string; kind: Kind } | undefined {
  if (i.notice === "loop_held" && i.loopHold) return { id: `loop:${i.loopHold.id}`, kind: "loop" };
  if (i.notice === "handoff_requested" && i.handoff && i.about)
    return { id: `handoff:${i.handoff.id}`, kind: "handoff" };
  // One burst per requesting agent (design §10.5), however many of its requests are open.
  if (i.notice === "form_requested" && i.form?.state === "open" && i.link.kind === "session")
    return { id: `form:${i.link.agentRef}`, kind: "form" };
  if (i.notice === "agent_errored" && i.about)
    return { id: `error:${aboutKey(i.about)}`, kind: "error" };
  if (i.kind === "credential" && i.credential)
    return { id: `credential:${i.credential.name}`, kind: "credential" };
  if (i.kind === "mention" && i.task) return { id: `task:${i.task.key}`, kind: "task" };
  return undefined;
}

const byCreatedAt = (a: InboxItem, b: InboxItem) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function itemBurst(
  key: string,
  kind: Kind,
  sorted: InboxItem[],
  o: CopyOptions & CopyText,
): Burst | undefined {
  const oldest = sorted[0];
  const newest = sorted[sorted.length - 1];
  if (!oldest || !newest) return undefined;
  const itemIds = sorted.map((i) => i.id);
  const tag = `${key}:${oldest.id}`;
  switch (kind) {
    case "loop": {
      const hold = oldest.loopHold;
      if (!hold) return undefined;
      const [a, b] = hold.agents;
      return {
        key,
        tag: key,
        title: capTitle(`@${a.handle} and @${b.handle}`, "handle"),
        body: "Messages between them are held",
        newestId: newest.id,
        itemIds,
        open: { to: "/inbox", search: { item: oldest.id } },
        resolved: hold.resumedAt !== null,
      };
    }
    case "handoff": {
      // The body quotes the reason: the agent's own words, marked as such. No `shownOn`: a request for a person
      // always pushes, even to someone looking at the agent (the loop-hold rule).
      const handoff = oldest.handoff;
      if (!handoff || !oldest.about || oldest.link.kind !== "session") return undefined;
      const reason = notificationText(handoff.reason, o);
      return {
        key,
        tag: key,
        title: `${aboutTitle(oldest.about)} needs you at its browser`,
        body: reason ? `“${isolate(reason)}”` : "Open its Browser view to take over",
        newestId: newest.id,
        itemIds,
        open: { to: `/agents/${oldest.link.agentRef}/browser` },
        resolved: handoff.state !== "open",
      };
    }
    case "form": {
      // Design §10.5: who and how many, never the form's title, a label, a value or a secret's name (agent text or
      // the person's data, on a lock screen). Shown, like a chat burst, while the requester's chat is on screen (the
      // card is there) or the newest request's own Inbox pane is.
      const form = oldest.form;
      if (!form || oldest.link.kind !== "session") return undefined;
      const chief = o.chiefNames?.get(oldest.link.agentRef.toLowerCase());
      return {
        key,
        tag,
        title: chief !== undefined ? capTitle(chief, "name") : aboutTitle(oldest.about),
        body:
          sorted.length > 1
            ? `${NUM.format(sorted.length)} requests`
            : form.kind === "access" && form.capability
              ? `Needs ${capabilityName(form.capability)}`
              : form.kind === "delete_project"
                ? "Needs approval to delete a project"
                : `Needs ${secretsAsked(form.fieldCount, form.secretFieldCount) ?? "your input"}`,
        newestId: newest.id,
        itemIds,
        open: { to: "/inbox", search: { item: oldest.id } },
        resolved: false,
        shownOn: { kind: "form", agent: oldest.link.agentRef, item: newest.id },
      };
    }
    case "error": {
      // The item's link names the errored agent by ref; `about` is only its handle, for the title.
      const agentRef = oldest.link.kind === "session" ? oldest.link.agentRef : undefined;
      return {
        key,
        tag,
        title: aboutTitle(oldest.about),
        body: "Hit an error",
        newestId: newest.id,
        itemIds,
        open: { to: agentRef ? `/agents/${agentRef}/session` : "/inbox" },
        ...(agentRef ? { shownOn: { kind: "agent", agent: agentRef } as const } : {}),
      };
    }
    case "credential": {
      const credential = oldest.credential;
      if (!credential) return undefined;
      // Runners spec §10.3, T-23 §16 M6: a lost sign-in pushes with no account name (a lock screen), per kind; the
      // body is the count.
      const lostKind = signInLostKind(oldest.notice);
      if (lostKind)
        return {
          key,
          tag,
          title: signInLostPush(lostKind),
          body: newest.preview,
          newestId: newest.id,
          itemIds,
          open: { to: "/settings/credentials", search: { credential: credential.name } },
        };
      if (credential.expiresAt === null) return undefined;
      const expires = new Date(credential.expiresAt);
      const expired = expires.getTime() < (o.now ?? Date.now());
      const day = new Intl.DateTimeFormat("en", {
        month: "short",
        day: "numeric",
        timeZone: o.timeZone,
      }).format(expires);
      return {
        key,
        tag,
        title: capTitle(`Credential "${credential.name}"`, "name"),
        body: `${expired ? "Expired" : "Expires"} ${day}`,
        newestId: newest.id,
        itemIds,
        open: { to: "/settings/credentials", search: { credential: credential.name } },
      };
    }
    case "task": {
      const taskKey = oldest.task?.key;
      if (!taskKey) return undefined;
      const handles = new Set(sorted.map((i) => senderHandle(i.from)));
      const title =
        handles.size === 1
          ? `${senderTitle(oldest.from, o)} on ${taskKey}`
          : capTitle(taskKey, "handle");
      const comment = oldest.link.kind === "task" ? oldest.link.commentId : undefined;
      return {
        key,
        tag,
        title,
        body: said(
          notificationText(newest.preview, o),
          sorted.length - 1,
          counted(sorted.length, "Mentioned you", (n) => `${n} mentions`),
          // Several senders: the title is the task key, so the body says who wrote the newest.
          handles.size === 1 ? "" : `${senderTitle(newest.from, o)}: `,
        ),
        newestId: newest.id,
        itemIds,
        open: {
          to: `/tasks/${taskKey}`,
          ...(comment ? { search: { comment } } : {}),
        },
        shownOn: { kind: "task", key: taskKey },
      };
    }
  }
}

/**
 * The notifications the page calls for (spec §5.1): one burst per chat, and per key among the unread items.
 * A chat, a mention and a handoff read like a message: who, then the newest words, cleaned and capped
 * (`notificationText`). Errors, credentials, held loops and form requests are the fact only: names, counts, dates.
 */
export function burstsOf(page: NotifyPage, o: CopyOptions = {}): Burst[] {
  const out: Burst[] = [];
  const text: CopyText = {
    ...(page.handles ? { handles: page.handles } : {}),
    ...(page.labels ? { labels: page.labels } : {}),
    ...(page.chiefNames ? { chiefNames: page.chiefNames } : {}),
    ...(page.recipient ? { drop: page.recipient } : {}),
  };
  for (const c of page.chats) if (c.unread > 0) out.push(chatBurst(c, text));

  const groups = new Map<string, Group>();
  for (const i of page.items) {
    if (i.read) continue;
    const g = groupOf(i);
    if (!g) continue;
    const group = groups.get(g.id);
    if (group) group.items.push(i);
    else groups.set(g.id, { kind: g.kind, items: [i] });
  }
  for (const [key, group] of groups) {
    const burst = itemBurst(key, group.kind, [...group.items].sort(byCreatedAt), { ...o, ...text });
    if (burst) out.push(burst);
  }
  return out;
}

/**
 * Whether a window on `window` shows what a burst shown on `burst` is about. An agent's chat is one of its pages, so
 * it shows the agent's errors too; the agent's other pages do not show its chat. A form request shows on its
 * requester's chat and on its own Inbox pane.
 */
export function viewShows(window: PushView, burst: ShownOn): boolean {
  switch (burst.kind) {
    case "chat":
      return window.kind === "chat" && window.agent === burst.agent;
    case "agent":
      return (window.kind === "chat" || window.kind === "agent") && window.agent === burst.agent;
    case "task":
      return window.kind === "task" && window.key === burst.key;
    case "inbox":
      return window.kind === "inbox" && window.item === burst.item;
    case "form":
      return (
        (window.kind === "chat" && window.agent === burst.agent) ||
        (window.kind === "inbox" && window.item === burst.item)
      );
  }
}

/** The in-app URL a burst opens: its path, plus the search keys as an encoded query string. */
export function burstUrl(open: Burst["open"]): string {
  const query = new URLSearchParams(
    Object.entries(open.search ?? {}).map(([k, v]) => [k, String(v)]),
  ).toString();
  return query ? `${open.to}?${query}` : open.to;
}
