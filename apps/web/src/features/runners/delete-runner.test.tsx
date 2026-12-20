import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { runnerDetail } from "@/test/session-fixtures";
import { RunnerPageView } from "./runner-page";

const agent = (handle: string) => ({ ref: `r-${handle}`, handle, displayName: handle });
const used = runnerDetail({
  agents: { total: 3, offset: 0, items: [agent("ada"), agent("bob"), agent("cy")] },
  profiles: ["coder"],
});

test("Delete is held and described while anything uses the runner", async () => {
  const user = userEvent.setup();
  const api = mockApi({ "GET /api/runners/gpu-box?": () => json(used) });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const del = await screen.findByRole("button", { name: "Delete…" });
  expect(del).toHaveAttribute("aria-disabled", "true");
  expect(del).toHaveAccessibleDescription(
    /^3 agents and 1 profile use gpu-box\. Change their runner first\./,
  );
  const reason = document.getElementById(del.getAttribute("aria-describedby") ?? "") as HTMLElement;
  expect(within(reason).getByRole("link", { name: "coder" })).toHaveAttribute(
    "href",
    "/profiles/coder",
  );
  expect(within(reason).getByRole("link", { name: "@ada" })).toHaveAttribute(
    "href",
    "/agents/r-ada/chat",
  );

  // Held, not disabled: it keeps focus and opens nothing.
  await user.click(del);
  expect(del).toHaveFocus();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(api.calls.some((c) => c.method === "DELETE")).toBe(false);
});

test("an unused runner is deleted after its confirm", async () => {
  const user = userEvent.setup();
  const api = mockApi({
    "GET /api/runners/gpu-box?": () => json(runnerDetail()),
    "DELETE /api/runners/gpu-box": () => json(null, 204),
    "GET /api/runners": () => json({ runners: [], defaultRunner: "this-machine-docker" }),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete gpu-box?" });
  expect(dialog).toHaveTextContent(
    "Its SSH key is deleted. Remove the key from ~/.ssh/authorized_keys on gpu-box.",
  );
  await user.click(within(dialog).getByRole("button", { name: "Delete gpu-box" }));
  await waitFor(() =>
    expect(api.calls.some((c) => c.method === "DELETE" && c.url === "/api/runners/gpu-box")).toBe(
      true,
    ),
  );
});

test("a delete refused because something now uses the runner holds Delete with the list", async () => {
  const user = userEvent.setup();
  let detail = runnerDetail();
  mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "DELETE /api/runners/gpu-box": () => {
      detail = runnerDetail({ kits: ["gpu"] });
      return json(
        {
          error: {
            code: "runner_in_use",
            message: "This runner is still used by agents, profiles or kits.",
            agents: [],
            profiles: [],
            kits: ["gpu"],
          },
        },
        409,
      );
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete gpu-box" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  const del = screen.getByRole("button", { name: "Delete…" });
  await waitFor(() => expect(del).toHaveAttribute("aria-disabled", "true"));
  expect(del).toHaveAccessibleDescription(/^1 kit uses gpu-box\. Change its runner first\./);
  // The page says it in its own words, never the server's.
  expect(
    screen.queryByText("This runner is still used by agents, profiles or kits."),
  ).not.toBeInTheDocument();
});

test("hidden Chiefs of Staff count among the agents holding Delete, listed by owner label", async () => {
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          agents: { total: 1, offset: 0, items: [agent("ada")] },
          chiefsOfStaff: ["Or's Chief of Staff"],
          profiles: ["coder"],
          kits: ["gpu"],
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const del = await screen.findByRole("button", { name: "Delete…" });
  expect(del).toHaveAccessibleDescription(
    /^2 agents, 1 profile and 1 kit use gpu-box\. Change their runner first\. Agents @ada, Or's Chief of Staff · Profile coder · Kit gpu$/,
  );
});

test("a delete refused for a hidden Chief of Staff holds Delete with it counted", async () => {
  const user = userEvent.setup();
  let detail = runnerDetail();
  mockApi({
    "GET /api/runners/gpu-box?": () => json(detail),
    "DELETE /api/runners/gpu-box": () => {
      detail = runnerDetail({ chiefsOfStaff: ["Or's Chief of Staff"] });
      return json(
        {
          error: {
            code: "runner_in_use",
            message: "x",
            agents: [],
            chiefsOfStaff: ["Or's Chief of Staff"],
            profiles: [],
            kits: [],
          },
        },
        409,
      );
    },
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  await user.click(await screen.findByRole("button", { name: "Delete…" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Delete gpu-box" }));
  const del = screen.getByRole("button", { name: "Delete…" });
  await waitFor(() =>
    expect(del).toHaveAccessibleDescription(
      /^1 agent uses gpu-box\. Change its runner first\. Agent Or's Chief of Staff$/,
    ),
  );
});

test("the held Delete lists what names the runner, plural per kind, each name linked but a Chief of Staff", async () => {
  mockApi({
    "GET /api/runners/gpu-box?": () =>
      json(
        runnerDetail({
          agents: { total: 2, offset: 0, items: [agent("atlas"), agent("orion")] },
          chiefsOfStaff: ["Or's Chief of Staff"],
          profiles: ["researcher", "coder"],
          kits: ["acme"],
        }),
      ),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const del = await screen.findByRole("button", { name: "Delete…" });
  expect(del).toHaveAccessibleDescription(
    /Agents @atlas, @orion, Or's Chief of Staff · Profiles researcher, coder · Kit acme$/,
  );
  const reason = document.getElementById(del.getAttribute("aria-describedby") ?? "") as HTMLElement;
  expect(within(reason).getByRole("link", { name: "@orion" })).toHaveAttribute(
    "href",
    "/agents/r-orion/chat",
  );
  expect(within(reason).getByRole("link", { name: "coder" })).toHaveAttribute(
    "href",
    "/profiles/coder",
  );
  expect(within(reason).getByRole("link", { name: "acme" })).toHaveAttribute("href", "/kits/acme");
  expect(within(reason).queryByRole("link", { name: /Chief of Staff/ })).not.toBeInTheDocument();
});

test("two kits read as Kits", async () => {
  mockApi({
    "GET /api/runners/gpu-box?": () => json(runnerDetail({ kits: ["a", "b"] })),
  });
  renderInRouter(<RunnerPageView name="gpu-box" />);
  const del = await screen.findByRole("button", { name: "Delete…" });
  expect(del).toHaveAccessibleDescription(/Kits a, b$/);
});
