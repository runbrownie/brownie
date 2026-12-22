import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, test, vi } from "vitest";
import { dockerRunner, hostRunner, runnerRow } from "@/test/session-fixtures";
import { RunnerSelect, SpawnedRunnerLine } from "./runner-select";

const docker = runnerRow(dockerRunner);
const host = runnerRow(hostRunner);
const gpuBox = runnerRow(
  { ...dockerRunner, name: "gpu-box", label: "gpu-box", status: "unreachable" },
  { kind: "ssh", host: "gpu-box.lan", user: "ubuntu" },
);

function Harness({ onPick = () => {} }: { onPick?: (n: string) => void }) {
  const [value, setValue] = useState<string | undefined>(docker.name);
  return (
    <RunnerSelect
      options={[docker, host, gpuBox]}
      value={value}
      handle="dev"
      onChange={(n) => {
        setValue(n);
        onPick(n);
      }}
    />
  );
}

test("an unreachable runner can be chosen with the won't-start note", async () => {
  const onPick = vi.fn();
  render(<Harness onPick={onPick} />);
  const trigger = screen.getByRole("combobox", { name: "Runner" });
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole("option", { name: /gpu-box · Unreachable/ }));
  expect(onPick).toHaveBeenCalledWith("gpu-box");
  expect(trigger).toHaveTextContent("gpu-box · Unreachable");
  const note = screen.getByText("gpu-box is unreachable. @dev won't start until it's back.");
  expect(trigger).toHaveAccessibleDescription(note.textContent ?? "");
});

test("a profile's unreachable runner says agents made from the profile won't start", async () => {
  render(<RunnerSelect options={[docker, host, gpuBox]} value="gpu-box" onChange={() => {}} />);
  const note = screen.getByText(
    "gpu-box is unreachable. Agents you make from this profile won't start until it's back.",
  );
  expect(screen.getByRole("combobox", { name: "Runner" })).toHaveAccessibleDescription(
    note.textContent ?? "",
  );
});

test("a spawned agent's runner is a read-only line with the spawner note", () => {
  render(<SpawnedRunnerLine label="gpu-box" noteId="field-runner" />);
  expect(screen.queryByRole("combobox")).toBeNull();
  const line = screen.getByText("Runner · gpu-box");
  expect(line).toHaveAccessibleDescription("Runs on its spawner's runner.");
});

test("Host runners carry the Host · full access badge in the list", async () => {
  render(<Harness />);
  await userEvent.click(screen.getByRole("combobox", { name: "Runner" }));
  const hostItem = await screen.findByRole("option", { name: /This machine \(Host\)/ });
  expect(within(hostItem).getByText("Host · full access")).toBeInTheDocument();
  expect(within(hostItem).getByText("This machine · Host")).toBeInTheDocument();
  const dockerItem = screen.getByRole("option", { name: /This machine \(Docker\)/ });
  expect(within(dockerItem).queryByText("Host · full access")).toBeNull();
  expect(within(dockerItem).getByText("This machine · Docker")).toBeInTheDocument();
});

test("a profile's field leads with Team default, naming the default runner", async () => {
  const select = vi.fn();
  const team = { label: "This machine (Docker)", select };
  const { rerender } = render(
    <RunnerSelect
      options={[docker, host]}
      value={undefined}
      onChange={() => {}}
      teamDefault={team}
    />,
  );
  expect(screen.getByRole("combobox", { name: "Runner" })).toHaveTextContent(
    "Team default (This machine (Docker))",
  );
  rerender(
    <RunnerSelect
      options={[docker, host]}
      value={host.name}
      onChange={() => {}}
      teamDefault={team}
    />,
  );
  await userEvent.click(screen.getByRole("combobox", { name: "Runner" }));
  await userEvent.click(await screen.findByRole("option", { name: /Team default/ }));
  expect(select).toHaveBeenCalledOnce();
});

test("a chosen Host runner shows the Host · full access badge in the closed field", () => {
  const { rerender } = render(
    <RunnerSelect options={[docker, host]} value={host.name} onChange={() => {}} />,
  );
  const trigger = screen.getByRole("combobox", { name: "Runner" });
  expect(within(trigger).getByText("Host · full access")).toBeInTheDocument();
  rerender(<RunnerSelect options={[docker, host]} value={docker.name} onChange={() => {}} />);
  expect(within(trigger).queryByText("Host · full access")).toBeNull();
});
