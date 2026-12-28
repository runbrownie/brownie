import { ApiError, type OpenFile } from "@brownie/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakeRoot, renderBrowser } from "@/features/files/browser-harness";
import { FileActions } from "@/features/files/file-actions";
import type { RootChanges } from "@/features/files/root";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { entry, folderFile, listing, textFile } from "@/test/files-fixtures";
import { mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toaster", () => ({ notify }));

beforeEach(() => {
  stubPageWidth(1440);
  mockApi({});
  fakeMatchMedia.install(false);
  Element.prototype.scrollIntoView = vi.fn();
  notify.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Undo is open for the next 30 s: the toast lasts that long, so the time has to be a near one.
const UNDO = {
  at: "2026-12-20T10:00:00.000Z",
  get undoUntil() {
    return new Date(Date.now() + 30_000).toISOString();
  },
};

function changes(over: Partial<RootChanges> = {}): RootChanges {
  return {
    upload: vi.fn(async () => {}),
    mkdir: vi.fn(async () => {}),
    remove: vi.fn(async () => ({ undo: UNDO })),
    undo: vi.fn(async () => {}),
    ...over,
  };
}

function mount(
  entries: ReturnType<typeof entry>[],
  c: RootChanges,
  at = "/s/",
  files: Record<string, OpenFile> = {},
) {
  const root = fakeRoot(
    { tree: { "": listing("", entries) }, files: { "": folderFile(""), ...files } },
    { label: "Everyone", changes: c },
  );
  return renderBrowser(root, at, {
    header: (refresh) => (
      <div>
        <h1>Everyone</h1>
        <FileActions />
        {refresh}
      </div>
    ),
  });
}

const pdf = (n = 1) => new File([new Uint8Array(n)], "report.pdf", { type: "application/pdf" });

test("deleting a file shows Deleted <name> · Undo, and Undo brings it back", async () => {
  const c = changes();
  mount([entry("report.pdf", "file"), entry("specs", "folder")], c);
  await userEvent.click(await screen.findByRole("button", { name: "Actions for report.pdf" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await waitFor(() => expect(c.remove).toHaveBeenCalledWith("report.pdf"));
  await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  const toast = notify.mock.calls[0]?.[0];
  expect(toast.text).toBe("Deleted report.pdf");
  await toast.undo();
  expect(c.undo).toHaveBeenCalledWith("report.pdf", UNDO.at);
});

test("deleting a folder keeps the same toast with Undo", async () => {
  const c = changes();
  mount([entry("specs", "folder")], c);
  await userEvent.click(await screen.findByRole("button", { name: "Actions for specs" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await waitFor(() => expect(notify).toHaveBeenCalled());
  expect(notify.mock.calls[0]?.[0].text).toBe("Deleted specs");
  expect(notify.mock.calls[0]?.[0].undo).toBeTypeOf("function");
});

test("deleting a link shows exactly Deleted link <name>, with no Undo", async () => {
  const c = changes({ remove: vi.fn(async () => ({ undo: null })) });
  mount([entry("shared", "file", { isLink: true, linkTarget: "/shared/everyone/x" })], c);
  await userEvent.click(await screen.findByRole("button", { name: "Actions for shared" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  await waitFor(() => expect(notify).toHaveBeenCalled());
  expect(notify).toHaveBeenCalledWith({ text: "Deleted link shared" });
});

test("a name the drive refuses shows the name message in the row", async () => {
  const c = changes({
    mkdir: vi.fn(async () => {
      throw new ApiError(422, "name_refused", "The drive doesn't allow this name.");
    }),
  });
  mount([entry("a.txt", "file")], c);
  await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
  const input = await screen.findByRole("textbox", { name: "Folder name" });
  await userEvent.type(input, ".cache{Enter}");
  expect(await screen.findByText("The drive doesn't allow this name.")).toBeInTheDocument();
  expect(c.mkdir).toHaveBeenCalledWith(".cache");
});

test("an upload over the limit shows Too large. The limit is 72 MB.", async () => {
  const c = changes({
    upload: vi.fn(async () => {
      throw new ApiError(413, "too_large", "Too large. The limit is 72 MB.");
    }),
  });
  mount([entry("a.txt", "file")], c);
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(screen.getByLabelText("Upload files"), pdf());
  expect(await screen.findByText("Too large. The limit is 72 MB.")).toBeInTheDocument();
});

test("a name clash asks Replace or Keep both and never overwrites silently", async () => {
  const upload = vi.fn(async (_p: string, _f: File, o: { replace: boolean }) => {
    if (!o.replace && _p === "report.pdf") throw new ApiError(409, "exists", "report.pdf exists.");
  });
  const c = changes({ upload });
  mount([entry("report.pdf", "file")], c);
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(screen.getByLabelText("Upload files"), pdf());
  const row = (await screen.findByText("report.pdf exists")).closest("li") as HTMLElement;
  // Nothing was replaced to get here.
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload.mock.calls[0]?.[2].replace).toBe(false);
  await userEvent.click(within(row).getByRole("button", { name: "Keep both" }));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  expect(upload.mock.calls[1]?.[0]).toBe("report (2).pdf");
  expect(upload.mock.calls[1]?.[2].replace).toBe(false);
});

test("Skip on a name clash drops the row and uploads nothing", async () => {
  const upload = vi.fn(async () => {
    throw new ApiError(409, "exists", "report.pdf exists.");
  });
  mount([entry("report.pdf", "file")], changes({ upload }));
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(screen.getByLabelText("Upload files"), pdf());
  const row = (await screen.findByText("report.pdf exists")).closest("li") as HTMLElement;
  await userEvent.click(within(row).getByRole("button", { name: "Skip" }));
  await waitFor(() => expect(screen.queryByText("report.pdf exists")).not.toBeInTheDocument());
  expect(upload).toHaveBeenCalledTimes(1);
});

test("Replace uploads over the name on purpose", async () => {
  const upload = vi.fn(async (_p: string, _f: File, o: { replace: boolean }) => {
    if (!o.replace) throw new ApiError(409, "exists", "report.pdf exists.");
  });
  mount([entry("report.pdf", "file")], changes({ upload }));
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(screen.getByLabelText("Upload files"), pdf());
  await userEvent.click(await screen.findByRole("button", { name: "Replace" }));
  await waitFor(() =>
    expect(upload).toHaveBeenLastCalledWith(
      "report.pdf",
      expect.any(File),
      expect.objectContaining({ replace: true }),
    ),
  );
});

/** A file open in the pane: the header's actions act on the folder it is in, shown as that folder's listing. */
const openNotes = (c: RootChanges) =>
  mount([entry("notes.txt", "file")], c, "/s/notes.txt", {
    "notes.txt": textFile("notes.txt", "hi", "h1"),
  });

test("Upload while a file is open shows the upload's row in the file's folder", async () => {
  const c = changes({
    upload: vi.fn(async () => {
      throw new ApiError(409, "exists", "report.pdf exists.");
    }),
  });
  const { router } = openNotes(c);
  await screen.findByRole("button", { name: "Upload" });
  await userEvent.upload(screen.getByLabelText("Upload files"), pdf());
  expect(await screen.findByText("report.pdf exists")).toBeInTheDocument();
  expect(router.state.location.pathname).toMatch(/^\/s\/?$/);
});

test("New folder while a file is open shows the name row in the file's folder", async () => {
  const c = changes();
  const { router } = openNotes(c);
  await userEvent.click(await screen.findByRole("button", { name: "New folder" }));
  const input = await screen.findByRole("textbox", { name: "Folder name" });
  await userEvent.type(input, "specs{Enter}");
  await waitFor(() => expect(c.mkdir).toHaveBeenCalledWith("specs"));
  expect(router.state.location.pathname).toMatch(/^\/s\/?$/);
});
