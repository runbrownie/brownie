import { expect, test } from "vitest";
import { CODEX, CODEX_IGNORED, codexEfforts, codexPermissions, codexTomlSchema } from "./codex.ts";
import { HARNESSES } from "./index.ts";

const messages = (r: { error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message);

test("codex.toml refuses the settings Brownie owns", () => {
  for (const k of ["sandbox_mode", "approval_policy", "mcp_servers", "hooks", "model", "features"])
    expect(messages(codexTomlSchema.safeParse({ [k]: "x" })), k).toEqual(["Unknown field."]);
});

test("codex.toml refuses an empty argv or an empty token, and takes a valid file", () => {
  expect(codexTomlSchema.safeParse({ forbidden_commands: [[]] }).success).toBe(false);
  expect(codexTomlSchema.safeParse({ forbidden_commands: [["rm", ""]] }).success).toBe(false);
  expect(codexTomlSchema.safeParse({ web_search: "bogus" }).success).toBe(false);
  expect(
    codexTomlSchema.safeParse({ web_search: "disabled", forbidden_commands: [["git", "push"]] })
      .success,
  ).toBe(true);
});

const perms = (toml: Record<string, unknown>) =>
  codexPermissions.read({ yaml: {}, settings: toml, mcp: { mcpServers: {} } });

test("a removed entry or web search going live loosens; an added entry or search off doesn't", () => {
  const before = perms({ web_search: "disabled", forbidden_commands: [["git", "push"]] });
  expect(codexPermissions.loosens(before, perms({ web_search: "disabled" }))).toHaveLength(1);
  expect(
    codexPermissions.loosens(before, perms({ forbidden_commands: [["git", "push"]] })),
  ).toHaveLength(1);
  expect(
    codexPermissions.loosens(
      before,
      perms({
        web_search: "disabled",
        forbidden_commands: [
          ["git", "push"],
          ["rm", "-rf"],
        ],
      }),
    ),
  ).toEqual([]);
  expect(
    codexPermissions.loosens(perms({ web_search: "live" }), perms({ web_search: "disabled" })),
  ).toEqual([]);
});

test("Codex declares its capabilities and is registered", () => {
  expect(HARNESSES.codex).toBe(CODEX);
  expect(CODEX.label).toBe("Codex");
  // Local widens what an agent can touch: a human acknowledges it (spec §13.1); Claude Code has no such risk.
  expect(CODEX.localRisk).toBe("codex-local");
  expect(HARNESSES.claude.localRisk).toBeUndefined();
  expect(CODEX.credentialKinds).toEqual(["api_key"]);
  expect(CODEX.capabilities).toMatchObject({
    midTurnInput: "steer",
    slashCommands: false,
    crons: false,
    permissionDenials: false,
  });
});

test("the ignore list is spec 13.3's, and warnings are not on it", () => {
  expect(Object.keys(CODEX_IGNORED).sort()).toEqual(
    [
      "thread/readState/changed",
      "thread/status/changed",
      "thread/settings/updated",
      "remoteControl/status/changed",
      "skills/changed",
      "app/list/updated",
      "account/updated",
      "account/login/completed",
      "turn/diff/updated",
      "item/commandExecution/outputDelta",
      "serverRequest/resolved",
      "deprecationNotice",
      "item/commandExecution/terminalInteraction",
    ].sort(),
  );
  expect(CODEX_IGNORED).not.toHaveProperty("warning");
  expect(CODEX_IGNORED).not.toHaveProperty("configWarning");
});

test("efforts come from the model", () => {
  expect(codexEfforts({ efforts: ["low", "high"] })).toEqual(["low", "high"]);
  expect(codexEfforts(undefined)).toEqual([]);
});
