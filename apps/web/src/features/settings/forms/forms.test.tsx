import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { json, mockApi } from "@/test/mock-api";
import { AddCredentialForm } from "./add-credential-form";
import { AddSecretForm } from "./add-secret-form";

beforeEach(() => fakeMatchMedia.install(false));
afterEach(() => vi.unstubAllGlobals());

/** A stub Sheet around a form in its `sheet` frame, inside a query client. */
function inSheet(title: string, form: ReactNode) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <Sheet open onOpenChange={() => {}}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{title}</SheetTitle>
          </SheetHeader>
          {form}
        </SheetContent>
      </Sheet>
    </QueryClientProvider>,
  );
}
/** Add credential opens on Sign in with Claude (spec §8.1); these tests use the Paste a token method. */
async function pasteToken(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole("radio", { name: "Paste a token" }));
}
const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

test("credential: validates, submits once on Enter, maps a rejection under the token", async () => {
  let posts = 0;
  let release: (r: Response) => void = () => {};
  const api = mockApi({
    "POST /api/credentials": () => {
      posts++;
      return new Promise<Response>((r) => {
        release = r;
      });
    },
  });
  const onDone = vi.fn();
  const onCancel = vi.fn();
  inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={["taken"]} onDone={onDone} onCancel={onCancel} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add credential" });
  // The sheet header has its own Close; the form's is the footer one.
  const close = within(dialog).getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement;
  expect(close).toHaveAttribute("type", "button");
  await pasteToken(dialog);
  await userEvent.type(within(dialog).getByLabelText("Name"), "taken{Enter}");
  expect(describedText(within(dialog).getByLabelText("Name"))).toBe("That name is taken.");
  // Only the sign-in GET (the form reads whether sign-in is available): nothing was submitted.
  expect(api.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
  const name = within(dialog).getByLabelText("Name");
  await userEvent.clear(name);
  await userEvent.type(name, "work");
  const token = within(dialog).getByLabelText("Token");
  await userEvent.type(token, "sk-bad{Enter}");
  await userEvent.type(token, "{Enter}");
  expect(await within(dialog).findByRole("button", { name: /Verifying…/ })).toBeInTheDocument();
  expect(posts).toBe(1);
  release(err("credential_rejected", "Claude rejected this token."));
  await waitFor(() => expect(token).toHaveAttribute("aria-invalid", "true"));
  expect(describedText(token)).toBe("Claude rejected this token.");
  expect(token).toHaveFocus();
  expect(onDone).not.toHaveBeenCalled();
  await userEvent.click(close);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

test("secret: derives the key, validates, submits once on Enter, maps a server key conflict onto the key line", async () => {
  let posts = 0;
  let release: (r: Response) => void = () => {};
  const api = mockApi({
    "POST /api/secrets": () => {
      posts++;
      return new Promise<Response>((r) => {
        release = r;
      });
    },
  });
  inSheet(
    "Add secret",
    <AddSecretForm
      frame="sheet"
      initialName=""
      existing={[]}
      onDone={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add secret" });
  await userEvent.type(within(dialog).getByLabelText("Display name"), "My Var{Enter}");
  expect(dialog).toHaveTextContent("Key my-var");
  expect(describedText(within(dialog).getByLabelText("Value"))).toBe("Enter a value.");
  expect(api.calls).toHaveLength(0);
  await userEvent.type(within(dialog).getByLabelText("Value"), "v{Enter}");
  await userEvent.type(within(dialog).getByLabelText("Value"), "{Enter}");
  expect(await within(dialog).findByRole("button", { name: /Adding…/ })).toBeInTheDocument();
  expect(posts).toBe(1);
  release(
    json(
      {
        error: {
          code: "conflict",
          message: "Key already in use.",
          fields: { key: "Key already in use." },
        },
      },
      409,
    ),
  );
  const change = await within(dialog).findByRole("button", { name: "Change" });
  await waitFor(() => expect(change).toHaveAttribute("aria-invalid", "true"));
  expect(describedText(change)).toBe("Key already in use.");
  expect(change).toHaveFocus();
  expect(posts).toBe(1);
});

test("secret: a prefilled display name focuses Value in the sheet frame", async () => {
  inSheet(
    "Add secret",
    <AddSecretForm
      frame="sheet"
      initialName="GH_TOKEN"
      existing={[]}
      onDone={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add secret" });
  expect(within(dialog).getByLabelText("Display name")).toHaveValue("GH_TOKEN");
  await waitFor(() => expect(within(dialog).getByLabelText("Value")).toHaveFocus());
});

test("secret: the inline frame shows a form-level error through the outcome line, above the buttons", async () => {
  mockApi({
    "POST /api/secrets": () =>
      json({ error: { code: "boom", message: "The store is unavailable." } }, 500),
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <AddSecretForm
        frame="inline"
        initialName=""
        existing={[]}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const form = screen.getByRole("form", { name: "Add secret" });
  await userEvent.type(within(form).getByLabelText("Display name"), "my var");
  await userEvent.type(within(form).getByLabelText("Value"), "v{Enter}");
  const text = await within(form).findByText("The store is unavailable.");
  expect(text.closest("[role=alert]")).toBeTruthy();
  const submit = within(form).getByRole("button", { name: "Add secret" });
  const line = text.closest(".form-outcome") as HTMLElement;
  expect(line.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("ref reaches the <form> in the sheet and inline frames, AuthCard and InlineForm", async () => {
  const { createRef } = await import("react");
  const { FormFrame } = await import("./form-frame");
  const { InlineForm } = await import("@/features/settings/shared");
  const { AuthCard } = await import("@/components/auth-card");
  const { NO_OUTCOME } = await import("@/components/forms/form-outcome");
  const common = {
    label: "Thing",
    onSubmit() {},
    onCancel() {},
    submitLabel: "Save",
    pendingLabel: "Saving…",
    pending: false,
    outcome: NO_OUTCOME,
  };
  for (const frame of ["sheet", "inline"] as const) {
    const ref = createRef<HTMLFormElement>();
    const { unmount } = render(
      <FormFrame frame={frame} ref={ref} {...common}>
        <input aria-label="x" />
      </FormFrame>,
    );
    expect(ref.current).toBeInstanceOf(HTMLFormElement);
    expect(ref.current).toBe(screen.getByRole("form", { name: "Thing" }));
    unmount();
  }
  const inline = createRef<HTMLFormElement>();
  const a = render(
    <InlineForm ref={inline} {...common}>
      <input aria-label="x" />
    </InlineForm>,
  );
  expect(inline.current).toBe(screen.getByRole("form", { name: "Thing" }));
  a.unmount();
  const auth = createRef<HTMLFormElement>();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <AuthCard
        ref={auth}
        title="Sign in"
        submitLabel="Go"
        pendingLabel="Going"
        submitting={false}
        outcome={NO_OUTCOME}
        onSubmit={() => {}}
        footer={null}
      >
        <input aria-label="x" />
      </AuthCard>
    </QueryClientProvider>,
  );
  expect(auth.current).toBeInstanceOf(HTMLFormElement);
  expect(auth.current?.contains(screen.getByLabelText("x"))).toBe(true);
});

const err = (code: string, message: string, extra: object = {}) =>
  json({ error: { code, message, ...extra } }, 422);

test("every add form: empty submit focuses the first field, and an untouched blur stays clean", async () => {
  const forms: [string, ReactNode][] = [
    [
      "Add credential",
      <AddCredentialForm key="c" frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
    ],
    [
      "Add secret",
      <AddSecretForm
        key="s"
        frame="sheet"
        initialName=""
        existing={[]}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    ],
  ];
  for (const [title, form] of forms) {
    const { unmount } = inSheet(title, form);
    const dialog = screen.getByRole("dialog", { name: title });
    // Sign in with Claude's Start runs no field checks (R8): the credential form is checked as a paste.
    if (title === "Add credential") await pasteToken(dialog);
    const first = within(dialog).getByLabelText(title === "Add secret" ? "Display name" : "Name");
    await userEvent.click(first);
    await userEvent.tab();
    expect(first).not.toHaveAttribute("aria-invalid");
    await userEvent.click(within(dialog).getByRole("button", { name: /^(Verify and add|Add )/ }));
    await waitFor(() => expect(first).toHaveFocus());
    expect(first).toHaveAttribute("aria-invalid", "true");
    unmount();
  }
});

test("secret and credential: a server fields.* lands under its field and focuses it", async () => {
  mockApi({
    "POST /api/secrets": () =>
      json(
        { error: { code: "validation_error", message: "Bad", fields: { value: "Too big." } } },
        400,
      ),
    "POST /api/credentials": () =>
      json({ error: { code: "validation_error", message: "Bad", fields: { name: "Nope." } } }, 400),
  });
  const s = inSheet(
    "Add secret",
    <AddSecretForm
      frame="sheet"
      initialName=""
      existing={[]}
      onDone={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  let dialog = screen.getByRole("dialog", { name: "Add secret" });
  await userEvent.type(within(dialog).getByLabelText("Display name"), "my var");
  await userEvent.type(within(dialog).getByLabelText("Value"), "v{Enter}");
  await waitFor(() => expect(within(dialog).getByLabelText("Value")).toHaveFocus());
  expect(describedText(within(dialog).getByLabelText("Value"))).toBe("Too big.");
  s.unmount();
  inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
  );
  dialog = screen.getByRole("dialog", { name: "Add credential" });
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await pasteToken(dialog);
  await userEvent.type(within(dialog).getByLabelText("Token"), "t{Enter}");
  await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveFocus());
  expect(describedText(within(dialog).getByLabelText("Name"))).toBe("Nope.");
});

test("credential: unverifiable is a warning in the token note plus a form line; editing clears it; OAuth help shows", async () => {
  mockApi({
    "POST /api/credentials": () =>
      err("credential_unverifiable", "Couldn't reach Claude to check."),
  });
  inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add credential" });
  await pasteToken(dialog);
  const token = within(dialog).getByLabelText("Token");
  expect(describedText(token)).toBe(
    "Create one with claude setup-token. You won't be warned before it expires.",
  );
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await userEvent.type(token, "t{Enter}");
  const alert = await within(dialog).findByText("Couldn't add the credential.");
  expect(alert.closest("[role=alert]")).toBeTruthy();
  expect(describedText(token)).toBe("Couldn't reach Claude to check.");
  expect(token).not.toHaveAttribute("aria-invalid");
  expect(token).toHaveValue("t");
  await userEvent.type(token, "x");
  expect(describedText(token)).toBe(
    "Create one with claude setup-token. You won't be warned before it expires.",
  );
});

test("credential: a duplicate-name code shows the short copy under Name with focus", async () => {
  mockApi({
    "POST /api/credentials": () =>
      err("credential_exists", "A credential named work already exists."),
  });
  inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add credential" });
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await pasteToken(dialog);
  await userEvent.type(within(dialog).getByLabelText("Token"), "t{Enter}");
  await waitFor(() => expect(within(dialog).getByLabelText("Name")).toHaveFocus());
  expect(describedText(within(dialog).getByLabelText("Name"))).toBe("That name is taken.");
});

test("a validation_error with no mapped fields falls to the form-level alert in both forms", async () => {
  const bad = () =>
    json({ error: { code: "validation_error", message: "Something is off.", fields: {} } }, 400);
  mockApi({
    "POST /api/credentials": bad,
    "POST /api/secrets": bad,
  });
  const alertText = async (dialog: HTMLElement) => {
    const t = await within(dialog).findByText("Something is off.");
    expect(t.closest("[role=alert]")).toBeTruthy();
  };
  const c = inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
  );
  let dialog = screen.getByRole("dialog", { name: "Add credential" });
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await pasteToken(dialog);
  await userEvent.type(within(dialog).getByLabelText("Token"), "t{Enter}");
  await alertText(dialog);
  c.unmount();
  inSheet(
    "Add secret",
    <AddSecretForm
      frame="sheet"
      initialName=""
      existing={[]}
      onDone={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  dialog = screen.getByRole("dialog", { name: "Add secret" });
  await userEvent.type(within(dialog).getByLabelText("Display name"), "my var");
  await userEvent.type(within(dialog).getByLabelText("Value"), "v{Enter}");
  await alertText(dialog);
});

test("credential: a server fields.value lands under the token and focuses it", async () => {
  mockApi({
    "POST /api/credentials": () =>
      json(
        { error: { code: "validation_error", message: "Bad", fields: { value: "Too long." } } },
        400,
      ),
  });
  inSheet(
    "Add credential",
    <AddCredentialForm frame="sheet" existing={[]} onDone={vi.fn()} onCancel={vi.fn()} />,
  );
  const dialog = screen.getByRole("dialog", { name: "Add credential" });
  await userEvent.type(within(dialog).getByLabelText("Name"), "work");
  await pasteToken(dialog);
  const token = within(dialog).getByLabelText("Token");
  await userEvent.type(token, "t{Enter}");
  await waitFor(() => expect(token).toHaveFocus());
  expect(describedText(token)).toBe("Too long.");
});
