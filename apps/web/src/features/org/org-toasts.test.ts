import type { ActionSubjectKind, ActionVerb } from "@brownie/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createOrgToasts, type OwnChief } from "@/features/org/org-toasts";
import { refFor } from "@/test/refs";

/** The handles the principals cache knows, by ref. */
const HANDLES: Record<string, string> = Object.fromEntries(
  ["hr", "cto", "dev", "a", "b", "c"].map((h) => [refFor(h), h]),
);
const notify = vi.fn();
const navigate = vi.fn();
const toasts = () => createOrgToasts({ notify, navigate, handleOf: (ref) => HANDLES[ref] });

beforeEach(() => {
  vi.useFakeTimers();
  notify.mockReset();
  navigate.mockReset();
});
afterEach(() => vi.useRealTimers());

test("a single frame toasts at 2,000 ms, not before, and Open goes to the agent's chat", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("dev"),
  });
  vi.advanceTimersByTime(1999);
  expect(notify).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(notify).toHaveBeenCalledTimes(1);
  const n = notify.mock.calls[0]?.[0];
  expect(n.text).toBe("@hr created @dev");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith(`/agents/${refFor("dev")}/chat`);
});

test("an actor and a subject the principals cache doesn't know yet read as words, not a handle", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("stranger"),
    subject: refFor("newcomer"),
  });
  vi.advanceTimersByTime(2000);
  expect(notify.mock.calls[0]?.[0].text).toBe("An agent created an agent");
});

test("three created frames from one actor in the window give one toast to the list", () => {
  const t = toasts();
  for (const subject of ["a", "b", "c"].map(refFor)) {
    t.onOrgAction({
      type: "org_action",
      action: "agent_created",
      subjectKind: "agent",
      by: refFor("hr"),
      subject,
    });
    vi.advanceTimersByTime(500);
  }
  // The window is fixed: frames later in it don't extend it.
  vi.advanceTimersByTime(500);
  expect(notify).toHaveBeenCalledTimes(1);
  const n = notify.mock.calls[0]?.[0];
  expect(n.text).toBe("@hr created 3 agents");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith("/agents");
});

test("a profile toast opens the profile", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "profile_created",
    subjectKind: "profile",
    by: refFor("hr"),
    subject: "x",
  });
  vi.advanceTimersByTime(2000);
  const n = notify.mock.calls[0]?.[0];
  expect(n.text).toBe("@hr created profile x");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith("/profiles/x");
});

test("archive and unarchive read as themselves", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_archived",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("dev"),
  });
  t.onOrgAction({
    type: "org_action",
    action: "agent_unarchived",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("dev"),
  });
  vi.advanceTimersByTime(2000);
  expect(notify.mock.calls.map((c) => c[0].text)).toEqual([
    "@hr archived @dev",
    "@hr unarchived @dev",
  ]);
});

test("two actors give two toasts", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("a"),
  });
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("cto"),
    subject: refFor("b"),
  });
  vi.advanceTimersByTime(2000);
  expect(notify.mock.calls.map((c) => c[0].text)).toEqual(["@hr created @a", "@cto created @b"]);
});

test("a frame after the window opens a new one", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("a"),
  });
  vi.advanceTimersByTime(2000);
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("b"),
  });
  vi.advanceTimersByTime(2000);
  expect(notify).toHaveBeenCalledTimes(2);
});

test("dispose before the window ends cancels the pending toast", () => {
  const t = toasts();
  t.onOrgAction({
    type: "org_action",
    action: "agent_created",
    subjectKind: "agent",
    by: refFor("hr"),
    subject: refFor("dev"),
  });
  t.dispose();
  vi.advanceTimersByTime(5000);
  expect(notify).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("several profiles toast with the count and Open goes to the Profiles list", () => {
  const t = toasts();
  for (const subject of ["a", "b"])
    t.onOrgAction({
      type: "org_action",
      action: "profile_created",
      subjectKind: "profile",
      by: refFor("hr"),
      subject,
    });
  vi.advanceTimersByTime(2000);
  const n = notify.mock.calls[0]?.[0];
  expect(n.text).toBe("@hr created 2 profiles");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith("/profiles");
});

// Spec §6.3: a Chief of Staff's toasts. Its owner's: one per turn, updated in place; another human's: the owner label.
const CHIEF = refFor("chief");
const OTHERS_CHIEF = refFor("or-chief");
const frame = (
  action: ActionVerb,
  subject: string,
  subjectKind: ActionSubjectKind = "agent",
  by = CHIEF,
) => ({ type: "org_action", action, subjectKind, by, subject }) as const;
const chiefToasts = (
  o: {
    turn?: () => string | null;
    chatOpen?: boolean | (() => boolean);
    displayName?: string;
  } = {},
) =>
  createOrgToasts({
    notify,
    navigate,
    handleOf: (ref) => HANDLES[ref],
    ownChief: (ref): OwnChief | undefined =>
      ref === CHIEF
        ? {
            displayName: o.displayName ?? "Chief of Staff",
            turnKey: o.turn ? o.turn() : "turn-1",
          }
        : undefined,
    ownerLabelOf: (ref) => (ref === OTHERS_CHIEF ? "Or's Chief of Staff" : undefined),
    chatOpen: (ref) =>
      ref === CHIEF && (typeof o.chatOpen === "function" ? o.chatOpen() : o.chatOpen === true),
  });
const calls = () => notify.mock.calls.map((c) => c[0]);

test("six owner actions in one turn make one toast that reads 'Chief of Staff made 6 changes'", () => {
  const t = chiefToasts();
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(2000);
  expect(calls().at(-1).text).toBe("Chief of Staff created @a");
  for (const f of [
    frame("agent_created", refFor("b")),
    frame("profile_created", "dev", "profile"),
    frame("task_created", "T-12", "task"),
    frame("settings_changed", "team", "settings"),
    frame("browser_on", refFor("dev")),
  ])
    t.onOrgAction(f);
  const last = calls().at(-1);
  expect(last.text).toBe("Chief of Staff made 6 changes");
  // Every update is the same toast: one id, counting up in place.
  expect(new Set(calls().map((n) => n.id)).size).toBe(1);
  expect(last.action.label).toBe("Open chat");
  last.action.run();
  expect(navigate).toHaveBeenCalledWith(`/agents/${CHIEF}/chat`);
});

test("frames inside the window make one first toast with the count", () => {
  const t = chiefToasts();
  for (const s of ["a", "b", "c"]) t.onOrgAction(frame("agent_created", refFor(s)));
  vi.advanceTimersByTime(1999);
  expect(notify).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(calls().map((n) => n.text)).toEqual(["Chief of Staff made 3 changes"]);
});

test("a second turn makes a new toast", () => {
  let turn = "turn-1";
  const t = chiefToasts({ turn: () => turn });
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(2000);
  turn = "turn-2";
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  const [first, second] = calls();
  expect([first.text, second.text]).toEqual([
    "Chief of Staff created @a",
    "Chief of Staff created @b",
  ]);
  expect(first.id).not.toBe(second.id);
});

test("a turn whose key arrives after its first frame stays one toast", () => {
  let turn: string | null = null;
  const t = chiefToasts({ turn: () => turn });
  t.onOrgAction(frame("agent_created", refFor("a")));
  turn = "turn-1";
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  t.onOrgAction(frame("agent_created", refFor("c")));
  expect(calls().map((n) => n.text)).toEqual([
    "Chief of Staff made 2 changes",
    "Chief of Staff made 3 changes",
  ]);
  expect(new Set(calls().map((n) => n.id)).size).toBe(1);
});

test("a frame after the turn's key went away starts a new toast, not the old turn's count", () => {
  let turn: string | null = "turn-1";
  const t = chiefToasts({ turn: () => turn });
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(2000);
  turn = null;
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  const [first, second] = calls();
  expect([first.text, second.text]).toEqual([
    "Chief of Staff created @a",
    "Chief of Staff created @b",
  ]);
  expect(first.id).not.toBe(second.id);
});

test("an ended turn's toast never comes back: the next turn's frames make a new one", () => {
  // Both turns' first frames land before their key is known.
  const t = chiefToasts({ turn: () => null });
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(2000);
  t.onTurnEnd(CHIEF);
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  const [first, second] = calls();
  expect(calls()).toHaveLength(2);
  expect(second.text).toBe("Chief of Staff created @b");
  expect(first.id).not.toBe(second.id);
});

test("a turn that ends inside its window still shows its toast", () => {
  const t = chiefToasts();
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(500);
  t.onTurnEnd(CHIEF);
  vi.advanceTimersByTime(1500);
  expect(calls().map((n) => n.text)).toEqual(["Chief of Staff created @a"]);
});

test("a new turn starting inside the last one's window shows both toasts", () => {
  let turn = "turn-1";
  const t = chiefToasts({ turn: () => turn });
  t.onOrgAction(frame("agent_created", refFor("a")));
  vi.advanceTimersByTime(500);
  turn = "turn-2";
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  const texts = calls().map((n) => n.text);
  expect(texts).toEqual(["Chief of Staff created @a", "Chief of Staff created @b"]);
  expect(new Set(calls().map((n) => n.id)).size).toBe(2);
});

test("leaving the chat mid-turn counts the changes made while it was open", () => {
  let open = true;
  const t = chiefToasts({ chatOpen: () => open });
  for (const s of ["a", "b", "c"]) t.onOrgAction(frame("agent_created", refFor(s)));
  open = false;
  t.onOrgAction(frame("agent_created", refFor("dev")));
  vi.advanceTimersByTime(2000);
  expect(calls().map((n) => n.text)).toEqual(["Chief of Staff made 4 changes"]);
});

test("a turn's count never goes down across a visit to the chat", () => {
  let open = false;
  const t = chiefToasts({ chatOpen: () => open });
  t.onOrgAction(frame("agent_created", refFor("a")));
  t.onOrgAction(frame("agent_created", refFor("b")));
  vi.advanceTimersByTime(2000);
  open = true;
  t.onOrgAction(frame("agent_created", refFor("c")));
  open = false;
  t.onOrgAction(frame("agent_created", refFor("dev")));
  const texts = calls().map((n) => n.text);
  expect(texts.at(-1)).toBe("Chief of Staff made 4 changes");
  expect(new Set(calls().map((n) => n.id)).size).toBe(1);
});

test("no toast while the Chief of Staff's chat is open", () => {
  const t = chiefToasts({ chatOpen: true });
  t.onOrgAction(frame("agent_created", refFor("a")));
  t.onOrgAction(frame("task_created", "T-12", "task"));
  vi.advanceTimersByTime(5000);
  expect(notify).not.toHaveBeenCalled();
});

test.each([
  [
    frame("agent_created", refFor("dev")),
    "Chief of Staff created @dev",
    `/agents/${refFor("dev")}/chat`,
  ],
  [
    frame("agent_restarted", refFor("dev")),
    "Chief of Staff restarted @dev",
    `/agents/${refFor("dev")}/chat`,
  ],
  [
    frame("profile_updated", "dev", "profile"),
    "Chief of Staff updated profile dev",
    "/profiles/dev",
  ],
  [frame("kit_deleted", "github", "kit"), "Chief of Staff deleted kit github", "/kits/github"],
  [
    { ...frame("task_status", "T-12", "task"), detail: "done" },
    "Chief of Staff moved T-12 to Done",
    "/tasks/T-12",
  ],
  [
    { ...frame("task_assigned", "T-12", "task"), detail: refFor("dev") },
    "Chief of Staff assigned T-12 to @dev",
    "/tasks/T-12",
  ],
  [
    { ...frame("schedule_created", "S-3", "schedule"), detail: refFor("dev") },
    "Chief of Staff scheduled a message to @dev",
    "/schedules",
  ],
  // A secret grant names whom it reached, never the secret.
  [
    frame("secret_granted", refFor("dev")),
    "Chief of Staff granted a secret to @dev",
    `/agents/${refFor("dev")}/chat`,
  ],
  [
    frame("settings_changed", "team", "settings"),
    "Chief of Staff changed team settings",
    "/settings/team",
  ],
] as const)("one owner change toasts as itself and Open goes to its subject: %#", (f, text, to) => {
  const t = chiefToasts();
  t.onOrgAction(f);
  vi.advanceTimersByTime(2000);
  const n = calls()[0];
  expect(n.text).toBe(text);
  expect(n.action.label).toBe("Open");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith(to);
});

test.each([
  ["project_created", undefined, "Chief of Staff created project Brownie"],
  ["project_updated", undefined, "Chief of Staff updated project Brownie"],
  ["project_archived", undefined, "Chief of Staff archived project Brownie"],
  ["project_restored", undefined, "Chief of Staff restored project Brownie"],
  ["project_agents_added", ["dev"], "Chief of Staff added @dev to Brownie"],
  ["project_agents_removed", ["dev", "a"], "Chief of Staff removed @dev and @a from Brownie"],
  [
    "project_agents_added",
    ["dev", "a", "b", "c"],
    "Chief of Staff added @dev, @a and 2 more to Brownie",
  ],
] as const)(
  "a project change toasts as itself and Open goes to the project's page, by its id: %s %#",
  (verb, handles, text) => {
    const t = chiefToasts();
    const f = { ...frame(verb, "Brownie", "project"), projectId: "p1" };
    t.onOrgAction(handles ? { ...f, agents: handles.map(refFor) } : f);
    vi.advanceTimersByTime(2000);
    const n = calls()[0];
    expect(n.text).toBe(text);
    expect(n.action.label).toBe("Open");
    n.action.run();
    expect(navigate).toHaveBeenCalledWith("/projects/p1");
  },
);

test("a project change without its id toasts as text with no Open", () => {
  const t = chiefToasts();
  t.onOrgAction(frame("project_created", "Brownie", "project"));
  vi.advanceTimersByTime(2000);
  expect(calls()).toEqual([
    { id: expect.any(String), text: "Chief of Staff created project Brownie" },
  ]);
});

// A secret's display name or a folder's name is text an agent can set: a bidi control can't reorder the toast.
test.each([
  frame("secret_renamed", "Evil\u202E token", "secret"),
  frame("source_added", "evil\u202Efdp.sh", "source"),
])("a name's bidi and control characters show as tokens in the toast: %#", (f) => {
  const t = chiefToasts();
  t.onOrgAction(f);
  vi.advanceTimersByTime(2000);
  const text = calls()[0].text as string;
  expect(text).not.toContain("\u202E");
  expect(text).toContain("⟨U+202E⟩");
});

// The Chief's own display name is text its owner set: a bidi control can't reorder the toast either.
test.each([1, 2])(
  "a display name's bidi control shows as a token in a toast of %i change(s)",
  (n) => {
    const t = chiefToasts({ displayName: "Chief\u202E of Staff" });
    for (let i = 0; i < n; i++) t.onOrgAction(frame("secret_renamed", `s${i}`, "secret"));
    vi.advanceTimersByTime(2000);
    const text = calls()[0].text as string;
    expect(text).not.toContain("\u202E");
    expect(text).toContain("Chief⟨U+202E⟩ of Staff");
  },
);

test("another human's toast reads 'Or's Chief of Staff created @x' and opens @x", () => {
  const t = chiefToasts();
  t.onOrgAction(frame("agent_created", refFor("dev"), "agent", OTHERS_CHIEF));
  vi.advanceTimersByTime(2000);
  const n = calls()[0];
  expect(n.text).toBe("Or's Chief of Staff created @dev");
  n.action.run();
  expect(navigate).toHaveBeenCalledWith(`/agents/${refFor("dev")}/chat`);
  expect(navigate).not.toHaveBeenCalledWith(`/agents/${OTHERS_CHIEF}/chat`);
});

// Ruling (spec §6.2, DESIGN 12.7): only the owner's own toasts may name a secret; another human's never do.
test.each([
  frame("secret_granted", "GitHub token", "secret", OTHERS_CHIEF),
  frame("secret_revoked", "GitHub token", "secret", OTHERS_CHIEF),
  frame("secret_renamed", "GitHub token", "secret", OTHERS_CHIEF),
  frame("secret_deleted", "GitHub token", "secret", OTHERS_CHIEF),
  frame("secret_granted", "GitHub token", "secret", refFor("hr")),
] as const)("another's change to a secret never toasts its name: %#", (f) => {
  const t = chiefToasts();
  t.onOrgAction(f);
  vi.advanceTimersByTime(5000);
  expect(calls().filter((n) => n.text.includes("GitHub token"))).toEqual([]);
});

// A cold principals cache (the owner on /agents): the toast looks its names up when it is due, waiting 300 ms at most.
type Found = { handles: ReadonlyMap<string, string>; ownerLabels: ReadonlyMap<string, string> };
const coldToasts = (lookup: (refs: string[]) => Promise<Found>) =>
  createOrgToasts({
    notify,
    navigate,
    handleOf: () => undefined,
    ownChief: (ref): OwnChief | undefined =>
      ref === CHIEF ? { displayName: "Chief of Staff", turnKey: "turn-1" } : undefined,
    ownerLabelOf: () => undefined,
    lookup,
  });
const after = (ms: number, found: Found) =>
  new Promise<Found>((resolve) => setTimeout(() => resolve(found), ms));

test.each([
  {
    who: "the owner's own Chief of Staff",
    by: CHIEF,
    found: { handles: new Map([[refFor("newcomer"), "newcomer"]]), ownerLabels: new Map() },
    text: "Chief of Staff created @newcomer",
  },
  {
    who: "another human's Chief of Staff",
    by: OTHERS_CHIEF,
    found: {
      handles: new Map([[refFor("newcomer"), "newcomer"]]),
      ownerLabels: new Map([[OTHERS_CHIEF, "Or's Chief of Staff"]]),
    },
    text: "Or's Chief of Staff created @newcomer",
  },
])("a cold cache: $who's toast names the subject once the lookup answers", async (c) => {
  const lookup = vi.fn((_refs: string[]) => after(100, c.found));
  const t = coldToasts(lookup);
  t.onOrgAction(frame("agent_created", refFor("newcomer"), "agent", c.by));
  await vi.advanceTimersByTimeAsync(2000);
  expect(notify).not.toHaveBeenCalled();
  expect(lookup.mock.calls[0]?.[0]).toContain(refFor("newcomer"));
  await vi.advanceTimersByTimeAsync(100);
  expect(calls().map((n) => n.text)).toEqual([c.text]);
});

test("a cold cache: a scheduled message's toast looks up whom it is sent to", async () => {
  const lookup = vi.fn((_refs: string[]) =>
    after(100, { handles: new Map([[refFor("newcomer"), "newcomer"]]), ownerLabels: new Map() }),
  );
  const t = coldToasts(lookup);
  t.onOrgAction({ ...frame("schedule_created", "S-3", "schedule"), detail: refFor("newcomer") });
  await vi.advanceTimersByTimeAsync(2000);
  expect(lookup.mock.calls[0]?.[0]).toEqual([refFor("newcomer")]);
  await vi.advanceTimersByTimeAsync(100);
  expect(calls().map((n) => n.text)).toEqual(["Chief of Staff scheduled a message to @newcomer"]);
});

test("a cold cache: a lookup slower than 300 ms gives the generic toast at 300 ms, and only that one", async () => {
  const t = coldToasts(() =>
    after(1000, { handles: new Map([[refFor("newcomer"), "newcomer"]]), ownerLabels: new Map() }),
  );
  t.onOrgAction(frame("agent_created", refFor("newcomer")));
  await vi.advanceTimersByTimeAsync(2299);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(calls().map((n) => n.text)).toEqual(["Chief of Staff created an agent"]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(notify).toHaveBeenCalledTimes(1);
});

test("a cold cache: a failed lookup gives the generic toast without waiting", async () => {
  const t = coldToasts(() => Promise.reject(new Error("offline")));
  t.onOrgAction(frame("agent_created", refFor("newcomer"), "agent", OTHERS_CHIEF));
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls().map((n) => n.text)).toEqual(["An agent created an agent"]);
});
