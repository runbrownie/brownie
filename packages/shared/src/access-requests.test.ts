import { describe, expect, it } from "vitest";
import {
  ACCESS_BLOCKERS,
  accessOutcomeWord,
  approvingGives,
  blockerLine,
  requestAccessArgsSchema,
} from "./access-requests.ts";

describe("request_access args", () => {
  it("request_access args accept docker", () => {
    expect(requestAccessArgsSchema.safeParse({ capability: "docker", reason: "x" }).success).toBe(
      true,
    );
  });

  it("the reason collapses whitespace and is refused at 501 characters", () => {
    const collapsed = requestAccessArgsSchema.parse({
      capability: "browser",
      reason: "  need   the\n\nbrowser  ",
    });
    expect(collapsed.reason).toBe("need the browser");

    expect(
      requestAccessArgsSchema.safeParse({ capability: "browser", reason: "x".repeat(501) }).success,
    ).toBe(false);
  });
});

describe("blockerLine", () => {
  it.each([
    ["spawned", undefined, "@dev is a spawned agent, so its settings can't change."],
    [
      "browser_unsupported",
      "rootless",
      "This server can't run browsers because its Docker runs rootless.",
    ],
    [
      "browser_unsupported",
      "remote",
      "This server can't run browsers because its Docker is remote.",
    ],
    ["browser_unsupported", "root", "This server can't run browsers because it runs as root."],
    ["no_sysbox", undefined, "This host has no Sysbox, so Docker inside can't run."],
    ["unsandboxed", undefined, "@dev runs on this machine and already has Docker."],
  ] as const)("the %s blocker reads as the spec says", (blocker, unsupported, line) => {
    expect(ACCESS_BLOCKERS).toContain(blocker);
    expect(blockerLine(blocker, "@dev", unsupported)).toBe(line);
  });
});

describe("approvingGives", () => {
  it("approvingGives('browser') lists the three Browser effects", () => {
    expect(approvingGives("browser")).toEqual([
      "its own browser that people can watch and take over",
      "a profile kept next to its workspace",
      "a restart when it's idle",
    ]);
  });
});

describe("accessOutcomeWord", () => {
  it.each([
    ["answered", "approved", "Approved"],
    ["answered", "already_on", "Already on"],
    ["answered", null, "Approved"],
    ["declined", null, "Declined"],
    ["expired", null, "Expired"],
    ["withdrawn", null, "Withdrawn"],
  ] as const)("%s with outcome %s reads %s", (state, outcome, word) => {
    expect(accessOutcomeWord(state, outcome)).toBe(word);
  });
});
