import type { AgentSummary, Projects } from "@brownie/shared";
import { expect, test } from "vitest";
import { agentSummary } from "@/test/session-fixtures";
import {
  afterSave,
  editTo,
  NO_PROJECT_EDIT,
  projectsOf,
  resolveEdit,
  rootAgent,
  withChange,
  withSent,
} from "./agent-projects";

const list = (of: Record<string, string[]>): Projects => ({
  projects: Object.entries(of).map(([id, refs]) => ({
    id,
    name: id,
    folder: id,
    description: "",
    agents: refs.map((ref) => ({ ref, sessions: 0, spawned: 0, host: false })),
    hostAccess: false,
    blocked: false,
    createdBy: null,
    createdAt: "2026-12-10T10:00:00.000Z",
    archived: null,
    deletion: null,
  })),
  archived: [],
  everyone: { blocked: false },
});

const LIST = list({ a: ["dev"], b: [], c: ["gus", "dev"] });
const edit = (added: string[] = [], removed: string[] = []) => ({ added, removed });

test("an agent's projects are the ones that list it, in the list's order", () => {
  expect(projectsOf(LIST, "dev")).toEqual(["a", "c"]);
  expect(projectsOf(LIST, "ada")).toEqual([]);
});

test.each([
  ["nothing edited", ["a"], NO_PROJECT_EDIT, ["a"], [], []],
  ["an add", ["a"], edit(["b"]), ["a", "b"], ["b"], []],
  ["a remove", ["a", "c"], edit([], ["a"]), ["c"], [], ["a"]],
  ["shown in the list's order", ["c"], edit(["a"]), ["a", "c"], ["a"], []],
  ["somebody else added one meanwhile", ["a", "c"], edit(["b"]), ["a", "b", "c"], ["b"], []],
  ["somebody else added the one I picked", ["a", "b"], edit(["b"]), ["a", "b"], [], []],
  ["somebody else removed the one I removed", ["c"], edit([], ["a"]), ["c"], [], []],
  ["one that is gone from the list", ["a", "gone"], edit(["lost"], ["gone"]), ["a"], [], []],
])("resolveEdit: %s", (_case, saved, e, value, add, remove) => {
  expect(resolveEdit(LIST, saved, e)).toEqual({ value, change: { add, remove } });
});

test("a pick and a chip removed again are no change", () => {
  const picked = editTo(NO_PROJECT_EDIT, ["a"], ["a", "b"], ["a"]);
  expect(picked).toEqual(edit(["b"]));
  const back = editTo(picked, ["a", "b"], ["a"], ["a"]);
  expect(back).toEqual(NO_PROJECT_EDIT);
  expect(resolveEdit(LIST, ["a"], back).change).toEqual({ add: [], remove: [] });
});

test("a chip removed and picked again is no change", () => {
  const removed = editTo(NO_PROJECT_EDIT, ["a", "c"], ["c"], ["a", "c"]);
  expect(removed).toEqual(edit([], ["a"]));
  expect(editTo(removed, ["c"], ["c", "a"], ["a", "c"])).toEqual(NO_PROJECT_EDIT);
});

test("an edit keeps what it had", () => {
  expect(editTo(edit(["b"], ["a"]), ["b", "c"], ["b"], ["a", "c"])).toEqual(
    edit(["b"], ["a", "c"]),
  );
});

test("a chip I picked that somebody else added meanwhile is removed by one ✕", () => {
  const removed = editTo(edit(["b"]), ["a", "b"], ["a"], ["a", "b"]);
  expect(removed).toEqual(edit([], ["b"]));
});

test("a project I removed that somebody else removed too comes back with one pick", () => {
  const picked = editTo(edit([], ["a"]), ["c"], ["c", "a"], ["c"]);
  expect(picked).toEqual(edit(["a"]));
});

const change = (add: string[] = [], remove: string[] = []) => ({ add, remove });

test.each([
  // While a save is on its way, a read may have its change already, and it may still be undone.
  [
    "a running add the list has already",
    ["a", "b"],
    edit(["b"]),
    change(["b"]),
    ["a", "b"],
    ["b"],
    [],
  ],
  [
    "a running removal the list has already",
    ["c"],
    edit([], ["a"]),
    change([], ["a"]),
    ["c"],
    [],
    ["a"],
  ],
  ["a running add taken back in the field", ["a"], edit(), change(["b"]), ["a"], [], []],
  [
    "a failed add that stands, the edit dropped",
    ["a", "b"],
    edit(),
    change(["b"]),
    ["a", "b"],
    [],
    [],
  ],
  [
    "a failed add that stands, taken out",
    ["a", "b"],
    edit([], ["b"]),
    change(["b"]),
    ["a"],
    [],
    ["b"],
  ],
])("withSent: %s", (_case, saved, e, sent, value, add, remove) => {
  const r = withSent(LIST, saved, e, sent);
  expect(r.value).toEqual(value);
  expect(r.change).toEqual({ add, remove });
});

test("withChange: what the agent has with a saved change", () => {
  expect(withChange(["a", "c"], change(["b", "c"], ["a"]))).toEqual(["c", "b"]);
});

test.each([
  ["nothing done meanwhile", edit(["b"], ["a"]), edit()],
  ["another picked", edit(["b", "x"], ["a"]), edit(["x"])],
  ["another removed", edit(["b"], ["a", "c"]), edit([], ["c"])],
  ["the added one taken out", edit([], ["a"]), edit([], ["b"])],
  ["the added one taken out after the list had it", edit([], ["a", "b"]), edit([], ["b"])],
  ["the removed one picked again", edit(["b"], []), edit(["a"])],
])("afterSave: %s", (_case, now, left) => {
  expect(afterSave(now, edit(["b"], ["a"]), change(["b"], ["a"]))).toEqual(left);
});

const agent = (handle: string, over: Partial<AgentSummary> = {}) =>
  agentSummary({ handle, ...over });
const under = (a: AgentSummary) => ({
  reportsTo: { kind: "agent" as const, ref: a.ref, handle: a.handle },
});
const byRef = (...agents: AgentSummary[]) => new Map(agents.map((a) => [a.ref, a]));

test("rootAgent: the persistent agent above, through sessions and spawned agents", () => {
  const lead = agent("lead");
  const dev = agent("dev", under(lead));
  const session = agent("dev-x", { kind: "session", ...under(dev) });
  const spawned = agent("scout", { kind: "ephemeral", ...under(session) });
  const all = byRef(lead, dev, session, spawned);
  expect(rootAgent(all, spawned)).toBe(dev);
  expect(rootAgent(all, session)).toBe(dev);
  expect(rootAgent(all, dev)).toBe(dev);
});

test("rootAgent: undefined with an agent on the way that isn't known, a person above, or a circle", () => {
  const dev = agent("dev");
  const spawned = agent("scout", { kind: "ephemeral", ...under(dev) });
  expect(rootAgent(byRef(spawned), spawned)).toBeUndefined();
  const loose = agent("loose", { kind: "ephemeral" });
  expect(rootAgent(byRef(loose), loose)).toBeUndefined();
  const a = agent("a", { kind: "ephemeral", ...under(agent("b")) });
  const b = agent("b", { kind: "ephemeral", ...under(a) });
  expect(rootAgent(byRef(a, b), a)).toBeUndefined();
});
