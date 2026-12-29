import type { Project } from "@brownie/shared";
import { EditorView } from "@codemirror/view";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WsOptions } from "@/lib/ws";
import { toastTimersDone } from "@/test/clear-toasts";
import { installFakeXhr } from "@/test/fake-xhr";
import { entry, folderFile, listing, textFile } from "@/test/files-fixtures";
import { json, mockApi } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { alice, renderApp } from "@/test/render-app";

afterAll(toastTimersDone);

const ws = vi.hoisted(() => ({ onMessage: undefined as WsOptions["onMessage"] | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (o: WsOptions) => {
    ws.onMessage = o.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

beforeEach(() => {
  stubPageWidth(1440);
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

const project = (id: string, name: string): Project => ({
  id,
  name,
  folder: "brownie",
  description: "",
  agents: [],
  hostAccess: false,
  blocked: false,
  createdBy: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  archived: null,
  deletion: null,
});

/** Everyone and the projects `p1` and `p2`, each with plan.md; `names` can change as a rename does. */
function serve(names: Record<string, string>) {
  const files = (id: string, text = "# Plan") => ({
    [`GET /api/projects/${id}/files?as=list`]: () => json(listing("", [entry("plan.md", "file")])),
    [`GET /api/projects/${id}/files?as=file`]: () => json(folderFile("")),
    [`GET /api/projects/${id}/files/plan.md?as=file`]: () => json(textFile("plan.md", text, "h1")),
  });
  return mockApi({
    "GET /api/projects": () => json({ projects: [], archived: [], everyone: { blocked: false } }),
    "GET /api/projects/p1": () => json(project("p1", names.p1 ?? "")),
    "GET /api/projects/p2": () => json(project("p2", "Borealis")),
    ...files("p1"),
    ...files("p2", "# Second plan"),
    ...files("everyone"),
  });
}

test.each([
  ["/projects", "Projects"],
  ["/projects/everyone", "Everyone · Projects"],
  ["/projects/everyone/plan.md", "plan.md · Everyone"],
  ["/projects/p1", "Atlas · Projects"],
  ["/projects/p1/plan.md", "plan.md · Atlas"],
])("%s has the tab title %s", async (path, title) => {
  serve({ p1: "Atlas" });
  renderApp(path, alice);
  await waitFor(() => expect(document.title).toBe(`${title} · Brownie`));
});

test("a control character in a project's name shows as a token in the header and the tab title", async () => {
  serve({ p1: "At\u202Elas" });
  renderApp("/projects/p1", alice);
  expect(
    await screen.findByRole("heading", { level: 1, name: "At⟨U+202E⟩las" }),
  ).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe("At⟨U+202E⟩las · Projects · Brownie"));
});

test("a rename by someone else shows on the open page", async () => {
  const names = { p1: "Atlas" };
  serve(names);
  renderApp("/projects/p1/plan.md", alice);
  await screen.findByRole("heading", { level: 1, name: "Atlas" });
  names.p1 = "Website";
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  expect(await screen.findByRole("heading", { level: 1, name: "Website" })).toBeInTheDocument();
  await waitFor(() => expect(document.title).toBe("plan.md · Website · Brownie"));
});

test("a change to a project refetches the files of its open page, and a change to another doesn't", async () => {
  const api = serve({ p1: "Atlas" });
  renderApp("/projects/p1", alice);
  await screen.findAllByText("plan.md");
  const reads = (id: string) =>
    api.calls.filter((c) => c.url.startsWith(`/api/projects/${id}/files`)).length;
  const before = reads("p1");
  // The answered project read shows that the frame was handled.
  const projectReads = () => api.calls.filter((c) => c.url === "/api/projects/p1").length;
  const seen = projectReads();
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["everyone"] }));
  await waitFor(() => expect(projectReads()).toBeGreaterThan(seen));
  expect([reads("p1"), reads("everyone")]).toEqual([before, 0]);
  act(() => ws.onMessage?.({ type: "projects_changed", ids: ["p1"] }));
  await waitFor(() => expect(reads("p1")).toBeGreaterThan(before));
  expect(reads("everyone")).toBe(0);
});

/** What plan.md's editor holds, once the lazy chunk has replaced the textarea fallback. */
function editorText() {
  const el = screen.getByRole("textbox", { name: "plan.md" });
  return EditorView.findFromDOM(el)?.state.doc.toString();
}

const fileOf = (id: string) => ({
  to: "/projects/$id/$" as const,
  params: { id, _splat: "plan.md" },
});

test("the same file name in another project opens with that project's text", async () => {
  serve({ p1: "Atlas" });
  const { router } = renderApp("/projects/p1/plan.md", alice);
  await waitFor(() => expect(editorText()).toBe("# Plan"));
  await act(() => router.navigate(fileOf("p2")));
  await screen.findByRole("heading", { level: 1, name: "Borealis" });
  await waitFor(() => expect(editorText()).toBe("# Second plan"));
});

test("an upload's row stays on its own project's page", async () => {
  installFakeXhr();
  serve({ p1: "Atlas" });
  const { router } = renderApp("/projects/p1", alice);
  await screen.findByRole("button", { name: "Upload" });
  await screen.findAllByText("plan.md");
  await userEvent.upload(
    screen.getByLabelText("Upload files"),
    new File(["x"], "report.pdf", { type: "application/pdf" }),
  );
  expect(await screen.findByText(/report\.pdf/)).toBeInTheDocument();
  await act(() => router.navigate({ to: "/projects/$id/$", params: { id: "p2", _splat: "" } }));
  await screen.findByRole("heading", { level: 1, name: "Borealis" });
  expect(screen.queryByText(/report\.pdf/)).toBeNull();
});
