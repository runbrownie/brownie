import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakeRoot, renderBrowser } from "@/features/files/browser-harness";
import { HomeNote } from "@/features/files/home-note";
import { entry, folderFile, listing } from "@/test/files-fixtures";
import { mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";

beforeEach(() => {
  stubPageWidth(1440);
  mockApi({});
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mixed = [
  entry(".claude-config", "folder"),
  entry(".codex-home", "folder"),
  entry("notes", "folder"),
  entry("src", "folder"),
  entry("AGENTS.md", "file"),
  entry("notes.txt", "file"),
];
const wanted = ["notes", "src", ".claude-config", ".codex-home", "AGENTS.md", "notes.txt"];

test.each(["Files", "Team files"])(
  "dot folders come after the regular folders and before files, in the tree of %s",
  async (label) => {
    const root = fakeRoot(
      { tree: { "": listing("", mixed) }, files: { "": folderFile("") } },
      { label },
    );
    renderBrowser(root, "/s/", {});
    await screen.findAllByRole("treeitem");
    const rows = within(screen.getByRole("tree")).getAllByRole("treeitem");
    expect(rows.map((r) => r.dataset.path)).toEqual(wanted);
  },
);

test.each(["Files", "Team files"])(
  "dot folders come after the regular folders and before files, in the listing of %s",
  async (label) => {
    const root = fakeRoot(
      { tree: { "": listing("", mixed) }, files: { "": folderFile("") } },
      { label },
    );
    renderBrowser(root, "/s/", {});
    const list = await screen.findByRole("list", { name: `${label} contents` });
    const names = within(list)
      .getAllByRole("link")
      .map((l) => (l as HTMLElement).dataset.path);
    expect(names).toEqual(wanted);
  },
);

test("the tree ends with the note that the agent's home isn't shown here", async () => {
  const root = fakeRoot({
    tree: { "": listing("", [entry("a.txt", "file")]) },
    files: { "": folderFile("") },
  });
  renderBrowser(root, "/s/", { treeFooter: <HomeNote /> });
  const tree = await screen.findByRole("tree");
  expect(tree).toHaveTextContent(
    "Its home (/home/agent), where it clones and builds, isn't shown here.",
  );
});
