import { describe, expect, test } from "vitest";
import {
  cleanProjectName,
  folderMatchesName,
  projectFolderOf,
  projectNameKey,
  projectNameProblem,
  typedNameMatches,
} from "./project-names.ts";

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("project names", () => {
  test.each([
    [" Brownie ", "brownie"],
    ["Q3/Q4 launch", "q3-q4-launch"],
    ["Проект Ёлка", "проект-ёлка"],
    ["हिन्दी परियोजना", "हिन्दी-परियोजना"],
    ["❤️ Launch", "launch"],
    ["می\u200cخواهم", "میخواهم"],
    ["../../agents", "agents"],
    [".hidden", "hidden"],
    ["R＜D", "r-d"],
    ["@dev's notes", "dev-s-notes"],
  ])("%j is accepted and gets the folder %j", (name, folder) => {
    expect(projectNameProblem(name)).toBeUndefined();
    expect(projectFolderOf(name)).toBe(folder);
  });

  test.each([
    ["🚀", "no_letters"],
    [".", "no_letters"],
    ["..", "no_letters"],
    ["---", "no_letters"],
    ["\u0301", "no_letters"],
    ["", "empty"],
    ["  ", "empty"],
    ["x".repeat(41), "long"],
    ["Brow\u200bnie", "invisible"],
    ["Brownie\u202e", "invisible"],
    ["\u3164", "invisible"],
    // An empty Braille cell: a symbol, but it looks like a space.
    ["\u2800", "invisible"],
    ["Brow\u2800nie", "invisible"],
    ["a\u00adb", "invisible"],
    ["\t \u3000\n", "empty"],
    // Not white space to Unicode, though JavaScript's `\s` has it.
    ["a\ufeffb", "invisible"],
    ["\ufeffBrownie", "invisible"],
    ["Brownie \ufeff", "invisible"],
    // Cleaning a name for agents takes these out, so it would read as another name.
    ["R<D", "unlistable"],
    ["Brownie >", "unlistable"],
    ["<@k7x2m9qd> notes", "unlistable"],
    ["EVERYONE", "everyone"],
    ["Ｅveryone", "everyone"],
    // Another key, but the folder would be Everyone's.
    ["Everyone!", "everyone"],
    ["(everyone)", "everyone"],
    [".everyone.", "everyone"],
    ["Everyone 🚀", "everyone"],
    // The second word is one character too big for the folder, so the cut leaves the first.
    [`Everyone a${"\u0f77".repeat(30)}`, "everyone"],
  ])("%j is refused as %s", (name, problem) => {
    expect(projectNameProblem(name)).toBe(problem);
  });

  test.each([
    "Brownie  launch",
    "Brownie\u00a0launch",
    "Brownie\u3000launch",
    "Brownie\tlaunch",
    "Brownie\r\nlaunch",
    "Brownie\u2003\u2028 launch",
    "\u3000Brownie launch\t ",
  ])("any run of white space in %j is one space, and none is at the ends", (name) => {
    expect(cleanProjectName(name)).toBe("Brownie launch");
    expect(projectNameProblem(name)).toBeUndefined();
    expect(projectNameKey(name)).toBe("brownie launch");
  });

  test("the length counts the name after its white space is one space", () => {
    expect(projectNameProblem(`${"a".repeat(20)}     ${"b".repeat(19)}`)).toBeUndefined();
  });

  test("a joiner is kept beside the white space that is changed", () => {
    expect(cleanProjectName("می\u200cخواهم\u3000 👩\u200d💻")).toBe("می\u200cخواهم 👩\u200d💻");
  });

  test("a character that isn't assigned yet is accepted", () => {
    expect(projectNameProblem("Brownie \u0378")).toBeUndefined();
  });

  test("the length is 40 characters, not 40 UTF-16 units", () => {
    expect(projectNameProblem("𠮷".repeat(40))).toBeUndefined();
    expect(projectNameProblem("𠮷".repeat(41))).toBe("long");
  });

  test("either encoding, any letter case and full-width letters are one name", () => {
    const keys = ["Café", "Cafe\u0301", "CAFÉ", "Ｃafé"].map(projectNameKey);
    expect(new Set(keys)).toEqual(new Set(["café"]));
  });

  test("a joiner doesn't make another name", () => {
    expect(projectNameKey("می\u200cخواهم")).toBe(projectNameKey("میخواهم"));
  });

  test("a folder that grows past 200 bytes is cut between characters, before the suffix", () => {
    const folder = projectFolderOf("ﷺ".repeat(40), 2);
    expect(folder.endsWith("-2")).toBe(true);
    expect(bytes(folder)).toBeLessThanOrEqual(202);
    // What is kept is the start of the full folder, with no hyphen left at the cut.
    const kept = folder.slice(0, -2);
    expect(projectFolderOf("ﷺ".repeat(40))).toBe(kept);
    expect(kept.startsWith("صلى-الله-عليه-وسلم")).toBe(true);
    expect(kept.endsWith("-")).toBe(false);
  });

  test("the cut never separates a letter from its marks", () => {
    // 6 bytes each: 33 fit in 200, and the 2 bytes left over would hold the next letter without its marks.
    const cluster = "ת\u05b0\u05bc";
    expect(projectFolderOf(cluster.repeat(40))).toBe(cluster.repeat(33));
  });

  test.each(["\u0f77", "\u0f79"])(
    "one character that grows past 200 bytes with %j is cut inside, never to nothing",
    (mark) => {
      const name = `a${mark.repeat(39)}`;
      expect(projectNameProblem(name)).toBeUndefined();
      const folder = projectFolderOf(name);
      expect(folder.startsWith("a")).toBe(true);
      expect(bytes(folder)).toBeLessThanOrEqual(200);
      expect(projectFolderOf(name, 2)).toBe(`${folder}-2`);
    },
  );

  test("a cut that lands after a hyphen doesn't leave it at the end", () => {
    expect(projectFolderOf(`${"a".repeat(199)} b`)).toBe("a".repeat(199));
  });
});

describe("a folder and the name", () => {
  test.each([
    ["brownie", "Brownie", true],
    ["brownie", "BROWNIE", true],
    ["brownie-2", "Brownie", true],
    ["brownie-12", "Brownie", true],
    ["q3-4", "Q3/4", true],
    ["brownie", "Cocoa", false],
    ["brownie-2", "Cocoa", false],
    ["brownie-1", "Brownie", false],
    ["brownie-launch", "Brownie", false],
  ])("the folder %j for the name %j: %s", (folder, name, matches) => {
    expect(folderMatchesName(folder, name)).toBe(matches);
  });
});

describe("the typed name", () => {
  test.each([
    ["میخواهم", "می\u200cخواهم"],
    ["Cafe\u0301", "Café"],
    ["❤ Launch", "❤️ Launch"],
    [" Brownie ", "Brownie"],
    ["Brownie  launch", "Brownie launch"],
    ["\u3000Brownie\u00a0\tlaunch ", "Brownie launch"],
    ["Brownie launch", "Brownie \u200d launch"],
  ])("%j confirms %j", (typed, name) => {
    expect(typedNameMatches(typed, name)).toBe(true);
  });

  test.each([
    ["brownie", "Brownie"],
    ["Brownielaunch", "Brownie launch"],
  ])("%j doesn't confirm %j", (typed, name) => {
    expect(typedNameMatches(typed, name)).toBe(false);
  });
});
