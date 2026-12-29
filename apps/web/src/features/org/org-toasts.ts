import { type ServerMessage, shortList, TASK_STATUSES, type TaskStatus } from "@brownie/shared";
import type { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import {
  ACTION_COPY,
  AGENTS_COPY,
  isAgentsVerb,
  lowerFirst,
  subjectPath,
} from "@/features/chat/action-copy";
import { STATUS } from "@/features/tasks/status-label";

export type OrgActionFrame = Extract<ServerMessage, { type: "org_action" }>;

/**
 * A burst of one actor's same action becomes one toast: the window opens at its first frame and is not extended. Your
 * own Chief of Staff's turn waits as long before its first toast, so the principals cache knows whom it names.
 */
const WINDOW_MS = 2000;
/** The longest a due toast waits for a name the principals cache doesn't know before it shows the generic words. */
const LOOKUP_MS = 300;

/** What a lookup of refs found: the handles of the principals the viewer can see, the owner labels of hidden ones. */
export type FoundPrincipals = {
  handles: ReadonlyMap<string, string>;
  ownerLabels: ReadonlyMap<string, string>;
};

const VERB = {
  agent_created: "created",
  agent_archived: "archived",
  agent_unarchived: "unarchived",
  profile_created: "created",
} as const;

type ToastedFrame = OrgActionFrame & { action: keyof typeof VERB };
const isToasted = (f: OrgActionFrame): f is ToastedFrame => Object.hasOwn(VERB, f.action);

type Pending = { frame: ToastedFrame; count: number; timer: ReturnType<typeof setTimeout> };

/** Your own Chief of Staff's turn: one toast, updated in place (its id) while the turn runs. */
type Turn = {
  turnKey: string | null;
  id: string;
  first: OrgActionFrame;
  count: number;
  shown: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** Your own Chief of Staff as the toasts need it. `turnKey` names the turn it is running (null when not known). */
export type OwnChief = { displayName: string; turnKey: string | null };

/**
 * Toasts for what agents did to the org (I7 §8.3, spec §6.3; a frame names the actor and an agent by ref):
 * - a plain agent: one toast per (actor, action) window, "@hr created @dev" for one subject, "@hr created 3 agents"
 *   for several;
 * - another human's Chief of Staff: the same four kinds under its owner label ("Or's Chief of Staff created @dev"),
 *   never its handle;
 * - your own Chief of Staff: one toast per turn with a stable id, updated in place: "<display name> created @dev",
 *   then "<display name> made 6 changes" with Open chat. None while its chat is open (its rows are the feedback).
 * Open goes to the subject, or to the list (to the chat for your own one's burst), never to another's Chief of Staff;
 * none for a project, which has no page yet.
 * `dispose` clears every pending window.
 */
const subjectName = (handle: string | undefined) => (handle ? `@${handle}` : "an agent");
const isStatus = (s: string): s is TaskStatus => (TASK_STATUSES as readonly string[]).includes(s);

export function createOrgToasts(d: {
  notify: typeof notify;
  navigate: (to: string) => void;
  /** The current handle of a ref a frame names, if the principals cache knows it. */
  handleOf: (ref: string) => string | undefined;
  /** The signed-in human's own Chief of Staff, when `ref` is it. */
  ownChief?: (ref: string) => OwnChief | undefined;
  /** Another human's Chief of Staff's owner label ("Or's Chief of Staff"), when `ref` is one. */
  ownerLabelOf?: (ref: string) => string | undefined;
  /** Whether that agent's chat is on screen. */
  chatOpen?: (ref: string) => boolean;
  /**
   * Asks the server about refs the cache can't name (a cold cache: the owner on /agents). A hidden Chief of Staff
   * comes back as its owner label only, never its handle.
   */
  lookup?: (refs: string[]) => Promise<FoundPrincipals>;
}) {
  const pending = new Map<string, Pending>();
  const turns = new Map<string, Turn>();
  /** Every turn's pending window, also of turns already replaced or ended: `dispose` clears them all. */
  const turnTimers = new Set<ReturnType<typeof setTimeout>>();
  let seq = 0;
  let disposed = false;
  /** What lookups found: read after the cache. */
  const learned: { handles: Map<string, string>; labels: Map<string, string> } = {
    handles: new Map(),
    labels: new Map(),
  };
  const handleOf = (ref: string) => d.handleOf(ref) ?? learned.handles.get(ref);
  const ownerLabelOf = (ref: string) => d.ownerLabelOf?.(ref) ?? learned.labels.get(ref);
  const named = (ref: string) => handleOf(ref) !== undefined || ownerLabelOf(ref) !== undefined;

  /**
   * Runs `then` (which shows a toast) once `refs` can be named: at once when the cache names them all or there is no
   * lookup, else after a lookup, or after `LOOKUP_MS` with the generic words when the lookup is slower or fails.
   */
  function whenNamed(refs: string[], then: () => void) {
    const missing = [...new Set(refs)].filter((r) => !named(r));
    if (!missing.length || !d.lookup) return then();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      turnTimers.delete(timer);
      if (!disposed) then();
    };
    const timer = setTimeout(finish, LOOKUP_MS);
    turnTimers.add(timer);
    d.lookup(missing).then((found) => {
      for (const [r, h] of found.handles) learned.handles.set(r, h);
      for (const [r, l] of found.ownerLabels) learned.labels.set(r, l);
      finish();
    }, finish);
  }

  function show(p: Pending) {
    const { frame, count } = p;
    const one = count === 1 && frame.action !== "profile_created";
    whenNamed(one ? [frame.by, frame.subject] : [frame.by], () => showNamed(p));
  }

  function showNamed({ frame, count }: Pending) {
    const profile = frame.action === "profile_created";
    const verb = VERB[frame.action];
    const label = ownerLabelOf(frame.by);
    const byHandle = handleOf(frame.by);
    const by = label ?? (byHandle ? `@${byHandle}` : "An agent");
    if (count === 1) {
      d.notify({
        text: profile
          ? `${by} ${verb} profile ${frame.subject}`
          : `${by} ${verb} ${subjectName(handleOf(frame.subject))}`,
        action: {
          label: "Open",
          run: () =>
            d.navigate(profile ? `/profiles/${frame.subject}` : `/agents/${frame.subject}/chat`),
        },
      });
      return;
    }
    d.notify({
      text: `${by} ${verb} ${count} ${profile ? "profiles" : "agents"}`,
      action: { label: "Open", run: () => d.navigate(profile ? "/profiles" : "/agents") },
    });
  }

  /**
   * One change of your own Chief of Staff, from the frame: "created @dev", "moved T-12 to Done", "scheduled a message
   * to @dev", "assigned T-12 to @dev". A secret grant names whom it reached, never the secret.
   */
  function oneChange(f: OrgActionFrame): string {
    const c = ACTION_COPY[f.action];
    const did = f.action === "agent_created" ? "created" : lowerFirst(c.did);
    // A name can be text an agent set (a secret's display name, a folder's name): its controls show as tokens.
    const subject =
      c.noun ??
      c.shown ??
      (f.subjectKind === "agent" ? subjectName(handleOf(f.subject)) : visibleControls(f.subject));
    if (isAgentsVerb(f.action) && f.agents?.length) {
      const { did: verb, joint } = AGENTS_COPY[f.action];
      const names = shortList(f.agents.map((ref) => subjectName(handleOf(ref))));
      return `${lowerFirst(verb)} ${names} ${joint} ${subject}`;
    }
    const said = subject ? `${did} ${subject}` : did;
    return `${said}${toWhom(f)}`;
  }

  /** What follows the subject, from the frame's detail: the new status, or whom it was assigned or sent to. */
  function toWhom(f: OrgActionFrame): string {
    if (!f.detail) return "";
    if (f.action === "task_status")
      return isStatus(f.detail) ? ` to ${STATUS[f.detail].label}` : "";
    if (f.action === "task_assigned" || f.action === "schedule_created")
      return ` to ${subjectName(handleOf(f.detail))}`;
    return "";
  }

  /** Shows the turn's toast; its first one waits for its subject's name (`whenNamed`), and reads the turn then. */
  function showTurn(t: Turn, chief: OwnChief) {
    t.shown = true;
    const f = t.first;
    const refs = [
      ...(t.count === 1 && f.subjectKind === "agent" && !ACTION_COPY[f.action].shown
        ? [f.subject]
        : []),
      // Whom a single change was assigned or sent to.
      ...(t.count === 1 &&
      f.detail &&
      (f.action === "task_assigned" || f.action === "schedule_created")
        ? [f.detail]
        : []),
      // A project's added or removed agents: the two its toast names.
      ...(t.count === 1 ? (f.agents?.slice(0, 2) ?? []) : []),
    ];
    whenNamed(refs, () => notifyTurn(t, chief));
  }

  function notifyTurn(t: Turn, chief: OwnChief) {
    const chat = `/agents/${t.first.by}/chat`;
    const to = subjectPath(t.first.subjectKind, t.first.subject);
    d.notify(
      t.count === 1
        ? {
            id: t.id,
            text: `${visibleControls(chief.displayName)} ${oneChange(t.first)}`,
            ...(to === undefined ? {} : { action: { label: "Open", run: () => d.navigate(to) } }),
          }
        : {
            id: t.id,
            text: `${visibleControls(chief.displayName)} made ${t.count} changes`,
            action: { label: "Open chat", run: () => d.navigate(chat) },
          },
    );
  }

  /** Starts a turn's window: its toast shows 2 s from now, unless its chat is on screen then. */
  function arm(t: Turn, ref: string, chief: OwnChief) {
    const timer = setTimeout(() => {
      turnTimers.delete(timer);
      t.timer = undefined;
      if (!d.chatOpen?.(ref)) showTurn(t, d.ownChief?.(ref) ?? chief);
    }, WINDOW_MS);
    t.timer = timer;
    turnTimers.add(timer);
  }

  function onOwnChief(frame: OrgActionFrame, chief: OwnChief) {
    const ref = frame.by;
    const inChat = d.chatOpen?.(ref) === true;
    let t = turns.get(ref);
    // The open turn takes this frame when it has the same key, or had none yet (it adopts this one; its toast id stays).
    // A turn that had a key and now reads none has ended (`onTurnEnd` drops it, but a frame can beat that).
    if (t && (t.turnKey === null || t.turnKey === chief.turnKey)) {
      t.turnKey ??= chief.turnKey;
      // Frames while the chat is on screen still count, so leaving it mid-turn never lowers the count.
      t.count += 1;
      if (inChat) return;
      if (t.shown) showTurn(t, chief);
      else if (!t.timer) arm(t, ref, chief);
      return;
    }
    // A new turn: the last one's pending toast still shows on its own timer.
    seq += 1;
    t = {
      turnKey: chief.turnKey,
      id: `org-turn:${ref}:${chief.turnKey ?? `#${seq}`}`,
      first: frame,
      count: 1,
      shown: false,
      timer: undefined,
    };
    turns.set(ref, t);
    if (!inChat) arm(t, ref, chief);
  }

  return {
    onOrgAction(frame: OrgActionFrame) {
      const chief = d.ownChief?.(frame.by);
      if (chief) return onOwnChief(frame, chief);
      if (!isToasted(frame)) return;
      const key = `${frame.by}\n${frame.action}`;
      const open = pending.get(key);
      if (open) {
        open.count += 1;
        return;
      }
      const entry: Pending = {
        frame,
        count: 1,
        timer: setTimeout(() => {
          pending.delete(key);
          show(entry);
        }, WINDOW_MS),
      };
      pending.set(key, entry);
    },
    /** Its turn ended: a later frame starts a new toast, never this one again (a pending one still shows). */
    onTurnEnd(ref: string) {
      turns.delete(ref);
    },
    dispose() {
      disposed = true;
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
      for (const timer of turnTimers) clearTimeout(timer);
      turnTimers.clear();
      turns.clear();
    },
  };
}
