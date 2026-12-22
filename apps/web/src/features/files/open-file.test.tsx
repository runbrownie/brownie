import { ApiError, type OpenFile } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Fake, fakeRoot, renderBrowser } from "@/features/files/browser-harness";
import { mintLinks } from "@/test/fake-links";
import { entry, listing, textFile } from "@/test/files-fixtures";
import { mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeEach(() => {
  stubPageWidth(1440);
  mockApi({ "POST /api/links": mintLinks() });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const GENERATED = [
  ".claude-config/CLAUDE.md",
  ".claude-config/settings.json",
  ".claude-config/mcp.json",
  ".claude-config-2/CLAUDE.md",
  ".codex-home/config.toml",
  ".codex-home/AGENTS.md",
  ".codex-home/rules/default.rules",
  ".codex-home-2/config.toml",
];

const generated = (path: string): OpenFile => ({
  ...textFile(path, "written by Brownie", "h1"),
  readOnly: "generated",
});

test.each(GENERATED)(
  "a generated file opens read-only with the Configure link and no save bar: %s",
  async (path) => {
    const root = fakeRoot({ tree: { "": listing("", []) }, files: { [path]: generated(path) } });
    renderBrowser(root, `/s/${path}`, {});
    const name = path.split("/").at(-1) as string;
    await screen.findByRole("textbox", { name });
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name })).toHaveAttribute("aria-readonly", "true"),
    );
    expect(screen.getByText(/Brownie writes this file\./)).toHaveTextContent(
      "Brownie writes this file. Change it in Configure.",
    );
    expect(screen.getByRole("link", { name: "Configure" })).toHaveAttribute("href", "/s/configure");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  },
);

test("an ordinary file opens editable, with no Brownie writes this file note", async () => {
  const root = fakeRoot({
    tree: { "": listing("", [entry("a.txt", "file")]) },
    files: { "a.txt": textFile("a.txt", "hello", "h1") },
  });
  renderBrowser(root, "/s/a.txt", {});
  const editor = await screen.findByRole("textbox", { name: "a.txt" });
  await waitFor(() => expect(editor).not.toHaveAttribute("aria-readonly", "true"));
  expect(screen.queryByText(/Brownie writes this file/)).toBeNull();
});

const AUTH = ".codex-home/auth.json";
const protectedMessage = "This file holds a credential and is never shown.";

test("the ChatGPT auth.json never opens, for the owner or a manager", async () => {
  // The server refuses it by error, or answers with the credential mark: either way nothing of it is shown.
  const answers: Fake[] = [
    {
      tree: { "": listing("", []) },
      files: {},
      fail: () => new ApiError(403, "credential_protected", protectedMessage),
    },
    {
      tree: { "": listing("", []) },
      files: {
        [AUTH]: {
          ...textFile(AUTH, '{"token":"secret"}', "h"),
          readOnly: "credential",
        },
      },
    },
  ];
  for (const fake of answers) {
    const { unmount } = renderBrowser(fakeRoot(fake), `/s/${AUTH}`, {});
    expect(await screen.findByText(protectedMessage)).toBeInTheDocument();
    // The name is the title row's heading, not a small grey label.
    expect(screen.getByRole("heading", { name: "auth.json" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(/secret/)).toBeNull();
    expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
    unmount();
  }
});

test("a link to a kit or Library skill stays listed, can't be opened, and says Only the agent can open this link.", async () => {
  const root = fakeRoot({
    tree: {
      "": listing("", [
        entry("kit-skill", "file", {
          isLink: true,
          linkTarget: "/kits/research/skills/triage",
        }),
      ]),
    },
    files: {},
    fail: () => new ApiError(403, "link_outside", "This link leads outside these files."),
  });
  renderBrowser(root, "/s/kit-skill", {});
  expect(await screen.findByText("Only the agent can open this link.")).toBeInTheDocument();
  const tree = screen.getByRole("tree");
  expect(
    await within(tree).findByRole("treeitem", { name: /kit-skill, link to/ }),
  ).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "kit-skill" })).toBeInTheDocument();
  expect(screen.queryByText(/leads outside these files/)).toBeNull();
  expect(screen.queryByRole("link", { name: /Download/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
});
