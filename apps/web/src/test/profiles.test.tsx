import type { RunnerView } from "@brownie/shared";
import { undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CodeTextarea } from "@/components/code-editor/code-textarea";
import { clearDraft } from "@/features/sheets/drafts";
import { closeSheet, getSheetState } from "@/features/sheets/sheet-store";
import {
  harnessesBody,
  harnessesBothBody,
  mockWorld,
  teamSettings,
} from "@/test/agent-screens-fixtures";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { refFor } from "@/test/refs";
import { alice, renderApp } from "@/test/render-app";
import { dockerRunner, hostRunner } from "@/test/session-fixtures";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));
const ws = vi.hoisted(() => ({ onMessage: undefined as ((m: unknown) => void) | undefined }));
vi.mock("@/lib/ws", () => ({
  connectWs: (opts: { onMessage?(m: unknown): void }) => {
    ws.onMessage = opts.onMessage;
    return { close() {}, status: () => "open", send: () => true };
  },
}));
beforeEach(() => {
  fakeMatchMedia.install(false);
  clearDraft("new-profile");
});
afterEach(() => {
  act(() => closeSheet());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const summary = (
  p: Partial<{
    name: string;
    displayName: string;
    description: string;
    errors: number;
    warnings: number;
    spawnableBy: number;
  }>,
) => ({
  name: "lead",
  displayName: "Lead",
  description: "Leads",
  runner: hostRunner as RunnerView | undefined,
  errors: 0,
  warnings: 0,
  spawnableBy: 0,
  secretEnvNames: [],
  ...p,
});
const file = (
  f: string,
  content: string | null,
  hash: string | null = content === null ? null : `h-${f}`,
) => ({
  file: f,
  content,
  hash,
});
const detail = (issues: unknown[] = []) => ({
  profile: {
    name: "lead",
    issues,
    avatar: { version: null, tooLarge: false },
    spawnableBy: [],
    config: {
      displayName: "Lead",
      description: "Leads",
      runner: "this-machine-host",
      harness: "claude",
      permissionMode: "auto",
      skills: [],
      kits: [],
      secrets: {},
      env: {},
    },
    files: [
      file("profile.yaml", "name: lead\ndisplay_name: Lead\n"),
      file("AGENTS.md", "# Lead\n"),
      file("settings.json", '{\n  "a": 1\n}\n'),
      file("mcp.json", null),
    ],
  },
});
const yamlError = {
  severity: "error",
  file: "profile.yaml",
  message: "Unknown field.",
  path: "profile.modle",
  line: 3,
  column: 1,
};

// jsdom has no Range geometry; a focused CodeMirror measures its cursor and selection with it.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

/** The file's CodeMirror content, once the lazy chunk has replaced the textarea fallback. */
const editorFor = (name: string) =>
  waitFor(() => {
    const el = screen.getByRole("textbox", { name });
    expect(EditorView.findFromDOM(el)).not.toBeNull();
    return el;
  });
const viewOf = (el: HTMLElement) => EditorView.findFromDOM(el) as EditorView;
const docOf = (el: HTMLElement) => viewOf(el).state.doc.toString();
/** Focuses the editor and types at the end of the doc as a user edit would (jsdom has no real
 *  contenteditable input, nor the Range geometry userEvent.type would make CodeMirror measure). */
const typeInto = (el: HTMLElement, text: string) => {
  const v = viewOf(el);
  act(() => el.focus());
  act(() =>
    v.dispatch({ changes: { from: v.state.doc.length, insert: text }, userEvent: "input.type" }),
  );
};

/** Esc then Tab out of the focused editor. CodeMirror reads both by keyCode, which userEvent leaves
 *  at 0, so they're fired directly; Tab must go unhandled, and as jsdom has no default action for
 *  it, the focus move itself is the test's. */
const leaveEditor = () => {
  const el = document.activeElement as HTMLElement;
  expect(EditorView.findFromDOM(el)).not.toBeNull();
  fireEvent.keyDown(el, { key: "Escape", code: "Escape", keyCode: 27 });
  expect(fireEvent.keyDown(el, { key: "Tab", code: "Tab", keyCode: 9 })).toBe(true); // not prevented
  act(() => el.blur());
};

/** A valid profile opens on Configuration (I2 §12.5): these tests are about the file tabs, so open profile.yaml. */
async function openProfile(path = "/profiles/lead") {
  const utils = renderApp(path, alice);
  await userEvent.click(await screen.findByRole("tab", { name: /profile\.yaml/ }));
  return utils;
}

test("list: the empty state is one muted line plus a primary New profile", async () => {
  mockApi({ "GET /api/profiles": () => json({ dir: "/h/of/profiles", profiles: [] }) });
  renderApp("/profiles", alice);
  const line = await screen.findByText(
    "No profiles yet. A profile is a saved starting point for new agents.",
  );
  const empty = line.parentElement as HTMLElement;
  const create = within(empty).getByRole("button", { name: "New profile" });
  expect(create).toHaveAttribute("data-variant", "default");
  await userEvent.click(create);
  expect(
    await within(await screen.findByRole("dialog")).findByRole("form", { name: "New profile" }),
  ).toBeInTheDocument();
});

test("rows: the display name links the row, the folder name in mono beneath, the description clamped to two lines", async () => {
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [summary({ name: "tech-lead", displayName: "Tech Lead", description: "Plans" })],
      }),
  });
  renderApp("/profiles", alice);
  const link = await screen.findByRole("link", { name: "Tech Lead" });
  expect(link).toHaveAttribute("href", "/profiles/tech-lead");
  const row = link.closest("li") as HTMLElement;
  // The folder line follows the display name.
  expect(
    link.compareDocumentPosition(within(row).getByText("tech-lead")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test("rows: a Codex profile on a Host runner carries the persistent Host · full access badge; a Docker one does not", async () => {
  mockApi({
    "GET /api/harnesses": () => json(harnessesBothBody),
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [
          { ...summary({ name: "dev", displayName: "Dev" }), harness: "codex", runner: hostRunner },
          {
            ...summary({ name: "safe", displayName: "Safe" }),
            harness: "codex",
            runner: dockerRunner,
          },
          { ...summary({ name: "cc", displayName: "Cc" }), harness: "claude", runner: hostRunner },
        ],
      }),
  });
  renderApp("/profiles", alice);
  const row = (await screen.findByRole("link", { name: "Dev" })).closest("li") as HTMLElement;
  expect(await within(row).findByText("Host · full access")).toBeInTheDocument();
  expect(within(row).getByRole("img", { name: "Warning" })).toBeInTheDocument();
  const rowOf = (n: string) => screen.getByRole("link", { name: n }).closest("li") as HTMLElement;
  expect(within(rowOf("Safe")).queryByText("Host · full access")).toBeNull();
  expect(within(rowOf("Cc")).queryByText("Host · full access")).toBeNull();
});

test("rows: the harness reads under the description, then the Host badge when present", async () => {
  mockApi({
    "GET /api/harnesses": () => json(harnessesBothBody),
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [
          { ...summary({ name: "dev", displayName: "Dev" }), harness: "codex", runner: hostRunner },
          {
            ...summary({ name: "cc", displayName: "Cc" }),
            harness: "claude",
            runner: dockerRunner,
          },
        ],
      }),
  });
  renderApp("/profiles", alice);
  await screen.findByRole("link", { name: "Dev" });
  const rowOf = (n: string) => screen.getByRole("link", { name: n }).closest("li") as HTMLElement;
  await within(rowOf("Dev")).findByText("Host · full access");
  expect(within(rowOf("Dev")).getByText("Host · full access").closest("p")).toHaveTextContent(
    "Codex · Host · full access",
  );
  expect(within(rowOf("Cc")).getByText("Claude Code")).toBeInTheDocument();
});

test("rows: ⋯ offers Create agent from this profile, which opens New agent with it (DR6); a profile with errors has none", async () => {
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [
          summary({ name: "lead" }),
          summary({ name: "broken", displayName: "Broken", errors: 1 }),
        ],
      }),
  });
  renderApp("/profiles", alice);
  await screen.findByRole("link", { name: "Lead" });
  expect(screen.queryByRole("button", { name: "Actions for Broken" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Actions for Lead" }));
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Create agent from this profile" }),
  );
  await vi.waitFor(() =>
    expect(getSheetState().parent).toMatchObject({ kind: "new-agent", profile: "lead" }),
  );
});

test("rows: the ⋯ hands focus back to itself before New agent opens, so closing the sheet returns there (R8)", async () => {
  mockWorld({
    extra: {
      "GET /api/profiles": () => json({ dir: "/d", profiles: [summary({ name: "lead" })] }),
      "GET /api/kits": () => json({ kits: [] }),
    },
  });
  renderApp("/profiles", alice);
  await screen.findByRole("link", { name: "Lead" });
  const trigger = screen.getByRole("button", { name: "Actions for Lead" });
  await userEvent.click(trigger);
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Create agent from this profile" }),
  );
  await vi.waitFor(() =>
    expect(getSheetState().parent).toMatchObject({ kind: "new-agent", profile: "lead" }),
  );
  // The sheet opened from ⋯ (not from the menu item that is gone), so closing it returns focus there.
  await screen.findByRole("dialog", { name: "New agent" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "New agent" })).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
  clearDraft("new-agent");
});

test("rows: issues as text, never colour alone; none says nothing", async () => {
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [
          summary({ name: "lead", displayName: "Lead", errors: 1, warnings: 1 }),
          summary({ name: "dev", displayName: "Dev", warnings: 1 }),
          summary({ name: "ops", displayName: "Ops" }),
        ],
      }),
  });
  renderApp("/profiles", alice);
  const rowOf = async (name: string) =>
    (await screen.findByRole("link", { name })).closest("li") as HTMLElement;
  expect(within(await rowOf("Lead")).getByText("2 issues")).toBeInTheDocument();
  expect(within(await rowOf("Dev")).getByText("1 issue")).toBeInTheDocument();
  expect(within(await rowOf("Ops")).queryByText(/issue/)).toBeNull();
});

test("rows: may spawn it is a count that opens a peek of the agents, archived ones marked", async () => {
  const api = mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [
          summary({ name: "lead", displayName: "Lead", spawnableBy: 2 }),
          summary({ name: "dev", displayName: "Dev", spawnableBy: 0 }),
        ],
      }),
    "GET /api/profiles/lead": () =>
      json({
        profile: {
          ...detail().profile,
          spawnableBy: [
            { ref: refFor("cto"), handle: "cto", archived: false },
            { ref: refFor("old"), handle: "old", archived: true },
          ],
        },
      }),
  });
  renderApp("/profiles", alice);
  const devRow = (await screen.findByRole("link", { name: "Dev" })).closest("li") as HTMLElement;
  expect(within(devRow).queryByRole("button", { name: /may spawn/ })).toBeNull(); // nobody may spawn it: no count
  expect(api.calls.some((c) => c.url.endsWith("/api/profiles/lead"))).toBe(false); // fetched on open only
  const count = screen.getByRole("button", { name: "2 agents may spawn lead" });
  expect(count).toHaveTextContent("2 agents");
  await userEvent.click(count);
  const peek = await screen.findByRole("dialog", { name: "May spawn lead" });
  const cto = await within(peek).findByRole("link", { name: "@cto" });
  expect(cto).toHaveAttribute("href", `/agents/${refFor("cto")}/chat`);
  expect(within(peek).getByRole("link", { name: "@old" }).closest("li")).toHaveTextContent(
    "@old (archived)",
  );
  expect(within(peek).getByRole("link", { name: "@cto" }).closest("li")).not.toHaveTextContent(
    "archived",
  );
});

test("list: a failed load says so", async () => {
  mockApi({ "GET /api/profiles": () => json({ error: { code: "x", message: "boom" } }, 500) });
  renderApp("/profiles", alice);
  expect(await screen.findByText("Couldn't load profiles.")).toBeInTheDocument();
});

test("editor: blur validates and replaces both issue lists; save with errors allowed; conflict offers Reload and Overwrite", async () => {
  const api = mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": () => json({ issues: [yamlError] }),
    "PUT /api/profiles/lead/files/profile.yaml": () =>
      json(
        {
          error: {
            code: "changed_on_disk",
            message: "This configuration changed since you opened it. Reload to see the change.",
            currentHash: "h-new",
          },
        },
        409,
      ),
  });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  typeInto(editor, "modle: x\n");
  expect(api.calls.some((c) => c.url.endsWith("/validate"))).toBe(false); // never while typing
  // Tab inserts spaces inside the editor; Escape then Tab is the keyboard way out (blur).
  leaveEditor();
  expect(await screen.findAllByText("Unknown field.")).toHaveLength(2); // panel + under the editor
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(
    await screen.findByText("This file changed on disk since you opened it."),
  ).toBeInTheDocument();
  api.on("PUT /api/profiles/lead/files/profile.yaml", (body) => {
    expect(body).toMatchObject({ baseHash: "h-new" });
    return json({ hash: "h-saved", issues: [yamlError] });
  });
  await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  expect(
    await screen.findByText("Saved. Fix the errors before creating agents from this profile."),
  ).toBeInTheDocument();
});

test("editor: unsaved edits show a dot with sr-only text; Discard restores", async () => {
  mockApi({ "GET /api/profiles/lead": () => json(detail()) });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  // Clean: no save bar.
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  typeInto(editor, "x");
  expect(screen.getByRole("tab", { name: /profile\.yaml.*\(unsaved\)/ })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(docOf(editor)).toBe("name: lead\ndisplay_name: Lead\n");
  expect(screen.queryByText("(unsaved)")).not.toBeInTheDocument();
});

test("editor: a 404 on save says the profile is gone", async () => {
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "PUT /api/profiles/lead/files/profile.yaml": () =>
      json({ error: { code: "profile_not_found", message: "gone" } }, 404),
  });
  await openProfile();
  typeInto(await editorFor("profile.yaml"), "x");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("This profile no longer exists on disk.")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Back to profiles" })).toBeInTheDocument();
});

test("an unknown profile shows the not-found state with a way back", async () => {
  mockApi({
    "GET /api/profiles/nope": () =>
      json({ error: { code: "profile_not_found", message: "no" } }, 404),
  });
  renderApp("/profiles/nope", alice);
  expect(await screen.findByRole("link", { name: "Back to profiles" })).toHaveAttribute(
    "href",
    "/profiles",
  );
});

test("issues in skills or files are plain text", async () => {
  mockApi({
    "GET /api/profiles/lead": () =>
      json(detail([{ severity: "warning", file: "skills", message: "Skill x has no SKILL.md." }])),
  });
  await openProfile();
  expect(await screen.findByText("Skill x has no SKILL.md.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Skill x/ })).not.toBeInTheDocument();
});

function Harness({ onSave }: { onSave(): void }) {
  const [v, setV] = useState("");
  return (
    <>
      <CodeTextarea id="c" aria-label="code" value={v} onChange={setV} onSave={onSave} />
      <button type="button">after</button>
    </>
  );
}

test("CodeTextarea: Tab inserts two spaces; Escape then Tab leaves; Cmd+S saves", async () => {
  const onSave = vi.fn();
  render(<Harness onSave={onSave} />);
  const t = screen.getByRole("textbox", { name: "code" });
  await userEvent.click(t);
  await userEvent.keyboard("a{Tab}b");
  expect(t).toHaveValue("a  b");
  await userEvent.keyboard("{Meta>}s{/Meta}");
  expect(onSave).toHaveBeenCalled();
  await userEvent.keyboard("{Escape}{Tab}");
  expect(screen.getByRole("button", { name: "after" })).toHaveFocus();
});

test("Create agent: disabled with errors, else it opens New agent with the profile", async () => {
  mockApi({ "GET /api/profiles/lead": () => json(detail([yamlError])) });
  const { unmount } = await openProfile();
  expect(await screen.findByRole("button", { name: "Create agent" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  unmount();
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/harnesses": () => json(harnessesBody),
  });
  const { router } = await openProfile();
  const create = await screen.findByRole("button", { name: "Create agent" });
  expect(create).not.toHaveAttribute("aria-disabled");
  await userEvent.click(create);
  expect(getSheetState().parent).toMatchObject({ kind: "new-agent", profile: "lead" });
  expect(router.state.location.pathname).toBe("/profiles/lead");
});

/** The dialog once its lazy body has rendered. */
async function sheetOf() {
  const d = await screen.findByRole("dialog", { name: "New profile" });
  await within(d).findByLabelText("Display name");
  return d;
}
const oneProfile = { "GET /api/profiles": () => json({ dir: "/d", profiles: [summary({})] }) };

test("list: a folder named new can't be opened by URL; its row says to rename it", async () => {
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/d",
        profiles: [summary({ name: "new" }), summary({ name: "lead" })],
      }),
  });
  renderApp("/profiles", alice);
  const notes = await screen.findAllByText("Rename this folder: its name is reserved.");
  expect(notes).toHaveLength(1);
  for (const n of notes) {
    const row = n.closest("li") as HTMLElement;
    expect(within(row).queryByRole("link")).toBeNull();
  }
  expect(screen.getByRole("link", { name: "Lead" })).toHaveAttribute("href", "/profiles/lead");
});

test("profile page: an oversize avatar.svg is named as ignored", async () => {
  const d = detail();
  const api = mockApi({
    "GET /api/profiles/lead": () =>
      json({ profile: { ...d.profile, avatar: { version: null, tooLarge: true } } }),
  });
  const { unmount } = await openProfile();
  expect(await screen.findByText("avatar.svg ignored: over 256 KB")).toBeInTheDocument();
  unmount();
  api.on("GET /api/profiles/lead", () => json(detail()));
  await openProfile();
  await editorFor("profile.yaml");
  expect(screen.queryByText(/avatar\.svg ignored/)).toBeNull();
});

test("new profile: success closes the sheet and opens the editor", async () => {
  mockApi({
    ...oneProfile,
    "GET /api/harnesses": () => json(harnessesBody),
    "GET /api/credentials": () => json({ credentials: [] }),
    "POST /api/profiles": () => json(detail(), 201),
    "GET /api/profiles/lead": () => json(detail()),
  });
  renderApp("/profiles", alice);
  await userEvent.click(await screen.findByRole("button", { name: "New profile" }));
  const d = await sheetOf();
  await userEvent.type(within(d).getByLabelText("Display name"), "Lead");
  // lead is taken (the list has it), so the folder name gets -2.
  await userEvent.type(within(d).getByLabelText("Description"), "Leads the team.");
  await userEvent.click(within(d).getByRole("button", { name: "Create profile" }));
  // A valid profile opens on its Configuration tab (I2 §12.5).
  expect(await screen.findByRole("tab", { name: "Configuration" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.queryByRole("dialog", { name: "New profile" })).toBeNull();
});

// --- review fixes ---------------------------------------------------------------------

/** A validate handler whose responses are released by hand, in any order. */
function deferredValidate() {
  const pending: { file: string; release(issues: unknown[]): void }[] = [];
  const handler = (body: unknown) =>
    new Promise<Response>((resolve) => {
      pending.push({
        file: (body as { file: string }).file,
        release: (issues) => resolve(json({ issues })),
      });
    });
  return { pending, handler };
}

test("Save works while a blur validate is still in flight", async () => {
  const v = deferredValidate();
  const api = mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": v.handler,
    "PUT /api/profiles/lead/files/profile.yaml": () => json({ hash: "h2", issues: [] }),
  });
  await openProfile();
  typeInto(await editorFor("profile.yaml"), "x");
  // The mouse click blurs the textarea first, which starts a validate that never answers.
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
  expect(api.calls.some((c) => c.method === "PUT")).toBe(true);
});

test("a superseded validate does not leave 'Checking…' behind", async () => {
  const v = deferredValidate();
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": v.handler,
  });
  await openProfile();
  typeInto(await editorFor("profile.yaml"), "x");
  leaveEditor(); // validate profile.yaml (A), pending
  expect(await screen.findByText("Checking…")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: /settings\.json/ }));
  typeInto(await editorFor("settings.json"), "y");
  leaveEditor(); // validate settings.json (B) supersedes A
  await vi.waitFor(() => expect(v.pending).toHaveLength(2));
  await act(async () => v.pending[1]?.release([]));
  await act(async () => v.pending[0]?.release([])); // A answers late and is stale
  await userEvent.click(screen.getByRole("tab", { name: /profile\.yaml/ }));
  expect(screen.queryByText("Checking…")).not.toBeInTheDocument();
});

test("issue rows say Error or Warning in words", async () => {
  mockApi({
    "GET /api/profiles/lead": () =>
      json(
        detail([
          { severity: "warning", file: "skills", message: "Skill x has no SKILL.md." },
          { severity: "error", file: "settings.json", message: "JSON: bad", line: 2, column: 3 },
        ]),
      ),
  });
  await openProfile();
  expect(
    await screen.findByRole("button", { name: /^Error.*settings\.json.*JSON: bad/ }),
  ).toBeInTheDocument();
  expect(screen.getByText("Warning")).toBeInTheDocument();
});

async function conflictPage() {
  const api = mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": () => json({ issues: [] }),
    "PUT /api/profiles/lead/files/profile.yaml": () =>
      json({ error: { code: "changed_on_disk", message: "x", currentHash: "h-new" } }, 409),
  });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  typeInto(editor, "zz");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("This file changed on disk since you opened it.");
  return { api, editor };
}

test("Overwrite and Discard return focus to the editor", async () => {
  const { api, editor } = await conflictPage();
  api.on("PUT /api/profiles/lead/files/profile.yaml", () => json({ hash: "h3", issues: [] }));
  await userEvent.click(screen.getByRole("button", { name: "Overwrite" }));
  await screen.findByText("Saved.");
  expect(editor).toHaveFocus();
  typeInto(editor, "q");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(editor).toHaveFocus();
});

test("'Saved.' clears once the file is edited again", async () => {
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "PUT /api/profiles/lead/files/profile.yaml": () => json({ hash: "h2", issues: [] }),
  });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  typeInto(editor, "x");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved.");
  typeInto(editor, "y");
  expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
});

test("Discard on a just-created optional file returns to 'Not created'", async () => {
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": () => json({ issues: [] }),
  });
  await openProfile();
  await userEvent.click(await screen.findByRole("tab", { name: /mcp\.json/ }));
  await userEvent.click(screen.getByRole("button", { name: "Create file" }));
  expect(screen.getByRole("textbox", { name: "mcp.json" })).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.getByText("Not created")).toBeInTheDocument();
});

test("Delete confirms and lands on the list; 'Deleted x.' shows once: it is cleared from history state after it is read", async () => {
  const api = mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "DELETE /api/profiles/lead": () => json(null, 204),
    "GET /api/profiles": () => json({ dir: "/d", profiles: [] }),
  });
  const { router } = await openProfile();
  await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
  const dialog = screen.getByRole("alertdialog", { name: "Delete the profile lead?" });
  expect(dialog).toHaveTextContent("Its settings, files and skills are deleted.");
  await userEvent.click(within(dialog).getByRole("button", { name: "Delete profile lead" }));
  expect(await screen.findByText("Deleted lead.")).toBeInTheDocument();
  expect(api.calls.some((c) => c.method === "DELETE")).toBe(true);
  expect(router.state.location.pathname).toBe("/profiles");
  await vi.waitFor(() =>
    expect(
      (router.state.location.state as { deletedProfile?: string }).deletedProfile,
    ).toBeUndefined(),
  );
  expect(screen.getByText("Deleted lead.")).toBeInTheDocument(); // still shown while mounted
});

test("saving profile.yaml refreshes the header without touching what is being typed", async () => {
  const saved = detail();
  const api = mockApi({ "GET /api/profiles/lead": () => json(detail()) });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  expect(screen.getByText("This machine (Host)")).toBeInTheDocument();
  api.on("PUT /api/profiles/lead/files/profile.yaml", () => {
    // The disk now names This machine (Docker) and a new display name; the refetch returns that.
    saved.profile.config.runner = "this-machine-docker";
    saved.profile.config.displayName = "Renamed Lead";
    api.on("GET /api/profiles/lead", () => json(saved));
    return json({ hash: "h-saved", issues: [] });
  });
  typeInto(editor, "runner: this-machine-docker\n");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Saved.");
  expect(await screen.findByText("This machine (Docker)")).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1, name: "Renamed Lead" })).toBeInTheDocument();
  // The editor keeps its own state: the refetch does not reseed it.
  expect(docOf(editor)).toBe("name: lead\ndisplay_name: Lead\nrunner: this-machine-docker\n");
});

test("editor: the warm_window_minutes hint shows the live team default", async () => {
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "GET /api/settings/team": () => json(teamSettings({ warmWindowMinutes: 45 })),
  });
  await openProfile();
  const hint = await screen.findByText("Omit to use the team default (45 min).");
  // Tied to the profile.yaml editor, not only placed next to it.
  const editor = await editorFor("profile.yaml");
  const describedBy = editor.getAttribute("aria-describedby")?.split(" ") ?? [];
  expect(describedBy).toContain((hint.closest("p") as HTMLElement).id);
});

test("Save reads 'Saving…' while the PUT is pending", async () => {
  let release: () => void = () => {};
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": () => json({ issues: [] }),
    "PUT /api/profiles/lead/files/profile.yaml": () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json({ hash: "h2", issues: [] }));
      }),
  });
  await openProfile();
  typeInto(await editorFor("profile.yaml"), "x");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByRole("button", { name: "Saving…" })).toBeInTheDocument();
  await act(async () => release());
  expect(await screen.findByText("Saved.")).toBeInTheDocument();
});

test("list header: the Library h1, then New profile, named and with a tooltip", async () => {
  mockApi({ "GET /api/profiles": () => json({ dir: "/d", profiles: [summary({})] }) });
  renderApp("/profiles", alice);
  await screen.findByRole("heading", { level: 1, name: "Library" });
  const link = screen.getByRole("button", { name: "New profile" });
  expect(link).toHaveAttribute("aria-label", "New profile");
  await userEvent.hover(link);
  expect(await screen.findByRole("tooltip")).toHaveTextContent("New profile");
});

// U4 §12: profile files edit in CodeMirror.

test("CodeMirror: switching to mcp.json and back keeps profile.yaml's undo history", async () => {
  mockApi({
    "GET /api/profiles/lead": () => json(detail()),
    "POST /api/profiles/lead/validate": () => json({ issues: [] }), // the tab click blurs the editor
  });
  await openProfile();
  const editor = await editorFor("profile.yaml");
  typeInto(editor, "model: x\n");
  typeInto(editor, "runner: this-machine-host\n");
  const depth = undoDepth(viewOf(editor).state);
  expect(depth).toBeGreaterThan(0);
  await userEvent.click(screen.getByRole("tab", { name: /mcp\.json/ }));
  expect(screen.getByText("Not created")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: /profile\.yaml/ }));
  const again = await editorFor("profile.yaml");
  expect(again).not.toBe(editor); // the tab remounted
  expect(docOf(again)).toBe(
    "name: lead\ndisplay_name: Lead\nmodel: x\nrunner: this-machine-host\n",
  );
  expect(undoDepth(viewOf(again).state)).toBe(depth);
});

test("CodeMirror: an issue's jump focuses its line in the editor", async () => {
  mockApi({
    "GET /api/profiles/lead": () =>
      json(
        detail([
          { severity: "error", file: "settings.json", message: "JSON: bad", line: 2, column: 3 },
        ]),
      ),
  });
  await openProfile();
  await editorFor("profile.yaml");
  await userEvent.click(
    await screen.findByRole("button", { name: /settings\.json.*2:3.*JSON: bad/ }),
  );
  const editor = await editorFor("settings.json");
  const state = viewOf(editor).state;
  expect(state.selection.main.head).toBe(state.doc.line(2).from);
  expect(editor).toHaveFocus();
});

test("a refused save moves focus to the conflict message, not a button", async () => {
  await conflictPage();
  expect(
    screen.getByText("This file changed on disk since you opened it.").closest("[role=alert]"),
  ).toHaveFocus();
});

test("Reload over unsaved edits can be undone", async () => {
  const { editor } = await conflictPage();
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await vi.waitFor(() => expect(docOf(editor)).toBe("name: lead\ndisplay_name: Lead\n"));
  await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(docOf(editor)).toBe("name: lead\ndisplay_name: Lead\nzz");
  // Synchronously after the click: the focus doesn't wait for a frame.
  expect(editor).toHaveFocus();
  expect(
    await screen.findByText("This file changed on disk since you opened it."),
  ).toBeInTheDocument();
  expect(editor).toHaveFocus();
});

test("Reload over a file edited back to the disk's text offers no Undo", async () => {
  const { editor } = await conflictPage();
  const v = viewOf(editor);
  act(() =>
    v.dispatch({ changes: { from: v.state.doc.length - 2, to: v.state.doc.length, insert: "" } }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Reload" }));
  await vi.waitFor(() =>
    expect(
      screen.queryByText("This file changed on disk since you opened it."),
    ).not.toBeInTheDocument(),
  );
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
});

test("CodeMirror: Reload says it discards edits, replaces the doc without marking the file dirty or leaving undo, and returns focus to the editor", async () => {
  const { api, editor } = await conflictPage();
  const reload = screen.getByRole("button", { name: "Reload" });
  expect(reload).toHaveAccessibleDescription(/discards your edits/i);
  expect(screen.getByRole("tab", { name: /profile\.yaml.*\(unsaved\)/ })).toBeInTheDocument();
  await userEvent.click(reload);
  await vi.waitFor(() => expect(docOf(editor)).toBe("name: lead\ndisplay_name: Lead\n"));
  expect(editor).toHaveFocus();
  expect(api.calls.filter((c) => c.method === "GET").length).toBeGreaterThan(1);
  expect(screen.queryByText("(unsaved)")).not.toBeInTheDocument();
  expect(undoDepth(viewOf(editor).state)).toBe(0);
});

test("CodeMirror: AGENTS.md's Write uses the editor; Preview still renders markdown", async () => {
  mockApi({ "GET /api/profiles/lead": () => json(detail()) });
  await openProfile();
  await editorFor("profile.yaml");
  await userEvent.click(screen.getByRole("tab", { name: /AGENTS\.md/ }));
  const editor = await editorFor("AGENTS.md");
  expect(docOf(editor)).toBe("# Lead\n");
  await userEvent.click(screen.getByRole("tab", { name: "Preview" }));
  const preview = screen.getByRole("tabpanel", { name: "Preview" });
  expect(within(preview).getByRole("heading", { name: "Lead" })).toBeInTheDocument();
});

test("a file's editor keeps its cursor clear of the save bar, while the bar shows", async () => {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(88);
  mockApi({ "GET /api/profiles/lead": () => json(detail()) });
  await openProfile();
  const el = await editorFor("profile.yaml");
  const bottoms = () =>
    viewOf(el)
      .state.facet(EditorView.scrollMargins)
      .map((f) => f(viewOf(el))?.bottom);
  expect(bottoms()).not.toContain(88);
  typeInto(el, "x");
  await waitFor(() => expect(bottoms()).toContain(88));
});
