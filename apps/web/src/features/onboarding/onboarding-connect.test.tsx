import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { OnboardingConnect } from "./onboarding-connect";

vi.mock("@/components/ui/toaster", () => ({ notify: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderConnect() {
  mockApi({
    "GET /api/harnesses": () => json({ harnesses: [] }),
    "GET /api/credentials": () => json({ credentials: [] }),
    "GET /api/claude-sign-in": () => json({ available: false, attempt: null }),
    "GET /api/codex-sign-in": () => json({ available: false, attempt: null }),
    "GET /api/agy-sign-in": () => json({ available: true, attempt: { state: "idle" } }),
    "POST /api/agy-sign-in": () =>
      json({
        attempt: {
          state: "waiting_code",
          url: "https://accounts.example.com/o/oauth2/auth?state=SYNTHETIC",
          expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
        },
      }),
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <OnboardingConnect existing={[]} handle="alice" onConnected={() => {}} />
    </QueryClientProvider>,
  );
}

test("onboarding offers Sign in with Google for Antigravity first, then a key", async () => {
  const user = userEvent.setup();
  renderConnect();
  const row = await screen.findByRole("button", { name: /Sign in with Google/ });
  // The row's second line: what it runs, as ChatGPT's "(runs Codex)", the consent note and the free plan.
  expect(row).toHaveTextContent(
    "Sign in with Google(runs Antigravity) Only your agents can use this account. Google's terms don't allow sharing one person's plan. The free plan works.",
  );
  // The key stays one step behind the sign-in, under its own toggle.
  const toggle = screen.getByRole("button", { name: "Use an API key or token" });
  expect(row.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByText(/preview|beta|untested/i)).not.toBeInTheDocument();

  await user.click(row);
  const form = await screen.findByRole("form", { name: "Sign in with Google" });
  expect(within(form).getByRole("link", { name: /Open sign-in page/ })).toBeInTheDocument();
  expect(within(form).getByLabelText("Code or address")).toBeInTheDocument();
});
