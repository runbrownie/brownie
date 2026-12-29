import { ApiError, type OpenFile } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Fake, fakeRoot, renderBrowser } from "@/features/files/browser-harness";
import { mintLinks } from "@/test/fake-links";
import { entry, folderFile, imageFile, listing, textFile } from "@/test/files-fixtures";
import { mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeEach(() => {
  stubPageWidth(1440);
  mockApi({ "POST /api/links": mintLinks() });
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const FILE_NOTE = "This file is in Everyone. Open it there to change it.";
const FOLDER_NOTE = "This folder is in Everyone. Open it there to change it.";

const linked = (file: OpenFile, everyonePath: string): OpenFile => ({
  ...file,
  readOnly: "link",
  everyonePath,
});

const note = (text: string) =>
  screen.findByText((_, el) => el?.tagName === "P" && el.textContent === text);

const isReadOnly = (name: string) =>
  waitFor(() =>
    expect(screen.getByRole("textbox", { name })).toHaveAttribute("aria-readonly", "true"),
  );

const noSaveBar = () => {
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
};

const tree = {
  "": listing("", [entry("a.txt", "file"), entry("plan.txt", "file", { isLink: true })]),
};

test("a file in Everyone is read-only, with a link to it there", async () => {
  const file = linked(textFile("plan.txt", "hello", "h1"), "team notes/plan#1.txt");
  renderBrowser(fakeRoot({ tree, files: { "plan.txt": file } }), "/s/plan.txt");
  await screen.findByRole("textbox", { name: "plan.txt" });
  await isReadOnly("plan.txt");
  expect(await note(FILE_NOTE)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open it there" })).toHaveAttribute(
    "href",
    "/projects/everyone/team%20notes/plan%231.txt",
  );
  noSaveBar();
});

test("a file in Everyone that isn't a text has the note too", async () => {
  const file = linked(imageFile("plan.png"), "plan.png");
  renderBrowser(fakeRoot({ tree, files: { "plan.png": file } }), "/s/plan.png");
  expect(await note(FILE_NOTE)).toBeInTheDocument();
});

test.each([
  ["a folder", "team/notes", "notes", "/projects/everyone/notes"],
  ["Everyone itself", "team", "", "/projects/everyone"],
])("%s reached through a link has the note under its heading", async (_, path, at, href) => {
  const f: Fake = {
    tree: {
      "": listing("", []),
      [path]: { ...listing(path, []), readOnly: "link", everyonePath: at },
    },
    files: { [path]: linked(folderFile(path), at) },
  };
  renderBrowser(fakeRoot(f), `/s/${path}`);
  expect(await note(FOLDER_NOTE)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open it there" })).toHaveAttribute("href", href);
});

describe("the Rendered or Source choice", () => {
  const md = () =>
    fakeRoot({
      tree,
      files: { "plan.md": linked(textFile("plan.md", "# Plan", "h1"), "plan.md") },
    });

  test("a file in Everyone opens Rendered when editable files were left on Source", async () => {
    localStorage.setItem("bwn-markdown-view-editable", "source");
    renderBrowser(md(), "/s/plan.md");
    expect(await screen.findByRole("radio", { name: "Rendered" })).toBeChecked();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  test("Source picked on it is remembered for read-only files, not for editable ones", async () => {
    renderBrowser(md(), "/s/plan.md");
    await userEvent.click(await screen.findByRole("radio", { name: "Source" }));
    await screen.findByRole("textbox", { name: "plan.md" });
    expect(localStorage.getItem("bwn-markdown-view-readonly")).toBe("source");
    expect(localStorage.getItem("bwn-markdown-view-editable")).toBeNull();
  });
});

async function dirtyDraft(f: Fake) {
  const view = renderBrowser(fakeRoot(f), "/s/a.txt");
  await userEvent.type(await screen.findByRole("textbox", { name: "a.txt" }), "xyz");
  await screen.findByRole("button", { name: "Save changes" });
  return view;
}

const files = () => ({
  "a.txt": textFile("a.txt", "hello", "h1"),
  "plan.txt": linked(textFile("plan.txt", "shared", "h2"), "plan.txt"),
});

test("a draft of another file is kept when the person stays instead of opening a file in Everyone", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router } = await dirtyDraft({ tree, files: files() });
  void router.navigate({ href: "/s/plan.txt" });
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(screen.getByRole("textbox", { name: "a.txt" })).toHaveTextContent("xyz");
});

test("a file in Everyone has no draft and is left without a confirm", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const { router } = await dirtyDraft({ tree, files: files() });
  await router.navigate({ href: "/s/plan.txt" });
  await isReadOnly("plan.txt");
  noSaveBar();
  confirm.mockClear();
  await router.navigate({ href: "/s/a.txt" });
  await screen.findByRole("textbox", { name: "a.txt" });
  expect(confirm).not.toHaveBeenCalled();
});

test.each([
  ["new text", "theirs", "h9"],
  ["the same text", "hello", "h1"],
])(
  "unsaved edits stay, with the note, when the open file turns into a link into Everyone with %s",
  async (_, content, hash) => {
    const f: Fake = { tree, files: files() };
    const { qc } = await dirtyDraft(f);
    f.files["a.txt"] = linked(textFile("a.txt", content, hash), "a.txt");
    await qc.invalidateQueries({ queryKey: ["fake"] });
    expect(await note(FILE_NOTE)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "a.txt" })).toHaveTextContent("xyz");
    expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
  },
);

test("Open it there asks before it leaves unsaved edits", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const f: Fake = { tree, files: files() };
  const { qc, router } = await dirtyDraft(f);
  f.files["a.txt"] = linked(textFile("a.txt", "theirs", "h9"), "a.txt");
  await qc.invalidateQueries({ queryKey: ["fake"] });
  await userEvent.click(await screen.findByRole("link", { name: "Open it there" }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(router.state.location.pathname).toBe("/s/a.txt");
  expect(screen.getByRole("textbox", { name: "a.txt" })).toHaveTextContent("xyz");
});

test.each([
  ["deleted", new ApiError(404, "path_not_found", "no"), "Nothing at this path"],
  ["refused", new ApiError(403, "link_outside", "no"), "Only the agent can open this link."],
])("a file in Everyone that is then %s shows that, not its old text", async (_, error, shows) => {
  let failure: Error | undefined;
  const f: Fake = {
    tree,
    files: { "plan.txt": linked(textFile("plan.txt", "shared", "h2"), "plan.txt") },
    fail: () => failure,
  };
  const { qc } = renderBrowser(fakeRoot(f), "/s/plan.txt");
  await isReadOnly("plan.txt");
  failure = error;
  await qc.invalidateQueries({ queryKey: ["fake"] });
  expect(await screen.findByText(shows, { exact: false })).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
});

describe("a link's target", () => {
  const target = "/shared/everyone/plan.md";
  const shown = "shared/everyone/plan.md";
  const root = listing("", [entry("plan.md", "file", { isLink: true, linkTarget: target })]);

  test("shows without a leading slash in the strip, the tree and the listing", async () => {
    const file = { ...linked(textFile("plan.md", "x", "h"), "plan.md"), linkTarget: target };
    const f: Fake = { tree: { "": root }, files: { "": folderFile(""), "plan.md": file } };
    const { router } = renderBrowser(fakeRoot(f), "/s/");
    const list = await screen.findByRole("list", { name: "Files contents" });
    expect(within(list).getByRole("link", { name: `plan.md, link to ${shown}` })).toBeVisible();
    expect(screen.getByRole("treeitem", { name: `plan.md, link to ${shown}` })).toBeVisible();
    await router.navigate({ href: "/s/plan.md" });
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(target)).toBeNull();
  });

  test("shows under a link that can't be opened", async () => {
    const f: Fake = {
      tree: { "": root },
      files: {},
      fail: () => new ApiError(403, "link_outside", "This link leads outside these files."),
    };
    renderBrowser(fakeRoot(f), "/s/plan.md");
    expect(await screen.findByText("Only the agent can open this link.")).toBeInTheDocument();
    expect(await screen.findByText(shown)).toBeInTheDocument();
  });

  test("isn't shown when the listing has none", async () => {
    const f: Fake = {
      tree: { "": listing("", [entry("p", "file", { isLink: true })]) },
      files: { "": folderFile("") },
    };
    renderBrowser(fakeRoot(f), "/s/");
    const list = await screen.findByRole("list", { name: "Files contents" });
    expect(within(list).getByRole("link", { name: "p, link" })).toBeVisible();
    expect(screen.getByRole("treeitem", { name: "p, link" })).toBeVisible();
  });
});
