import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatRow } from "./inbox.ts";
import type { InboxItem } from "./messaging.ts";
import { burstsOf, burstUrl, capTitle, viewShows } from "./notification-copy.ts";

// A stable fake ref per handle: these fixtures only need distinct, repeatable strings.
const refFor = (handle: string) => handle.padEnd(8, "0").slice(0, 8);

type ChatFixture = ChatRow & { body?: string };
type ItemFixture = InboxItem;
type LoopHold = NonNullable<InboxItem["loopHold"]>;

const PREVIEW = "SECRET-PREVIEW-MARKER-7431";
/** Someone's words as the copy shows them: in a first-strong isolate, so RTL text never reorders the copy around it. */
const iso = (text: string) => `\u2068${text}\u2069`;

const chat = (
  over: Partial<ChatFixture> & { handle?: string; name?: string } = {},
): ChatFixture => ({
  ...(over.body !== undefined ? { body: over.body } : {}),
  agent: {
    ref: refFor(over.handle ?? "ada"),
    handle: over.handle ?? "ada",
    displayName: over.name ?? "Ada",
    avatarVersion: null,
    color: null,
    kind: "persistent",
    status: "idle",
    archivedAt: null,
  },
  unread: over.unread ?? 1,
  latest: {
    messageId: "m-latest",
    preview: PREVIEW,
    createdAt: "2026-11-25T10:00:00.000Z",
    urgent: false,
  },
  firstUnreadId: over.firstUnreadId ?? "m-first",
});

let seq = 0;
const item = (over: Partial<ItemFixture> = {}): ItemFixture => {
  seq += 1;
  return {
    id: `i-${seq}`,
    messageId: `msg-${seq}`,
    kind: "notice",
    read: false,
    from: { kind: "agent", ref: refFor("dev"), handle: "dev" },
    to: "me",
    preview: PREVIEW,
    urgent: false,
    createdAt: `2026-11-25T10:${String(seq).padStart(2, "0")}:00.000Z`,
    link: { kind: "session", agentRef: refFor("dev") },
    ...over,
  };
};

const mention = (over: Partial<ItemFixture> = {}) =>
  item({
    kind: "mention",
    from: { kind: "agent", ref: refFor("dev"), handle: "dev" },
    task: { key: "T-42", title: "Ship it" },
    link: { kind: "task", key: "T-42", commentId: "c-1" },
    ...over,
  });

const errored = (about: string, over: Partial<ItemFixture> = {}) =>
  item({
    kind: "notice",
    notice: "agent_errored",
    about,
    from: { kind: "system" },
    ...over,
  });

const credential = (name: string, expiresAt: string | null, over: Partial<ItemFixture> = {}) =>
  item({
    kind: "credential",
    from: { kind: "system" },
    credential: { name, expiresAt, current: true },
    link: { kind: "credential", name },
    ...over,
  });

const loopItem = (
  holdId: string,
  over: Partial<LoopHold> = {},
  itemOver: Partial<ItemFixture> = {},
) =>
  item({
    kind: "notice",
    notice: "loop_held",
    from: { kind: "system" },
    link: { kind: "session", agentRef: refFor("a") },
    loopHold: {
      id: holdId,
      agents: [
        { ref: refFor("a"), handle: "a", status: "live" },
        { ref: refFor("b"), handle: "b", status: "live" },
      ],
      waiting: 2,
      sentOn: 3,
      resumedAt: null,
      resumedBy: null,
      ...over,
    },
    ...itemOver,
  });

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-25T12:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("chat bursts", () => {
  test("title is the agent's display name, tag follows the first unread", () => {
    const [b] = burstsOf({
      chats: [chat({ name: "Ada", unread: 3, firstUnreadId: "m-first" })],
      items: [],
    });
    expect(b).toMatchObject({
      key: `chat:${refFor("ada")}`,
      tag: `chat:${refFor("ada")}:m-first`,
      title: "Ada",
      body: `${iso(PREVIEW)} (+2 more)`,
      newestId: "m-latest",
      itemIds: [],
      open: { to: `/agents/${refFor("ada")}/chat`, search: { message: "m-first" } },
    });
  });

  test("the tag changes when the first unread changes", () => {
    const before = burstsOf({ chats: [chat({ firstUnreadId: "m-1" })], items: [] })[0]?.tag;
    const after = burstsOf({ chats: [chat({ firstUnreadId: "m-2" })], items: [] })[0]?.tag;
    expect(after).not.toBe(before);
  });

  test("the body is the newest message's text, cleaned, from its markdown body when the server sends it", () => {
    const [b] = burstsOf({
      chats: [chat({ body: "**Done.** PR is up: [#312](https://x/312), ask <@a1b2c3d4>" })],
      items: [],
      handles: new Map([["a1b2c3d4", "maya"]]),
    });
    expect(b?.body).toBe(iso("Done. PR is up: #312, ask @maya"));
  });

  test("without a body the row's preview is the text", () => {
    const [b] = burstsOf({ chats: [chat()], items: [] });
    expect(b?.body).toBe(iso(PREVIEW));
  });

  test("a leading mention of the person notified is left out", () => {
    const [b] = burstsOf({
      chats: [chat({ body: "<@a1b2c3d4> the PR is ready" })],
      items: [],
      handles: new Map([["a1b2c3d4", "or"]]),
      recipient: "a1b2c3d4",
    });
    expect(b?.body).toBe(iso("the PR is ready"));
  });

  test("Hebrew text is isolated, so the count stays after it", () => {
    const [b] = burstsOf({
      chats: [chat({ unread: 2, body: "**שלום!** הבדיקות עברו" })],
      items: [],
    });
    expect(b?.body).toBe("\u2068שלום! הבדיקות עברו\u2069 (+1 more)");
  });

  test("more unread messages are counted after the newest one's text", () => {
    const [b] = burstsOf({ chats: [chat({ unread: 3, body: "Tests pass" })], items: [] });
    expect(b?.body).toBe(`${iso("Tests pass")} (+2 more)`);
  });

  test("a long message is cut to 120 characters before the count", () => {
    const [b] = burstsOf({ chats: [chat({ unread: 2, body: "x".repeat(300) })], items: [] });
    expect(b?.body).toBe(`${iso(`${"x".repeat(119)}…`)} (+1 more)`);
  });

  test("a message with no text (only code, or an attachment) falls back to the count", () => {
    const code = burstsOf({ chats: [chat({ unread: 1, body: "```\nls\n```" })], items: [] });
    expect(code[0]?.body).toBe("1 new message");
    const empty = burstsOf({ chats: [chat({ unread: 3, body: "" })], items: [] });
    expect(empty[0]?.body).toBe("3 new messages");
  });
});

describe("mention bursts", () => {
  test("one mention titles the burst with the mentioner's handle and names the task", () => {
    const [b] = burstsOf({ chats: [], items: [mention()] });
    expect(b).toMatchObject({
      key: "task:T-42",
      title: "@dev on T-42",
      body: iso(PREVIEW),
      open: { to: "/tasks/T-42", search: { comment: "c-1" } },
    });
  });

  test("the body is the newest comment's start, cleaned, with how many more", () => {
    const older = mention({ preview: "first", createdAt: "2026-11-25T10:01:00.000Z" });
    const newer = mention({
      preview: "<@a1b2c3d4> can you **review** this?\n```diff\n+ a\n```",
      createdAt: "2026-11-25T10:09:00.000Z",
    });
    const [b] = burstsOf({
      chats: [],
      items: [older, newer],
      handles: new Map([["a1b2c3d4", "or"]]),
    });
    expect(b?.body).toBe(`${iso("@or can you review this? [code]")} (+1 more)`);
  });

  test("a mention with no text says so; the title has the task key", () => {
    const [b] = burstsOf({ chats: [], items: [mention({ preview: "" })] });
    expect(b?.body).toBe("Mentioned you");
  });

  test("several mentions on one task count them, and the open comment is the first unread", () => {
    const older = mention({
      createdAt: "2026-11-25T10:01:00.000Z",
      link: { kind: "task", key: "T-42", commentId: "c-old" },
    });
    const newer = mention({
      createdAt: "2026-11-25T10:09:00.000Z",
      link: { kind: "task", key: "T-42", commentId: "c-new" },
    });
    const [b] = burstsOf({ chats: [], items: [newer, older] });
    expect(b).toMatchObject({
      body: `${iso(PREVIEW)} (+1 more)`,
      open: { to: "/tasks/T-42", search: { comment: "c-old" } },
      newestId: newer.id,
      itemIds: [older.id, newer.id],
    });
    expect(b?.tag).toBe(`task:T-42:${older.id}`);
  });

  test("mentions from several people title the burst with the task key", () => {
    const [b] = burstsOf({
      chats: [],
      items: [
        mention({ from: { kind: "agent", ref: refFor("dev"), handle: "dev" } }),
        mention({ from: { kind: "agent", ref: refFor("qa"), handle: "qa" } }),
      ],
    });
    expect(b?.title).toBe("T-42");
  });

  test("mentions from several people start the body with the newest sender", () => {
    const [b] = burstsOf({
      chats: [],
      items: [
        mention({ from: { kind: "agent", ref: refFor("dev"), handle: "dev" }, preview: "ok" }),
        mention({
          from: { kind: "agent", ref: refFor("qa"), handle: "qa" },
          preview: "<@a1b2c3d4> QA found two issues on Android:\n1. title cut\n2. no badge",
        }),
      ],
      handles: new Map([["a1b2c3d4", "or"]]),
    });
    expect(b?.body).toBe(
      `@qa: ${iso("@or QA found two issues on Android: title cut, no badge")} (+1 more)`,
    );
  });

  test("several mentions with no text count them", () => {
    const [b] = burstsOf({
      chats: [],
      items: [mention({ preview: "" }), mention({ preview: "```\nx\n```" })],
    });
    expect(b?.body).toBe("2 mentions");
  });

  test("a long handle is capped in the title, the task key kept whole", () => {
    const long = `dev-${"x".repeat(60)}`;
    const [b] = burstsOf({
      chats: [],
      items: [mention({ from: { kind: "agent", ref: refFor("dev"), handle: long } })],
    });
    expect(b?.title).toBe(`${capTitle(`@${long}`, "handle")} on T-42`);
  });

  test("read mentions do not notify", () => {
    expect(burstsOf({ chats: [], items: [mention({ read: true })] })).toEqual([]);
  });
});

describe("error bursts", () => {
  test("an agent error titles the burst with the agent's handle and opens its session", () => {
    const [b] = burstsOf({ chats: [], items: [errored("dev")] });
    expect(b).toMatchObject({
      key: "error:dev",
      title: "@dev",
      body: "Hit an error",
      open: { to: `/agents/${refFor("dev")}/session` },
    });
  });
});

describe("credential bursts", () => {
  const EXPIRY = "2026-12-03T09:00:00.000Z";
  const day = "Dec 3";

  test("an expiring credential says when it expires, and opens its settings row", () => {
    const [b] = burstsOf({ chats: [], items: [credential("work", EXPIRY)] }, { timeZone: "UTC" });
    expect(b).toMatchObject({
      key: "credential:work",
      title: 'Credential "work"',
      body: `Expires ${day}`,
      open: { to: "/settings/credentials", search: { credential: "work" } },
    });
  });

  test("a credential past its expiry says so with the same date", () => {
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const [b] = burstsOf({ chats: [], items: [credential("work", EXPIRY)] }, { timeZone: "UTC" });
    expect(b?.body).toBe(`Expired ${day}`);
  });

  test("a credential's date is written in the given time zone", () => {
    const late = credential("work", "2026-12-14T23:30:00.000Z");
    const bodyIn = (timeZone: string) =>
      burstsOf({ chats: [], items: [late] }, { timeZone })[0]?.body;
    expect(bodyIn("UTC")).toBe("Expires Dec 14");
    expect(bodyIn("Asia/Tokyo")).toBe("Expires Dec 15");
  });

  test("Expired versus Expires follows the given now, not the clock", () => {
    const items = [credential("work", EXPIRY)];
    const at = (now: string) =>
      burstsOf({ chats: [], items }, { now: Date.parse(now), timeZone: "UTC" })[0]?.body;
    expect(at("2026-12-04T00:00:00.000Z")).toBe("Expired Dec 3");
    expect(at("2026-12-01T00:00:00.000Z")).toBe("Expires Dec 3");
  });

  test("a credential with no expiry date notifies nothing", () => {
    expect(burstsOf({ chats: [], items: [credential("work", null)] })).toEqual([]);
  });
});

const handoffItem = (
  id: string,
  over: Partial<NonNullable<InboxItem["handoff"]>> = {},
  itemOver: Partial<ItemFixture> = {},
) =>
  item({
    kind: "notice",
    notice: "handoff_requested",
    about: "ada",
    from: { kind: "system" },
    link: { kind: "session", agentRef: refFor("ada") },
    handoff: {
      id,
      reason: "SECRET-REASON-5521",
      state: "open",
      at: "2026-11-25T10:00:00.000Z",
      ...over,
    },
    ...itemOver,
  });

describe("handoff bursts", () => {
  test("an open request says who needs you at its browser, quotes its reason, and opens its Browser view", () => {
    const held = handoffItem("h-1");
    const [b] = burstsOf({ chats: [], items: [held] });
    expect(b).toMatchObject({
      key: "handoff:h-1",
      tag: "handoff:h-1",
      title: "@ada needs you at its browser",
      body: `“${iso("SECRET-REASON-5521")}”`,
      itemIds: [held.id],
      open: { to: `/agents/${refFor("ada")}/browser` },
    });
    expect(b?.resolved).toBeFalsy();
  });

  test("the reason is cleaned and capped inside the quotes", () => {
    const reason = `Please **sign in** to [GitHub](https://github.com/login) ${"and approve ".repeat(20)}`;
    const [b] = burstsOf({ chats: [], items: [handoffItem("h-1", { reason })] });
    expect(b?.body.startsWith("“\u2068Please sign in to GitHub and approve")).toBe(true);
    expect(b?.body).toMatch(/ (and|approve)…\u2069”$/);
    expect(Array.from(b?.body ?? "").length).toBeLessThanOrEqual(124);
  });

  test("a request with no reason keeps today's body", () => {
    const [b] = burstsOf({ chats: [], items: [handoffItem("h-1", { reason: "  " })] });
    expect(b?.body).toBe("Open its Browser view to take over");
  });

  test("a resolved request is marked resolved so the notifier can close it", () => {
    const [b] = burstsOf({
      chats: [],
      items: [handoffItem("h-1", { state: "handed_back", at: "2026-11-25T11:00:00.000Z" })],
    });
    expect(b?.resolved).toBe(true);
  });

  test("a long handle is middle-truncated in the title", () => {
    const [b] = burstsOf({
      chats: [],
      items: [handoffItem("h-1", {}, { about: "a".repeat(60) })],
    });
    expect(b?.title).toBe(`${capTitle(`@${"a".repeat(60)}`, "handle")} needs you at its browser`);
  });
});

describe("loop bursts", () => {
  test("a held loop titles the burst with both handles, is keyed by the hold, and opens the Inbox item", () => {
    const held = loopItem("h-9");
    const [b] = burstsOf({ chats: [], items: [held] });
    expect(b).toMatchObject({
      key: "loop:h-9",
      tag: "loop:h-9",
      title: "@a and @b",
      body: "Messages between them are held",
      itemIds: [held.id],
      open: { to: "/inbox", search: { item: held.id } },
    });
    expect(b?.resolved).toBeFalsy();
  });

  test("a resumed hold is marked resolved so the notifier can close it", () => {
    const [b] = burstsOf({
      chats: [],
      items: [
        loopItem("h-9", {
          resumedAt: "2026-11-25T11:00:00.000Z",
          resumedBy: { ref: refFor("ana"), handle: "ana" },
        }),
      ],
    });
    expect(b?.resolved).toBe(true);
  });
});

// Chief of Staff spec §9.3, design §10.5: who and how many, never the form's own words.
const FORM_TITLE = "FORM-TITLE-MARKER-3317";
const formItem = (
  form: Partial<NonNullable<InboxItem["form"]>> = {},
  itemOver: Partial<ItemFixture> = {},
) =>
  item({
    kind: "notice",
    notice: "form_requested",
    about: "dev",
    from: { kind: "system" },
    preview: `<@${refFor("dev")}> asked you for some details.`,
    link: { kind: "session", agentRef: refFor("dev") },
    form: {
      id: `f-${seq + 1}`,
      kind: "form",
      capability: null,
      state: "open",
      title: FORM_TITLE,
      fieldCount: 2,
      secretFieldCount: 1,
      resolvedAt: null,
      outcome: null,
      reason: null,
      projectName: null,
      ...form,
    },
    ...itemOver,
  });

describe("form request bursts", () => {
  test.each([
    ["one form with one secret", [{ fieldCount: 1, secretFieldCount: 1 }], "Needs a secret"],
    ["one form with two secrets", [{ fieldCount: 2, secretFieldCount: 2 }], "Needs 2 secrets"],
    ["one form with three secrets", [{ fieldCount: 3, secretFieldCount: 3 }], "Needs 3 secrets"],
    ["one form with any other field", [{ fieldCount: 3, secretFieldCount: 1 }], "Needs your input"],
    ["one form with no secret", [{ fieldCount: 1, secretFieldCount: 0 }], "Needs your input"],
    [
      "three open from the same agent",
      [
        { fieldCount: 1, secretFieldCount: 1 },
        { fieldCount: 2, secretFieldCount: 0 },
        { fieldCount: 1, secretFieldCount: 1 },
      ],
      "3 requests",
    ],
  ])("%s: titled with the requester's handle, with the matching body", (_, forms, body) => {
    const items = forms.map((f) => formItem(f));
    const bursts = burstsOf({ chats: [], items });
    const oldest = items[0] as ItemFixture;
    expect(bursts).toEqual([
      {
        key: `form:${refFor("dev")}`,
        tag: `form:${refFor("dev")}:${oldest.id}`,
        title: "@dev",
        body,
        newestId: items.at(-1)?.id,
        itemIds: items.map((i) => i.id),
        open: { to: "/inbox", search: { item: oldest.id } },
        resolved: false,
        shownOn: { kind: "form", agent: refFor("dev"), item: items.at(-1)?.id },
      },
    ]);
  });

  test.each([
    ["the Browser", "Needs the Browser", "browser"],
    ["Docker inside", "Needs Docker inside", "docker"],
  ])("an open access item for %s pushes '%s' titled with the requester", (_, body, capability) => {
    const [b] = burstsOf({
      chats: [],
      items: [
        formItem({
          kind: "access",
          capability: capability as "browser" | "docker",
          title: null,
          fieldCount: 0,
          secretFieldCount: 0,
        }),
      ],
    });
    expect(b).toMatchObject({ key: `form:${refFor("dev")}`, title: "@dev", body });
  });

  test("a request to delete a project pushes what it asks for, without the project's name", () => {
    const [b] = burstsOf({
      chats: [],
      items: [
        formItem({
          kind: "delete_project",
          title: null,
          fieldCount: 0,
          secretFieldCount: 0,
          projectName: "NAME-MARKER",
        }),
      ],
    });
    expect(b).toMatchObject({ title: "@dev", body: "Needs approval to delete a project" });
    expect(JSON.stringify(b)).not.toContain("NAME-MARKER");
  });

  test("an access request and a form from one agent group as '2 requests'", () => {
    const bursts = burstsOf({
      chats: [],
      items: [
        formItem({
          kind: "access",
          capability: "browser",
          title: null,
          fieldCount: 0,
          secretFieldCount: 0,
        }),
        formItem(),
      ],
    });
    expect(bursts.map((b) => [b.key, b.title, b.body])).toEqual([
      [`form:${refFor("dev")}`, "@dev", "2 requests"],
    ]);
  });

  test("a Chief of Staff's request to its owner is titled with its display name", () => {
    const [b] = burstsOf({
      chats: [],
      items: [formItem()],
      chiefNames: new Map([[refFor("dev"), "Chief of Staff"]]),
    });
    expect(b?.title).toBe("Chief of Staff");
  });

  test("two requesting agents are two bursts; a read or resolved request is not counted", () => {
    const bursts = burstsOf({
      chats: [],
      items: [
        formItem(),
        formItem({}, { read: true }),
        formItem({ state: "answered", resolvedAt: "2026-11-25T11:00:00.000Z" }),
        formItem({}, { about: "ops", link: { kind: "session", agentRef: refFor("ops") } }),
      ],
    });
    expect(bursts.map((b) => [b.key, b.body])).toEqual([
      [`form:${refFor("dev")}`, "Needs your input"],
      [`form:${refFor("ops")}`, "Needs your input"],
    ]);
  });

  test("no push body or title contains the title, a label or a secret name", () => {
    // Only the title reaches the item; labels and secret names never do (the server never puts them in the preview).
    const bursts = burstsOf({
      chats: [],
      items: [formItem(), formItem({ fieldCount: 1, secretFieldCount: 1 }), formItem()],
      chiefNames: new Map(),
    });
    expect(bursts).toHaveLength(1);
    for (const b of bursts) expect(`${b.title}\n${b.body}`).not.toContain(FORM_TITLE);
  });
});

describe("what does not notify", () => {
  test.each([
    ["a task event", item({ kind: "task_event", fact: "done", task: { key: "T-1", title: "x" } })],
    ["a server restart", item({ notice: "server_restarted" })],
    ["a worktrees-kept notice", item({ notice: "worktrees_kept" })],
  ])("%s produces no burst", (_, i) => {
    expect(burstsOf({ chats: [], items: [i] })).toEqual([]);
  });
});

describe("errors, credentials and held loops carry no message text", () => {
  test("their titles and bodies never contain the item's preview", () => {
    const bursts = burstsOf({
      chats: [],
      items: [errored("dev"), credential("work", "2026-12-03T09:00:00.000Z"), loopItem("h-1")],
    });
    expect(bursts.length).toBe(3);
    for (const b of bursts) {
      expect(b.title).not.toContain(PREVIEW);
      expect(b.body).not.toContain(PREVIEW);
    }
  });
});

describe("capTitle", () => {
  test("a 60-character handle is middle-truncated to 40 characters, keeping both ends", () => {
    const handle = `@${"a".repeat(30)}${"z".repeat(29)}`;
    const out = capTitle(handle, "handle");
    expect(out).toHaveLength(40);
    expect(out.startsWith("@aaa")).toBe(true);
    expect(out.endsWith("zzz")).toBe(true);
    expect(out).toContain("…");
  });

  test("a 60-character display name is end-truncated to 40 characters", () => {
    const name = "N".repeat(60);
    const out = capTitle(name, "name");
    expect(out).toHaveLength(40);
    expect(out.startsWith("NNN")).toBe(true);
    expect(out.endsWith("…")).toBe(true);
  });

  test("a session's 45-character display name titles its push as the cut head plus the whole tail", () => {
    const name = `Factory ${"C".repeat(27)} · pricing`;
    expect(name).toHaveLength(45);
    const base = chat({ name });
    const [b] = burstsOf({
      chats: [{ ...base, agent: { ...base.agent, kind: "session" } }],
      items: [],
    });
    expect(b?.title).toHaveLength(40);
    expect(b?.title.startsWith("Factory CCC")).toBe(true);
    expect(b?.title.endsWith("… · pricing")).toBe(true);
    expect(capTitle(name, "tail-name")).toBe(b?.title);
  });

  test("a session whose name repeats keeps its id in the push title, even capped", () => {
    const sess = (name: string, nameRepeats: boolean) => {
      const base = chat({ name });
      return {
        ...base,
        agent: {
          ...base.agent,
          kind: "session" as const,
          handle: "of-cpo-pricing-k7x2m",
          session: { name: "pricing", nameRepeats, parentRef: "p" },
        },
      };
    };
    const title = (name: string, repeats: boolean) =>
      burstsOf({ chats: [sess(name, repeats)], items: [] })[0]?.title;
    expect(title("Factory CPO · pricing", true)).toBe("Factory CPO · pricing · k7x2m");
    expect(title("Factory CPO · pricing", false)).toBe("Factory CPO · pricing");
    const long = title(`Factory ${"C".repeat(27)} · pricing`, true);
    expect(long).toHaveLength(40);
    expect(long?.endsWith("… · k7x2m")).toBe(true);
  });

  test("a 45-character agent name still end-truncates", () => {
    const name = `${"N".repeat(30)} · ${"x".repeat(12)}`;
    expect(name).toHaveLength(45);
    const [b] = burstsOf({ chats: [chat({ name })], items: [] });
    expect(b?.title).toBe(`${name.slice(0, 39)}…`);
  });

  test("a tail-name with no tail, or a tail too long to keep, end-truncates", () => {
    expect(capTitle("N".repeat(60), "tail-name")).toBe(`${"N".repeat(39)}…`);
    expect(capTitle(`Head · ${"t".repeat(50)}`, "tail-name")).toHaveLength(40);
  });

  test("a title at or under 40 characters is unchanged", () => {
    expect(capTitle("@dev", "handle")).toBe("@dev");
    expect(capTitle("x".repeat(40), "name")).toBe("x".repeat(40));
  });

  test("a long handle reaches the notification title capped", () => {
    const long = `dev-${"x".repeat(60)}`;
    const [b] = burstsOf({ chats: [], items: [errored(long)] });
    expect(b?.title.length).toBeLessThanOrEqual(40);
  });
});

describe("plurals", () => {
  test.each([
    [1, "1 new message"],
    [2, "2 new messages"],
  ])("%i unread with no text reads %s", (n, body) => {
    expect(burstsOf({ chats: [chat({ unread: n, body: "" })], items: [] })[0]?.body).toBe(body);
  });

  test("the more count is formatted", () => {
    const [b] = burstsOf({ chats: [chat({ unread: 1235, body: "hi" })], items: [] });
    expect(b?.body).toBe(`${iso("hi")} (+1,234 more)`);
  });
});

describe("burstUrl", () => {
  test.each([
    [{ to: "/inbox" }, "/inbox"],
    [{ to: "/agents/x/chat", search: { message: "m1" } }, "/agents/x/chat?message=m1"],
    [{ to: "/tasks/T-1", search: { comment: 7, tab: "a b" } }, "/tasks/T-1?comment=7&tab=a+b"],
    [{ to: "/inbox", search: {} }, "/inbox"],
  ])("%j opens %s", (open, url) => {
    expect(burstUrl(open)).toBe(url);
  });
});

describe("where a burst is shown", () => {
  test("a chat burst is shown on its agent's chat; a mention on its task; an error on its agent", () => {
    const shown = burstsOf({
      chats: [chat({ handle: "ada" })],
      items: [mention(), errored("dev")],
    }).map((b) => [b.key, b.shownOn]);
    expect(shown).toEqual([
      [`chat:${refFor("ada")}`, { kind: "chat", agent: refFor("ada") }],
      ["task:T-42", { kind: "task", key: "T-42" }],
      ["error:dev", { kind: "agent", agent: refFor("dev") }],
    ]);
  });

  test("a form request is shown on its requester's chat and on its newest item's Inbox pane", () => {
    const items = [formItem(), formItem()];
    const [b] = burstsOf({ chats: [], items });
    expect(b?.shownOn).toEqual({ kind: "form", agent: refFor("dev"), item: items[1]?.id });
  });

  test("an error whose item links nowhere, a held loop and a credential are shown nowhere", () => {
    const bursts = burstsOf({
      chats: [],
      items: [
        errored("dev", { link: { kind: "credential", name: "x" } }),
        loopItem("h-1"),
        credential("work", "2099-01-01T00:00:00Z"),
      ],
    });
    expect(bursts).toHaveLength(3);
    for (const b of bursts) expect(b.shownOn).toBeUndefined();
  });
});

describe("viewShows", () => {
  const A = "agent-a0";
  const B = "agent-b0";
  test.each([
    ["A's chat shows A's chat burst", { kind: "chat", agent: A }, { kind: "chat", agent: A }, true],
    [
      "A's chat does not show B's chat burst",
      { kind: "chat", agent: A },
      { kind: "chat", agent: B },
      false,
    ],
    [
      "A's session does not show A's chat burst",
      { kind: "agent", agent: A },
      { kind: "chat", agent: A },
      false,
    ],
    [
      "A's chat shows A's error burst",
      { kind: "chat", agent: A },
      { kind: "agent", agent: A },
      true,
    ],
    [
      "A's other pages show A's error burst",
      { kind: "agent", agent: A },
      { kind: "agent", agent: A },
      true,
    ],
    [
      "B's pages do not show A's error burst",
      { kind: "agent", agent: B },
      { kind: "agent", agent: A },
      false,
    ],
    ["T-2 shows T-2's mentions", { kind: "task", key: "T-2" }, { kind: "task", key: "T-2" }, true],
    [
      "T-2 does not show T-3's mentions",
      { kind: "task", key: "T-2" },
      { kind: "task", key: "T-3" },
      false,
    ],
    [
      "a task does not show an agent's burst",
      { kind: "task", key: A },
      { kind: "agent", agent: A },
      false,
    ],
    [
      "A's chat shows A's form request",
      { kind: "chat", agent: A },
      { kind: "form", agent: A, item: "i1" },
      true,
    ],
    [
      "the request's Inbox pane shows it",
      { kind: "inbox", item: "i1" },
      { kind: "form", agent: A, item: "i1" },
      true,
    ],
    [
      "another item's Inbox pane does not show it",
      { kind: "inbox", item: "i2" },
      { kind: "form", agent: A, item: "i1" },
      false,
    ],
    [
      "A's other pages do not show A's form request",
      { kind: "agent", agent: A },
      { kind: "form", agent: A, item: "i1" },
      false,
    ],
    [
      "B's chat does not show A's form request",
      { kind: "chat", agent: B },
      { kind: "form", agent: A, item: "i1" },
      false,
    ],
    [
      "an Inbox pane does not show a chat or an error burst",
      { kind: "inbox", item: A },
      { kind: "agent", agent: A },
      false,
    ],
  ] as const)("%s", (_, window, burst, expected) => {
    expect(viewShows(window, burst)).toBe(expected);
  });
});

describe("a hidden Chief of Staff's about", () => {
  const hidden = (ref: string, ownerLabel: string, over: Partial<ItemFixture> = {}) =>
    item({
      kind: "notice",
      notice: "agent_errored",
      about: { ref, private: { ownerLabel } },
      from: { kind: "system" },
      ...over,
    });

  test("the error title reads the owner label, with no handle or ref", () => {
    const [b] = burstsOf({ chats: [], items: [hidden("refzed00", "Zed's Chief of Staff")] });
    expect(b?.title).toBe("Zed's Chief of Staff");
    expect(`${b?.title} ${b?.body}`).not.toMatch(/refzed00|\[object Object\]/);
  });

  test("two different hidden Chiefs are two bursts, keyed by ref", () => {
    const bursts = burstsOf({
      chats: [],
      items: [
        hidden("refzed00", "Zed's Chief of Staff"),
        hidden("refamy00", "Amy's Chief of Staff"),
      ],
    });
    expect(bursts.map((b) => b.key).sort()).toEqual(["error:refamy00", "error:refzed00"]);
  });
});
