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

test("a second pick while the default saves is held, so replies can't land out of order", async () => {
  let answer: ((r: Response) => void) | undefined;
  const api = mockApi({
    "PATCH /api/settings/team": () => new Promise<Response>((r) => (answer = r)),
    "GET /api/runners": () => json({ runners, defaultRunner: hostRunner.name }),
  });
  renderField();
  const trigger = screen.getByRole("combobox", { name: "Default runner" });
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole("option", { name: /This machine \(Host\)/ }));
  await waitFor(() => expect(trigger).toHaveAttribute("aria-disabled", "true"));
  await userEvent.click(trigger);
  const docker = screen.queryByRole("option", { name: /This machine \(Docker\)/ });
  if (docker) await userEvent.click(docker);
  expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  answer?.(
    json({
      name: "",
      warmWindowMinutes: 70,
      loopGuardMessages: 10,
      loopGuardWindowMinutes: 10,
      defaultRunner: hostRunner.name,
      updatedAt: null,
      updatedBy: null,
    }),
  );
  expect(await screen.findByText("Saved")).toBeInTheDocument();
  expect(trigger).not.toHaveAttribute("aria-disabled");
});
