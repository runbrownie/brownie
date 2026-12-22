import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { dockerRunner, hostRunner } from "@/test/session-fixtures";
import { RunnerField, runnerOptions } from "./runner-field";

const unavailableHost = { ...hostRunner, status: "unavailable" as const, agents: 0 };
const docker = { ...dockerRunner, agents: 0 };

test("an unavailable runner is offered only when the agent already names it", () => {
  const list = [docker, unavailableHost];
  expect(runnerOptions(list).map((r) => r.name)).toEqual([docker.name]);
  expect(runnerOptions(list, hostRunner.name).map((r) => r.name)).toEqual([
    docker.name,
    hostRunner.name,
  ]);
});

test("an unreachable runner reads with its status word in the options", async () => {
  const unreachable = { ...hostRunner, status: "unreachable" as const, agents: 0 };
  render(<RunnerField options={[docker, unreachable]} value={docker.name} onChange={() => {}} />);
  await userEvent.click(screen.getByRole("combobox", { name: "Runner" }));
  expect(
    await screen.findByRole("option", { name: /This machine \(Host\) · Unreachable/ }),
  ).toBeInTheDocument();
});
