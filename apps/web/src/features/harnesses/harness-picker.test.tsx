import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  credential,
  harnessesBody,
  harnessesBothBody,
  mockWorld,
} from "@/test/agent-screens-fixtures";
import { json } from "@/test/mock-api";
import { stubPageWidth } from "@/test/page-width";
import { HarnessPicker } from "./harness-picker";
import { useHarnessOptions } from "./use-harness-options";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const bothInstalled = (over: Partial<{ codexInstalled: boolean }> = {}) => ({
  "GET /api/harnesses": () =>
    json(
      over.codexInstalled === false
        ? {
            harnesses: [
              harnessesBody.harnesses[0],
              { ...harnessesBothBody.harnesses[1], installed: false },
            ],
          }
        : harnessesBothBody,
    ),
});

const claudeTwo = [credential("work"), credential("home")];

/** Mounts the hook and the picker it feeds, the way a form does. */
function Form({
  lockedBy,
  onChange = () => {},
}: {
  lockedBy?: string;
  onChange?: (id: string) => void;
}) {
  const { options, preferred } = useHarnessOptions();
  if (!options) return null;
  return (
    <HarnessPicker value={preferred} onChange={onChange} options={options} lockedBy={lockedBy} />
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

test("two installed harnesses render as cards with each one's credential status", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled() });
  render(<Form />, { wrapper });
  const claude = await screen.findByRole("radio", { name: "Claude Code" });
  expect(claude).toHaveAccessibleDescription("2 credentials");
  const codex = screen.getByRole("radio", { name: "Codex" });
  expect(codex).toHaveAccessibleDescription("Not signed in");
});

test("a harness that isn't installed is a disabled card saying Not installed", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled({ codexInstalled: false }) });
  render(<Form />, { wrapper });
  const codex = await screen.findByRole("radio", { name: "Codex" });
  expect(codex).toBeDisabled();
  expect(codex).toHaveAccessibleDescription("Not installed");
});

test("one usable harness is a read-only line, not a radiogroup", async () => {
  mockWorld({ credentials: claudeTwo, extra: { "GET /api/harnesses": () => json(harnessesBody) } });
  render(<Form />, { wrapper });
  expect(await screen.findByText("Harness · Claude Code")).toBeInTheDocument();
  expect(screen.queryByRole("radiogroup")).toBeNull();
});

test("lockedBy disables the other cards, keeps the chosen one focusable, and says why", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled() });
  const onChange = vi.fn();
  render(<Form lockedBy="backend-dev" onChange={onChange} />, { wrapper });
  const group = await screen.findByRole("radiogroup");
  const claude = screen.getByRole("radio", { name: "Claude Code" });
  expect(claude).toBeChecked();
  // The chosen card stays in the tab order, so the lock note on the group is reachable by keyboard and AT.
  expect(claude).not.toBeDisabled();
  expect(claude).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("radio", { name: "Codex" })).toBeDisabled();
  expect(group).toHaveAccessibleDescription("Set by profile backend-dev. Choose Blank to change.");
  claude.focus();
  expect(claude).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.click(claude);
  expect(onChange).not.toHaveBeenCalled();
});

test("only the card the lock excludes dims; the chosen one keeps its full style", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled() });
  render(<Form lockedBy="backend-dev" />, { wrapper });
  const claude = await screen.findByRole("radio", { name: "Claude Code" });
  expect(claude.className).not.toMatch(/(^|\s)opacity-60/);
  expect(claude.className).toContain("data-[state=checked]:ring-inset");
  expect(screen.getByRole("radio", { name: "Codex" }).className).toContain(
    "disabled:data-[state=unchecked]:opacity-60",
  );
  // A card's name takes the card's own text states, not a fixed foreground.
  expect(screen.getByText("Codex").className).not.toContain("text-foreground");
});

test("each picker owns its group id, so stacked forms never repeat one", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled() });
  render(
    <>
      <Form />
      <Form />
    </>,
    { wrapper },
  );
  const groups = await screen.findAllByRole("radiogroup");
  expect(groups).toHaveLength(2);
  expect(groups[0]?.id).not.toBe("");
  expect(groups[0]?.id).not.toBe(groups[1]?.id);
});

test("arrows move and select; onChange gets the id", async () => {
  mockWorld({ credentials: claudeTwo, extra: bothInstalled() });
  const onChange = vi.fn();
  render(<Form onChange={onChange} />, { wrapper });
  const claude = await screen.findByRole("radio", { name: "Claude Code" });
  claude.focus();
  // Radix moves focus after the keydown and selects only while the arrow is still held, so hold it down.
  await userEvent.keyboard("[ArrowRight>]");
  await waitFor(() => expect(onChange).toHaveBeenCalledWith("codex"));
  await userEvent.keyboard("[/ArrowRight]");
});

describe("preferred harness", () => {
  test.each([
    {
      name: "last used installed → it",
      last: "codex",
      codexInstalled: true,
      expected: "codex",
    },
    {
      name: "last used not installed → first with a credential",
      last: "codex",
      codexInstalled: false,
      expected: "claude",
    },
    {
      name: "none with a credential → first installed",
      last: undefined,
      codexInstalled: true,
      credentials: [] as ReturnType<typeof credential>[],
      expected: "claude",
    },
  ])("$name", async ({ last, codexInstalled, credentials, expected }) => {
    if (last) localStorage.setItem("bwn-last-harness", last);
    mockWorld({
      credentials: credentials ?? claudeTwo,
      extra: bothInstalled({ codexInstalled }),
    });
    const { result } = renderHook(() => useHarnessOptions(), { wrapper });
    await waitFor(() => expect(result.current.options).toBeDefined());
    expect(result.current.preferred).toBe(expected);
  });
});

const threeInstalled = {
  "GET /api/harnesses": () =>
    json({
      harnesses: [
        ...harnessesBothBody.harnesses,
        {
          ...harnessesBothBody.harnesses[1],
          id: "antigravity",
          label: "Antigravity",
          credentialKinds: ["google", "api_key"],
        },
      ],
    }),
};

test("three harness cards render as one column of radios in a 30rem field", async () => {
  stubPageWidth(480);
  mockWorld({ credentials: claudeTwo, extra: threeInstalled });
  render(<Form />, { wrapper });
  const group = await screen.findByRole("radiogroup", { name: "Harness" });
  expect(within(group).getAllByRole("radio")).toHaveLength(3);
  expect(group).toHaveAttribute("data-layout", "stack");
});

test("three harness cards go 3-up only when each gets 11rem, never 2 + 1", async () => {
  stubPageWidth(560);
  mockWorld({ credentials: claudeTwo, extra: threeInstalled });
  render(<Form />, { wrapper });
  expect(await screen.findByRole("radiogroup", { name: "Harness" })).toHaveAttribute(
    "data-layout",
    "row",
  );
});

test("a wide field shows three cards 3-up from the first paint, before any resize report", async () => {
  // A ResizeObserver that never reports: only the synchronous measure can place them.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 560,
  } as DOMRect);
  mockWorld({ credentials: claudeTwo, extra: threeInstalled });
  render(<Form />, { wrapper });
  expect(await screen.findByRole("radiogroup", { name: "Harness" })).toHaveAttribute(
    "data-layout",
    "row",
  );
});

test("a signed-out Antigravity card reads Not signed in like every card (its mark is decorative), and no Preview or beta badge", async () => {
  mockWorld({ credentials: claudeTwo, extra: threeInstalled });
  render(<Form />, { wrapper });
  const card = await screen.findByRole("radio", { name: "Antigravity" });
  expect(card).toHaveAccessibleDescription("Not signed in");
  expect(screen.queryByText(/free plan/i)).not.toBeInTheDocument();
  expect(card).toHaveAccessibleName("Antigravity");
  expect(screen.queryByText(/preview|beta|untested/i)).not.toBeInTheDocument();
});

// T-23 spec §16 M3 (CPO 8): another person's Google sign-in isn't the viewer's to pick, so the card doesn't count it.
test("the Antigravity card counts only the credentials the viewer may pick", async () => {
  const gem = (name: string, kind: "google" | "api_key", createdBy: string | null) => ({
    ...credential(name),
    harness: "antigravity",
    kind,
    createdBy,
  });
  mockWorld({
    credentials: [
      ...claudeTwo,
      gem("my-google", "google", "u-me"),
      gem("their-google", "google", "u-them"),
      gem("nobodys-google", "google", null),
      gem("gem-key", "api_key", "u-them"),
    ] as never,
    extra: {
      ...threeInstalled,
      "GET /api/me": () =>
        json({
          id: "u-me",
          email: "me@example.invalid",
          name: "Me",
          handle: "me",
          ref: "m3m3m3m3",
          onboarding: "done",
          chiefOfStaff: null,
        }),
    },
  });
  render(<Form />, { wrapper });
  const card = await screen.findByRole("radio", { name: "Antigravity" });
  await waitFor(() => expect(card).toHaveAccessibleDescription("2 credentials"));
});
