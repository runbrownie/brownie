import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { ProjectsSection } from "./projects-section";

const project = (name: string, hostPath: string) => ({
  name,
  hostPath,
  grantedTo: [],
  archivedGrantedTo: [],
});

let off = () => {};
beforeEach(() => {
  off = installInputModality();
  mockApi({
    "GET /api/projects": () =>
      json({
        projects: [project("acme-api", "/src/acme-api"), project("acme-web", "/src/acme-web")],
      }),
  });
});
afterEach(() => off());

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <ProjectsSection />
    </ScopeHarness>,
  );
}

const section = () => screen.getByRole("region", { name: "Projects" });

test("one This agent group with its count; Add project sits on its row", () => {
  show({ yaml: { runner: "this-machine-docker", projects: ["acme-api"] } });
  const s = section();
  expect(within(s).getByText("This agent · 1")).toBeInTheDocument();
  // The heading carries the name and count; no repeated "Projects" label above the group row.
  expect(within(s).getAllByText("Projects", { selector: ":not(.sr-only)" })).toHaveLength(1);
  expect(within(s).getByText("acme-api")).toBeInTheDocument();
  expect(within(s).queryByText(/From profile/)).toBeNull();
  expect(within(s).getByRole("button", { name: "Add project" })).toBeInTheDocument();
});

test("the multi-pick lists registered projects with their paths; picks write projects in agent.yaml", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.click(screen.getByRole("button", { name: "Add project" }));
  const list = await screen.findByRole("listbox");
  expect(within(list).getByText("/src/acme-web")).toBeInTheDocument();
  await userEvent.click(within(list).getByRole("option", { name: /acme-web/ }));
  await userEvent.click(within(list).getByRole("option", { name: /acme-api/ }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    projects: ["acme-web", "acme-api"],
  });
});

test("removing a project writes the list without it", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", projects: ["acme-api", "acme-web"] }, onYaml });
  await userEvent.click(screen.getByRole("button", { name: "Remove project 1" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    projects: ["acme-web"],
  });
});

test("an issue on a project lands under its row", () => {
  show({
    yaml: { runner: "this-machine-docker", projects: ["acme-api", "gone"] },
    issues: [
      { severity: "error", file: "agent.yaml", path: "projects.1", message: "No project gone." },
    ],
  });
  const row = screen.getByText("gone").closest("li") as HTMLElement;
  expect(within(row).getByText("No project gone.")).toBeInTheDocument();
});

test("removing the last project moves focus to Add project", async () => {
  show({ yaml: { runner: "this-machine-docker", projects: ["acme-api"] } });
  await userEvent.click(screen.getByRole("button", { name: "Remove project 1" }));
  expect(screen.getByRole("button", { name: "Add project" })).toHaveFocus();
});
