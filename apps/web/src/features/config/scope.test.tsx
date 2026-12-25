import type { AgentConfigFile, ProfileIssue } from "@brownie/shared";
import { act, renderHook } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { expect, test } from "vitest";
import { ConfigFormScope, issueOwner, useConfigScope, useFieldNote } from "./scope";
import type { ConfigDraft } from "./use-config-draft";
import { writeYamlRecord } from "./yaml-record";

type Files = Record<AgentConfigFile, string>;
const FILES: Files = {
  "agent.yaml": "runner: this-machine-docker\nmodel: opus\n",
  "persona.md": "",
  "settings.json": "",
  "mcp.json": '{\n  "mcpServers": {}\n}\n',
  "codex.toml": "",
  "antigravity.json": "",
};

/** A draft over local state, shaped as a config draft (the files; no identity). */
function useLocalDraft(issues: ProfileIssue[]): ConfigDraft {
  const [files, setFiles] = useState(FILES);
  const setFile: ConfigDraft["actions"]["setFile"] = (f, next) =>
    setFiles((p) => ({ ...p, [f]: next(p[f]) }));
  return {
    state: {
      files,
      dirty: new Set(),
      issues,
      effective: null,
      status: null,
      changes: [],
      bundledSkills: [],
      capabilities: null,
    },
    actions: {
      setFile,
      setYaml: (u) => setFile("agent.yaml", (t) => writeYamlRecord(t, u)),
      discard: () => setFiles(FILES),
      save: async () => null,
      reload: async () => {},
    },
    meta: { saving: false, stale: false },
  };
}

function Harness({ issues, children }: { issues: ProfileIssue[]; children: ReactNode }) {
  const d = useLocalDraft(issues);
  return <ConfigFormScope {...d}>{children}</ConfigFormScope>;
}

function setup(issues: ProfileIssue[] = []) {
  return renderHook(
    () => ({ scope: useConfigScope(), model: useFieldNote("model"), mcp: useFieldNote("mcp") }),
    { wrapper: ({ children }) => <Harness issues={issues}>{children}</Harness> },
  );
}

test("the scope reads the files as one doc: agent.yaml's mapping, settings.json and mcp.json", () => {
  const { result } = setup();
  expect(result.current.scope.state.doc).toEqual({
    yaml: { runner: "this-machine-docker", model: "opus" },
    settings: {},
    mcp: { mcpServers: {} },
    codex: {},
    antigravity: {},
  });
});

test("update writes an antigravity.json path into antigravity.json, and leaves settings.json alone", () => {
  const { result } = setup();
  act(() => result.current.scope.actions.update(["antigravity", "deny"], () => ["command(rm)"]));
  expect(JSON.parse(result.current.scope.state.files["antigravity.json"])).toEqual({
    deny: ["command(rm)"],
  });
  expect(result.current.scope.state.doc.antigravity).toEqual({ deny: ["command(rm)"] });
  expect(result.current.scope.state.files["settings.json"]).toBe("");
});

test("an antigravity.json issue lands on the deny rules, on its row", () => {
  expect(
    issueOwner({ severity: "error", file: "antigravity.json", path: "deny.2", message: "x" }),
  ).toEqual({ field: "agyDeny", item: "2" });
});

test("update writes a codex.toml path into codex.toml, and leaves settings.json alone", () => {
  const { result } = setup();
  act(() =>
    result.current.scope.actions.update(["codex", "forbidden_commands"], () => [["git", "push"]]),
  );
  expect(result.current.scope.state.files["codex.toml"]).toContain("forbidden_commands");
  expect(result.current.scope.state.doc.codex).toEqual({ forbidden_commands: [["git", "push"]] });
  expect(result.current.scope.state.files["settings.json"]).toBe("");
});

test("update writes a doc path into its file", () => {
  const { result } = setup();
  act(() => result.current.scope.actions.update(["yaml", "model"], () => "haiku"));
  expect(result.current.scope.state.files["agent.yaml"]).toBe(
    "runner: this-machine-docker\nmodel: haiku\n",
  );
  act(() =>
    result.current.scope.actions.update(["settings", "permissions", "allow"], () => ["Bash(ls)"]),
  );
  expect(JSON.parse(result.current.scope.state.files["settings.json"])).toEqual({
    permissions: { allow: ["Bash(ls)"] },
  });
  act(() =>
    result.current.scope.actions.update(["mcp", "mcpServers", "gh"], () => ({ url: "https://x" })),
  );
  act(() => result.current.scope.actions.update(["mcp", "mcpServers", "gh"], () => undefined));
  // The emptied mcpServers stays: it is the file's one required key.
  expect(JSON.parse(result.current.scope.state.files["mcp.json"])).toEqual({ mcpServers: {} });
});

test("a refused save's issues land on the fields by file and path", () => {
  const { result } = setup([
    { severity: "error", file: "agent.yaml", path: "model", message: "Unknown model." },
    { severity: "warning", file: "mcp.json", path: "mcpServers.gh.url", message: "Not https." },
  ]);
  expect(result.current.model.error).toBe("Unknown model.");
  expect(result.current.scope.state.byField.get("mcp")?.items.get("gh.url")).toEqual({
    message: "Not https.",
    severity: "warning",
  });
});
