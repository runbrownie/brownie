import { screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderInRouter } from "@/test/render-in-router";
import { dockerRunner, hostRunner, runnerRow } from "@/test/session-fixtures";
import { RunnerList } from "./runner-list";

const ssh = (name: string, o = {}) =>
  runnerRow(
    { ...dockerRunner, name, label: name },
    { kind: "ssh", isolation: "docker", host: `${name}.lan`, user: "ubuntu", ...o },
  );

test("both this-machine rows are listed first, then SSH rows A to Z", async () => {
  renderInRouter(
    <RunnerList
      runners={[runnerRow(dockerRunner), runnerRow(hostRunner), ssh("alpha"), ssh("zulu")]}
    />,
  );
  const rows = await screen.findAllByRole("link");
  expect(rows.map((r) => r.textContent)).toEqual([
    expect.stringContaining("This machine (Docker)"),
    expect.stringContaining("This machine (Host)"),
    expect.stringContaining("alpha"),
    expect.stringContaining("zulu"),
  ]);
  expect(rows[1]).toHaveTextContent("This machine · Host");
  expect(rows[2]).toHaveTextContent("SSH · Docker · ubuntu@alpha.lan");
  expect(within(rows[0] as HTMLElement).getByText("0 agents")).toBeInTheDocument();
});

test("status is a word with its glyph, never colour alone", async () => {
  renderInRouter(
    <RunnerList
      runners={[
        runnerRow(dockerRunner),
        runnerRow({ ...hostRunner, status: "unavailable" }),
        ssh("down", { status: "unreachable" }),
      ]}
    />,
  );
  const rows = await screen.findAllByRole("link");
  const [ready, unavailable, unreachable] = rows as [HTMLElement, HTMLElement, HTMLElement];
  expect(within(ready).getByText("Ready")).toBeInTheDocument();
  expect(within(ready).getByRole("img", { name: "Ready" })).toBeInTheDocument();
  expect(within(unreachable).getByText("Unreachable")).toBeInTheDocument();
  expect(within(unreachable).getByRole("img", { name: "Unreachable" })).toBeInTheDocument();
  // Unavailable is muted text: the word alone.
  expect(within(unavailable).getByText("Unavailable")).toBeInTheDocument();
});

test("warnings add a count after the status", async () => {
  renderInRouter(
    <RunnerList
      runners={[runnerRow(dockerRunner, { warnings: 2 }), runnerRow(hostRunner, { warnings: 1 })]}
    />,
  );
  const [docker, host] = (await screen.findAllByRole("link")) as [HTMLElement, HTMLElement];
  expect(within(docker).getByText("2 warnings")).toBeInTheDocument();
  expect(within(host).getByText("1 warning")).toBeInTheDocument();
});

test("a failed count and the warnings follow the status", async () => {
  renderInRouter(
    <RunnerList
      runners={[ssh("down", { status: "unreachable", failed: 1, warnings: 2 }), ssh("up")]}
    />,
  );
  const [down, up] = (await screen.findAllByRole("link")) as [HTMLElement, HTMLElement];
  expect(within(down).getByText("Unreachable")).toBeInTheDocument();
  expect(within(down).getByText("1 failed")).toBeInTheDocument();
  expect(within(down).getByText("2 warnings")).toBeInTheDocument();
  expect(up).not.toHaveTextContent("failed");
});

test("a runner that was never connected reads Not connected, not Unavailable", async () => {
  renderInRouter(
    <RunnerList runners={[ssh("new-box", { status: "unavailable", reason: "Not connected" })]} />,
  );
  expect(await screen.findByText("Not connected")).toBeInTheDocument();
  expect(screen.queryByText("Unavailable")).not.toBeInTheDocument();
});
