import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { dockerRunner, hostRunner, runnerRow } from "@/test/session-fixtures";
import { DefaultRunnerField } from "./default-runner-field";

const runners = [runnerRow(dockerRunner), runnerRow(hostRunner)];
const renderField = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <DefaultRunnerField runners={runners} value={dockerRunner.name} />
    </QueryClientProvider>,
  );

test("the default runner saves on change with an inline Saved", async () => {
  const api = mockApi({
    "PATCH /api/settings/team": () =>
      json({
        name: "",
        warmWindowMinutes: 70,
        loopGuardMessages: 10,
        loopGuardWindowMinutes: 10,
        defaultRunner: hostRunner.name,
        updatedAt: null,
        updatedBy: null,
      }),
    "GET /api/runners": () => json({ runners, defaultRunner: hostRunner.name }),
  });
  renderField();
  await userEvent.click(screen.getByRole("combobox", { name: "Default runner" }));
  await userEvent.click(await screen.findByRole("option", { name: /This machine \(Host\)/ }));
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  await waitFor(() =>
    expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({
      defaultRunner: hostRunner.name,
    }),
  );
});

test("the default field's note says existing agents stay", () => {
  mockApi({});
  renderField();
  expect(
    screen.getByText("Used for new agents. Existing agents stay where they are."),
  ).toBeInTheDocument();
});
