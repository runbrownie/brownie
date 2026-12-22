// biome-ignore-all lint/suspicious/noTemplateCurlyInString: MCP files reference secrets as ${NAME}.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MCP_SECRET_MSG } from "@brownie/shared";
import { expect, test } from "vitest";
import { plannedTree } from "../drive/trees.ts";
import { hostOnlyLibrary } from "../test/library.ts";
import { type KitTexts, readKit, validateKit } from "./validate.ts";

const claude = mkdtempSync(path.join(tmpdir(), "claude-"));
const refs = {
  secrets: new Set<string>(),
  projects: new Set<string>(),
  library: hostOnlyLibrary(claude),
};

/** A kit read from its documents, with an empty folder of trees. */
const kitWith = (files: KitTexts) =>
  readKit({ "kit.yaml": "description: GitHub.\n", ...files }, plannedTree([]));

const errorsOf = async (mcp: string) => {
  const after = await kitWith({ "mcp.json": mcp });
  const { issues } = await validateKit({ before: null, after, actor: null, refs, mode: "write" });
  return issues.filter((i) => i.severity === "error").map((i) => i.message);
};

test("an MCP server named brownie is refused as reserved; one named factory is accepted", async () => {
  expect(await errorsOf('{"mcpServers":{"brownie":{"command":"x"}}}')).toEqual([
    'The MCP server name "brownie" is reserved.',
  ]);
  expect(await errorsOf('{"mcpServers":{"factory":{"command":"x"}}}')).toEqual([]);
});

const mcpIssuesOf = async (server: unknown) => {
  const after = await kitWith({
    "kit.yaml": "description: GitHub.\nsecrets:\n  GH: github-token\n",
    "mcp.json": JSON.stringify({ mcpServers: { gh: server } }),
  });
  const { issues } = await validateKit({
    before: null,
    after,
    actor: null,
    refs: { ...refs, secrets: new Set(["github-token"]) },
    mode: "write",
  });
  return issues.filter((i) => i.file === "mcp.json");
};

test("a secret in a remote header is a warning with the remote copy", async () => {
  expect(
    await mcpIssuesOf({ url: "https://x.test/mcp", headers: { Authorization: "Bearer ${GH}" } }),
  ).toEqual([
    {
      severity: "warning",
      file: "mcp.json",
      path: "mcp.mcpServers.gh.headers.Authorization",
      message: MCP_SECRET_MSG.remote,
    },
  ]);
});

test("a secret in args is a warning with the placement copy", async () => {
  expect(await mcpIssuesOf({ command: "x", args: ["--token=${GH}"] })).toEqual([
    {
      severity: "warning",
      file: "mcp.json",
      path: "mcp.mcpServers.gh.args.0",
      message: MCP_SECRET_MSG.placement,
    },
  ]);
});

test("a whole-value env reference is not an issue", async () => {
  expect(await mcpIssuesOf({ command: "x", env: { TOKEN: "${GH}" } })).toEqual([]);
});

test("the warning never blocks a save", async () => {
  const issues = await mcpIssuesOf({ command: "x", args: ["${GH}"] });
  expect(issues.map((i) => i.severity)).toEqual(["warning"]);
});
