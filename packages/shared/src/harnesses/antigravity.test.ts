import { expect, test } from "vitest";
import {
  ANTIGRAVITY,
  agyRuleProblem,
  antigravityEfforts,
  antigravityJsonSchema,
  antigravityPermissions,
  parseAgyRule,
} from "./antigravity.ts";
import { HARNESS_POLICIES, HARNESSES } from "./index.ts";

test.each([
  ["command(rm -rf)", { action: "command", target: "rm -rf" }],
  ["mcp(github/*)", { action: "mcp", target: "github/*" }],
  ["read_file(/home/agent/.ssh)", { action: "read_file", target: "/home/agent/.ssh" }],
])("parseAgyRule reads %s", (rule, want) => expect(parseAgyRule(rule)).toEqual(want));

test.each([
  "shell(ls)",
  "command()",
  "command(rm",
  "rm -rf",
  "command(regex:[)",
  "read_file(src/*.ts)",
  "write_file(~bob/x)",
  "read_file(/etc/**)",
])("parseAgyRule refuses %s", (rule) => expect(parseAgyRule(rule)).toBeUndefined());

test("parseAgyRule takes ~/ and a whole-target star", () => {
  expect(parseAgyRule("read_file(~/.ssh)")).toEqual({ action: "read_file", target: "~/.ssh" });
  expect(parseAgyRule("write_file(*)")).toEqual({ action: "write_file", target: "*" });
  expect(parseAgyRule("command(regex:^rm )")?.action).toBe("command");
});

test("agyRuleProblem words each refusal", () => {
  expect(agyRuleProblem("command(rm -rf)")).toBeUndefined();
  expect(agyRuleProblem("read_file(src/*.ts)")).toBe("Use a folder path, not a glob.");
  expect(agyRuleProblem("write_file(~bob/x)")).toBe("Use ~/ or an absolute path.");
  expect(agyRuleProblem("rm -rf")).toBe(
    "Not an Antigravity rule: use action(target), like command(rm -rf).",
  );
});

// agy matches a command regex with RE2: no lookaround, no backreferences (spec §16 S5).
test.each([
  ["a bad pattern", "command(regex:[)", "This regex doesn't compile."],
  ["a lookahead", "command(regex:^rm (?=-rf))", "This regex doesn't compile."],
  ["a negative lookahead", "command(regex:^git (?!status))", "This regex doesn't compile."],
  ["a lookbehind", "command(regex:(?<=sudo )rm)", "This regex doesn't compile."],
  ["a negative lookbehind", "command(regex:(?<!sudo )rm)", "This regex doesn't compile."],
  ["a numbered backreference", "command(regex:(a)\\1)", "This regex doesn't compile."],
  ["a named backreference", "command(regex:(?<x>a)\\k<x>)", "This regex doesn't compile."],
  ["an alternation", "command(regex:^(rm|mv) )", undefined],
  ["a character class", "command(regex:^curl [^|]*\\|)", undefined],
  ["a named group", "command(regex:(?<x>a)b)", undefined],
  ["an escaped backslash before a digit", "command(regex:a\\\\1)", undefined],
  ["a lookahead inside a character class", "command(regex:[(?=]x)", undefined],
  [
    "a backreference after a character class",
    "command(regex:[a](b)\\1)",
    "This regex doesn't compile.",
  ],
  ["an escaped slash", "command(regex:^rm\\/tmp)", undefined],
  [
    "an escaped bracket before a lookahead",
    "command(regex:\\[(?=a))",
    "This regex doesn't compile.",
  ],
  ["\\Z, which RE2 lacks", "command(regex:a\\Z)", "This regex doesn't compile."],
  ["a stray letter escape", "command(regex:\\q)", "This regex doesn't compile."],
  ["an inline flag", "command(regex:(?i)curl)", "This regex doesn't compile."],
])("agyRuleProblem on a regex rule with %s", (_n, rule, want) =>
  expect(agyRuleProblem(rule)).toBe(want),
);

test("removing a deny rule loosens; adding one doesn't", () => {
  const before = { deny: ["command(rm)", "mcp(x/*)"] };
  expect(antigravityPermissions.loosens(before, { deny: ["mcp(x/*)"] })).toEqual([
    {
      severity: "error",
      file: "antigravity.json",
      path: "deny.0",
      message: "Deny rules can only be removed by a human.",
    },
  ]);
  expect(
    antigravityPermissions.loosens(before, { deny: [...before.deny, "command(curl)"] }),
  ).toEqual([]);
});

test("read keeps only well-formed rules", () =>
  expect(
    antigravityPermissions.read({ settings: { deny: ["command(rm)", 3, "bogus"] } } as never),
  ).toEqual({ deny: ["command(rm)"] }));

test("antigravity.json is strict and bounded", () => {
  expect(antigravityJsonSchema.safeParse({ deny: ["command(rm)"] }).success).toBe(true);
  expect(antigravityJsonSchema.safeParse({}).success).toBe(true);
  expect(antigravityJsonSchema.safeParse({ allow: [] }).success).toBe(false);
  expect(antigravityJsonSchema.safeParse({ deny: [""] }).success).toBe(false);
});

test("the registry holds antigravity", () => {
  expect(HARNESSES.antigravity).toBe(ANTIGRAVITY);
  expect(HARNESS_POLICIES.antigravity).toBe(antigravityPermissions);
  expect(ANTIGRAVITY).toMatchObject({
    id: "antigravity",
    label: "Antigravity",
    localRisk: "antigravity-local",
    credentialKinds: ["google", "api_key"],
    credentialHints: { google: "Free plan works", api_key: "Recommended for large fleets" },
    efforts: [],
    configFiles: ["antigravity.json"],
    permissionsFile: "antigravity.json",
    yamlKeys: [],
    agentEditable: ["deny"],
  });
  expect(ANTIGRAVITY.capabilities).toEqual({
    backgroundTasks: true,
    monitors: false,
    subagents: true,
    crons: true,
    compaction: true,
    slashCommands: true,
    interrupt: true,
    stopTask: false,
    rateLimitSignals: false,
    permissionDenials: true,
    midTurnInput: "steer",
    selfStartedTurns: true,
    sessions: true,
  });
  expect(antigravityEfforts({ efforts: ["low"] })).toEqual(["low"]);
  expect(antigravityEfforts(undefined)).toEqual([]);
});
