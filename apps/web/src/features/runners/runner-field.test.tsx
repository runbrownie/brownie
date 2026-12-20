import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { dockerRunner, hostRunner, runnerRow } from "@/test/session-fixtures";
import { RunnerField, runnerOptions } from "./runner-field";

const unavailableHost = runnerRow({ ...hostRunner, status: "unavailable" });
const docker = runnerRow(dockerRunner);

test("an unavailable runner is offered only when the agent already names it", () => {
  const list = [docker, unavailableHost];
  expect(runnerOptions(list).map((r) => r.name)).toEqual([docker.name]);
  expect(runnerOptions(list, hostRunner.name).map((r) => r.name)).toEqual([
    docker.name,
    hostRunner.name,
  ]);
});

test("an unreachable runner reads with its status word in the options", async () => {
  const unreachable = runnerRow({ ...hostRunner, status: "unreachable" });
  render(<RunnerField options={[docker, unreachable]} value={docker.name} onChange={() => {}} />);
  await userEvent.click(screen.getByRole("combobox", { name: "Runner" }));
  expect(
    await screen.findByRole("option", { name: /This machine \(Host\) · Unreachable/ }),
  ).toBeInTheDocument();
});
