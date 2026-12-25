import { agyRuleProblem } from "@brownie/shared";
import { expect, test } from "vitest";
import { agyDenyRules } from "./deny.ts";

const BWN = "/usr/local/bin/bwn";
const o = { home: "/home/agent", agyPaths: ["/opt/agy/bin/agy"], bwnPath: BWN };
const twins = (p: string) => [
  `command(bwn run ${p})`,
  `command(bwn run -- ${p})`,
  `command(${BWN} run ${p})`,
  `command(${BWN} run -- ${p})`,
];

test("command(git push) gets four bwn run twins", () => {
  const out = agyDenyRules(["command(git push)"], o);
  expect(out[0]).toBe("command(git push)");
  expect(out).toEqual(expect.arrayContaining(twins("git push")));
});

test("command(regex:^curl .*) gets four twins that compile", () => {
  const out = agyDenyRules(["command(regex:^curl .*)"], o);
  const mirrored = out.filter((r) => r.startsWith("command(regex:") && r.includes("run"));
  expect(mirrored).toHaveLength(4);
  for (const r of mirrored) {
    expect(agyRuleProblem(r)).toBeUndefined();
    expect(() => new RegExp(r.slice("command(regex:".length, -1))).not.toThrow();
    expect(r).toContain("^curl .*");
  }
});

test("a bare ~/ target expands to the home with no trailing slash", () => {
  const out = agyDenyRules(["read_file(~/)"], { ...o, home: "/home/agent/" });
  expect(out[0]).toBe("read_file(/home/agent)");
});

test.each([
  ["docker", "/home/agent", "read_file(/home/agent/.ssh)"],
  ["host", "/Users/or", "read_file(/Users/or/.ssh)"],
])("read_file(~/.ssh) on %s expands to the runner's home", (_k, home, want) => {
  const out = agyDenyRules(["read_file(~/.ssh)", "write_file(/etc)"], { ...o, home });
  expect(out[0]).toBe(want);
  expect(out[1]).toBe("write_file(/etc)");
  expect(out).not.toContain("read_file(~/.ssh)");
});

test("a typed ~/.ssh on an ssh host expands to both homes, the process home first", () => {
  const out = agyDenyRules(["read_file(~/.ssh)"], {
    ...o,
    home: "/home/u/.brownie/homes/a",
    extraHomes: ["/home/u"],
  });
  expect(out.slice(0, 2)).toEqual([
    "read_file(/home/u/.brownie/homes/a/.ssh)",
    "read_file(/home/u/.ssh)",
  ]);
});

test("an extra home equal to the process home adds no second rule", () => {
  const out = agyDenyRules(["write_file(~/.ssh)"], { ...o, extraHomes: ["/home/agent/"] });
  expect(out.filter((r) => r.startsWith("write_file("))).toEqual(["write_file(/home/agent/.ssh)"]);
});

test("the built-ins are always there, with each absolute agy path", () => {
  expect(agyDenyRules([], o).slice(0, 6)).toEqual([
    "command(agy logout)",
    "command(agy login)",
    "command(/opt/agy/bin/agy logout)",
    "command(/opt/agy/bin/agy login)",
    "command(/usr/local/bin/agy logout)",
    "command(/usr/local/bin/agy login)",
  ]);
  const out = agyDenyRules([], { ...o, agyPaths: ["agy"] });
  expect(out).toContain("command(/usr/local/bin/agy logout)");
  expect(out).toEqual(expect.arrayContaining(twins("agy logout")));
  expect(out.filter((r) => r === "command(agy logout)")).toHaveLength(1);
});

test("a stored invalid rule is dropped", () => {
  const out = agyDenyRules(["rm -rf", "read_file(src/*.ts)", "command(regex:[)", "mcp(x/y)"], o);
  expect(out[0]).toBe("mcp(x/y)");
  expect(out.some((r) => r.includes("src/*.ts") || r.includes("rm -rf"))).toBe(false);
});

test("duplicates collapse", () => {
  const out = agyDenyRules(["command(agy logout)", "command(git push)", "command(git push)"], o);
  expect(out.filter((r) => r === "command(agy logout)")).toHaveLength(1);
  expect(out.filter((r) => r === "command(git push)")).toHaveLength(1);
  expect(new Set(out).size).toBe(out.length);
});

test("mcp(x/*) gets no twins", () => {
  expect(agyDenyRules(["mcp(x/*)"], o).filter((r) => r.includes("x/*"))).toEqual(["mcp(x/*)"]);
});

test("a ~ in a command or mcp rule is left as typed", () => {
  expect(agyDenyRules(["command(cat ~/.ssh/id)"], o)[0]).toBe("command(cat ~/.ssh/id)");
});
