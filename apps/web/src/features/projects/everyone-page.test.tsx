import type { FileEntry, OpenFile } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { clearToasts, toastTimersDone } from "@/test/clear-toasts";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { installFakeXhr, lastXhr } from "@/test/fake-xhr";
import { entry, folderFile, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { alice, renderApp } from "@/test/render-app";

afterAll(toastTimersDone);

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
vi.mock("@/lib/ws", () => ({
  connectWs: () => ({ close() {}, status: () => "open", send: () => true }),
}));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const FILES = "/api/projects/everyone/files";
const MODIFIED = "2026-12-20T10:00:00.000Z";
const SENTENCE = "Every agent and person can read and write these files.";

beforeEach(() => {
  stubPageWidth(1440);
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(async () => {
  await clearToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Everyone's folder: `entries` at its top, and the files that open. */
function serve(entries: FileEntry[], files: Record<string, OpenFile> = {}) {
  const at = { entries };
  const api = mockApi({
    [`GET ${FILES}?as=list`]: () => json(listing("", at.entries)),
    [`GET ${FILES}?as=file`]: () => json(folderFile("")),
    ...Object.fromEntries(
      Object.entries(files).map(([path, file]) => [
        `GET ${FILES}/${encodeURIComponent(path)}?as=file`,
        () => json(file),
      ]),
    ),
  });
  return { at, api };
}

/** A line whose text is split by inline code: matched on the whole paragraph. */
const line = (text: string) =>
  screen.findByText((_, el) => el?.tagName === "P" && el.textContent === text);

test("Everyone's page lists its files, and one opens and saves", async () => {
  const { api } = serve([entry("plan one.txt", "file")], {
    "plan one.txt": textFile("plan one.txt", "hello", "a".repeat(64)),
  });
  api.on(`PUT ${FILES}/plan%20one.txt?`, () =>
    json({ hash: "b".repeat(64), size: 8, modifiedAt: MODIFIED }),
  );
  const { router } = renderApp("/projects/everyone", alice);
  expect(await screen.findByRole("heading", { level: 1, name: "Everyone" })).toBeInTheDocument();
  await userEvent.click(await screen.findByRole("link", { name: /^plan one\.txt/ }));
  // The lazy chunk replaces the textarea fallback; typing waits for the editor.
  const editor = await waitFor(() => {
    const el = screen.getByRole("textbox", { name: "plan one.txt" });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
  await userEvent.type(editor, "xyz");
  expect(router.state.location.pathname).toBe("/projects/everyone/plan one.txt");
  await userEvent.click(await screen.findByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(api.calls.filter((c) => c.method === "PUT")).toEqual([
      {
        method: "PUT",
        url: `${FILES}/plan%20one.txt?ifMatch=${"a".repeat(64)}`,
        body: expect.stringContaining("xyz"),
      },
    ]),
  );
});

test.each([
  ["the folder's listing", "/projects/everyone"],
  ["a file open", "/projects/everyone/a.txt"],
])("an upload with %s on screen shows its row until the file lands", async (_, path) => {
  installFakeXhr();
  const { at } = serve([entry("a.txt", "file")], { "a.txt": textFile("a.txt", "hi", "h1") });
  renderApp(path, alice);
  await screen.findByRole("button", { name: "Upload" });
  await screen.findAllByText("a.txt");
  await userEvent.upload(
    screen.getByLabelText("Upload files"),
    new File(["x"], "new report.pdf", { type: "application/pdf" }),
  );
  expect(await screen.findByText(/new report\.pdf/)).toBeInTheDocument();
  const xhr = lastXhr();
  expect([xhr.method, xhr.url]).toEqual(["PUT", `${FILES}/new%20report.pdf`]);
  at.entries = [...at.entries, entry("new report.pdf", "file")];
  act(() => xhr.respond(201, { path: "new report.pdf", size: 1, modifiedAt: MODIFIED }));
  expect(await screen.findByRole("link", { name: /^new report\.pdf/ })).toBeInTheDocument();
});

test("New folder makes one in Everyone, and it appears", async () => {
  const { at, api } = serve([entry("a.txt", "file")]);
  api.on("POST /api/projects/everyone/folders", () => {
    at.entries = [entry("specs", "folder"), ...at.entries];
    return json({ path: "specs" }, 201);
  });
  renderApp("/projects/everyone", alice);
  await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
  await userEvent.type(await screen.findByRole("textbox", { name: "Folder name" }), "specs{Enter}");
  expect(await screen.findByRole("link", { name: /^specs/ })).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({ path: "specs" });
});

test("a deleted file leaves, and Undo in the toast brings it back", async () => {
  const report = entry("report.pdf", "file");
  const { at, api } = serve([entry("a.txt", "file"), report]);
  const undo = { at: MODIFIED, undoUntil: new Date(Date.now() + 30_000).toISOString() };
  api.on(`DELETE ${FILES}/report.pdf`, () => {
    at.entries = [entry("a.txt", "file")];
    return json({ undo });
  });
  api.on("POST /api/projects/everyone/undo", () => {
    at.entries = [entry("a.txt", "file"), report];
    return json(null, 204);
  });
  renderApp("/projects/everyone", alice);
  await userEvent.click(await screen.findByRole("button", { name: "Actions for report.pdf" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByRole("link", { name: /^report\.pdf/ })).toBeNull());
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(await screen.findByRole("link", { name: /^report\.pdf/ })).toBeInTheDocument();
  expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
    path: "report.pdf",
    at: undo.at,
  });
});

test.each([
  [false, "Drop files here to share them with every agent."],
  [true, "Upload files to share them with every agent."],
])(
  "an empty Everyone says what it is for and how to add files (touch: %s)",
  async (coarse, how) => {
    fakeMatchMedia.install(false, { coarse });
    const { at } = serve([]);
    renderApp("/projects/everyone", alice);
    expect(await screen.findByRole("heading", { name: "No files yet" })).toBeInTheDocument();
    expect(await line(`${how} Agents find this folder at shared/everyone.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload files" })).toBeInTheDocument();
    expect(screen.queryByRole("tree")).toBeNull();
    at.entries = [entry("a.txt", "file")];
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("tree")).toBeInTheDocument();
  },
);

test("the lead row goes back to Projects and copies the folder's path", async () => {
  const writeText = vi.fn(async () => {});
  serve([entry("a.txt", "file")]);
  renderApp("/projects/everyone", alice);
  expect(await screen.findByRole("link", { name: "← Projects" })).toHaveAttribute(
    "href",
    "/projects",
  );
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await userEvent.click(screen.getByRole("button", { name: "Copy path" }));
  expect(writeText).toHaveBeenCalledWith("shared/everyone");
  expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
});

test.each([
  [23, false],
  [25, true],
])("in a lead row of %irem the sentence shows: %s", async (rem, shown) => {
  stubPageWidth(rem * 16);
  serve([entry("a.txt", "file")]);
  renderApp("/projects/everyone", alice);
  expect(await screen.findByText("shared/everyone")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy path" })).toBeInTheDocument();
  expect(screen.queryByText(SENTENCE) !== null).toBe(shown);
});

test("the folder's path truncates beside its copy button, with the full path in its title", async () => {
  serve([entry("a.txt", "file")]);
  renderApp("/projects/everyone", alice);
  const path = await screen.findByText("shared/everyone");
  expect(path).toHaveClass("truncate");
  expect(path).toHaveAttribute("title", "shared/everyone");
  expect(path.parentElement).toHaveClass("min-w-0");
  expect(screen.getByRole("button", { name: "Copy path" })).toHaveClass("shrink-0");
});
