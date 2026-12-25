import { agyRuleProblem } from "@brownie/shared";
import { expect, test } from "vitest";
import { mirrorAgyRules, mirrorClaudeRules, mirrorCodexPrefixes } from "./bwn-rules.ts";

const BWN = "/opt/brownie/bin/bwn";

test("Bash(git push --force:*) gains its bwn run twins, keeping the :* prefix form", () => {
  expect(mirrorClaudeRules(["Bash(git push --force:*)"], BWN)).toEqual([
    "Bash(git push --force:*)",
    "Bash(bwn run git push --force:*)",
    "Bash(bwn run -- git push --force:*)",
    `Bash(${BWN} run git push --force:*)`,
    `Bash(${BWN} run -- git push --force:*)`,
    // `bwn run --env T=S … -- git push --force`: a wildcard twin can't mix with `:*`, so it uses the ` *` form.
    "Bash(bwn run * git push --force)",
    "Bash(bwn run * git push --force *)",
    `Bash(${BWN} run * git push --force)`,
    `Bash(${BWN} run * git push --force *)`,
  ]);
});

test("an exact Bash rule stays exact in its twins", () => {
  expect(mirrorClaudeRules(["Bash(npm publish)"], BWN)).toEqual([
    "Bash(npm publish)",
    "Bash(bwn run npm publish)",
    "Bash(bwn run -- npm publish)",
    `Bash(${BWN} run npm publish)`,
    `Bash(${BWN} run -- npm publish)`,
    "Bash(bwn run * npm publish)",
    `Bash(${BWN} run * npm publish)`,
  ]);
});

test("a wildcard Bash rule keeps its wildcards in its twins", () => {
  const out = mirrorClaudeRules(["Bash(git push * main)"], BWN);
  expect(out).toContain("Bash(bwn run git push * main)");
  expect(out).toContain("Bash(bwn run -- git push * main)");
  expect(out).toContain("Bash(bwn run * git push * main)");
  expect(out).toContain(`Bash(${BWN} run * git push * main)`);
});

test("a rule mixing * with a trailing :* (matched literally by Claude) gets no --env twin", () => {
  expect(mirrorClaudeRules(["Bash(git * main:*)"], BWN)).toEqual([
    "Bash(git * main:*)",
    "Bash(bwn run git * main:*)",
    "Bash(bwn run -- git * main:*)",
    `Bash(${BWN} run git * main:*)`,
    `Bash(${BWN} run -- git * main:*)`,
  ]);
});

test("a non-Bash deny rule is unchanged; bare Bash already covers bwn run", () => {
  expect(
    mirrorClaudeRules(["WebFetch(domain:x.com)", "SendMessage", "Bash", "Bash()"], BWN),
  ).toEqual(["WebFetch(domain:x.com)", "SendMessage", "Bash", "Bash()"]);
});

test("the result is deduplicated, and an empty bwnPath adds no path twins", () => {
  const twice = mirrorClaudeRules(["Bash(rm:*)", "Bash(bwn run rm:*)", "Bash(rm:*)"], BWN);
  expect(new Set(twice).size).toBe(twice.length);
  expect(mirrorClaudeRules(["Bash(rm)"], "")).toEqual([
    "Bash(rm)",
    "Bash(bwn run rm)",
    "Bash(bwn run -- rm)",
    "Bash(bwn run * rm)",
  ]);
});

test("Codex forbidden prefixes gain bwn run twins, deduplicated", () => {
  expect(
    mirrorCodexPrefixes(
      [
        ["git", "push", "--force"],
        ["git", "push", "--force"],
      ],
      BWN,
    ),
  ).toEqual([
    ["git", "push", "--force"],
    ["bwn", "run", "git", "push", "--force"],
    ["bwn", "run", "--", "git", "push", "--force"],
    [BWN, "run", "git", "push", "--force"],
    [BWN, "run", "--", "git", "push", "--force"],
  ]);
  expect(mirrorCodexPrefixes([["sudo"]], "")).toEqual([
    ["sudo"],
    ["bwn", "run", "sudo"],
    ["bwn", "run", "--", "sudo"],
  ]);
});

test.each([
  [
    "command(git push)",
    [
      "command(bwn run git push)",
      "command(bwn run -- git push)",
      `command(${BWN} run git push)`,
      `command(${BWN} run -- git push)`,
    ],
  ],
  [
    "command(regex:^curl .*)",
    [
      "command(regex:bwn run ^curl .*)",
      "command(regex:bwn run -- ^curl .*)",
      "command(regex:\\/opt\\/brownie\\/bin\\/bwn run ^curl .*)",
      "command(regex:\\/opt\\/brownie\\/bin\\/bwn run -- ^curl .*)",
    ],
  ],
  ["mcp(x/*)", []],
  ["read_file(~/.ssh)", []],
])("Antigravity %s gets its twins only", (rule, twins) => {
  expect(mirrorAgyRules([rule], BWN)).toEqual(twins);
});

test("Antigravity twins are deduplicated and need a path only when it differs", () => {
  expect(mirrorAgyRules(["command(rm)", "command(rm)"], "")).toEqual([
    "command(bwn run rm)",
    "command(bwn run -- rm)",
  ]);
});

test("a regex rule's twins still compile", () => {
  for (const twin of mirrorAgyRules(["command(regex:^curl .*)"], BWN)) {
    expect(() => new RegExp(twin.slice("command(regex:".length, -1))).not.toThrow();
    expect(agyRuleProblem(twin)).toBeUndefined();
  }
});
