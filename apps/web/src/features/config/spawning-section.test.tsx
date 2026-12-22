import { QueryClient } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { notify } from "@/components/ui/toaster";

vi.mock("@/components/ui/toaster", async (orig) => ({
  ...(await orig<typeof import("@/components/ui/toaster")>()),
  notify: vi.fn(),
}));

import { installInputModality } from "@/lib/input-modality";
import { credential, harnessesBothBody } from "@/test/agent-screens-fixtures";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { renderInRouter } from "@/test/render-in-router";
import { dockerRunner, hostRunner } from "@/test/session-fixtures";
import { SpawningSection } from "./spawning-section";

const profile = (name: string, description: string, errors = 0, secretEnvNames: string[] = []) => ({
  name,
  displayName: name,
  description,
  errors,
  warnings: 0,
  spawnableBy: 0,
  secretEnvNames,
});

let off = () => {};
beforeEach(() => {
  off = installInputModality();
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/p",
        profiles: [
          profile("designer", "Reviews UI against DESIGN.md.", 0, ["FIGMA_TOKEN", "bad-name"]),
          profile("dev", "Implements tasks."),
          profile("bot", "Uses lowercase names.", 0, ["gh_token", "x-y"]),
          profile("broken", "Has errors.", 2),
        ],
      }),
  });
});
afterEach(() => off());

function show(props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...draft } = props;
  return render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} readOnly={readOnly} {...draft}>
      <SpawningSection />
    </ScopeHarness>,
  );
}

const section = () => screen.getByRole("region", { name: "Spawning" });

test("empty reads Off, with the ghost Allow profiles…", async () => {
  show();
  expect(within(section()).getByText("Off")).toBeInTheDocument();
  expect(within(section()).getByRole("button", { name: "Allow profiles…" })).toBeInTheDocument();
});

test("picking designer writes may_spawn: [designer]; the picker lists valid profiles with their descriptions", async () => {
  const onYaml = vi.fn();
  show({ onYaml });
  await userEvent.click(screen.getByRole("button", { name: "Allow profiles…" }));
  const list = await screen.findByRole("listbox");
  expect(within(list).getByText("Reviews UI against DESIGN.md.")).toBeInTheDocument();
  // A profile with errors can't be spawned: it is not offered.
  expect(within(list).queryByText("broken")).toBeNull();
  await userEvent.click(within(list).getByRole("option", { name: /designer/ }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    may_spawn: ["designer"],
  });
  await userEvent.keyboard("{Escape}");
  expect(within(section()).queryByText("Off")).toBeNull();
  expect(within(section()).getByText("designer")).toBeInTheDocument();
  // The button now adds another; no consent note yet (secrets on spawn land with PR 3).
  expect(within(section()).getByRole("button", { name: "Add profile" })).toBeInTheDocument();
  expect(within(section()).queryByText(/Spawned agents get/)).toBeNull();
});

test("a missing or invalid profile stays as a red row and is never removed by itself", async () => {
  const onYaml = vi.fn();
  show({ yaml: { runner: "this-machine-docker", may_spawn: ["dev", "gone", "broken"] }, onYaml });
  expect(await within(section()).findByText("Profile gone is missing")).toBeInTheDocument();
  expect(within(section()).getByText("Profile broken is missing")).toBeInTheDocument();
  expect(within(section()).getByText("Implements tasks.")).toBeInTheDocument();
  expect(onYaml).not.toHaveBeenCalled();
  await userEvent.click(within(section()).getByRole("button", { name: "Remove profile 2" }));
  expect(onYaml).toHaveBeenLastCalledWith({
    runner: "this-machine-docker",
    may_spawn: ["dev", "broken"],
  });
});

test("read-only: the list's rows are text: no picker, no input and no remove", () => {
  show({ yaml: { runner: "this-machine-docker", may_spawn: ["dev"] }, readOnly: true });
  expect(within(section()).queryByRole("button")).toBeNull();
  expect(within(section()).queryByRole("textbox")).toBeNull();
  expect(within(section()).queryByRole("combobox")).toBeNull();
  expect(within(section()).getByText("dev")).toBeInTheDocument();
});

test("a failed background refetch keeps the red missing rows", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  show({ yaml: { runner: "this-machine-docker", may_spawn: ["gone"] }, client });
  expect(await within(section()).findByText("Profile gone is missing")).toBeInTheDocument();
  mockApi({ "GET /api/profiles": () => json({ error: { code: "x", message: "x" } }, 500) });
  await client.refetchQueries({ queryKey: ["profiles"] });
  expect(within(section()).getByText("Profile gone is missing")).toBeInTheDocument();
});

test("picking a profile with secrets shows the consent note in the picker footer; one without shows none", async () => {
  show();
  await userEvent.click(screen.getByRole("button", { name: "Allow profiles…" }));
  const list = await screen.findByRole("listbox");
  await userEvent.click(within(list).getByRole("option", { name: /dev/ }));
  expect(screen.queryByText(/Spawned agents get/)).toBeNull();
  await userEvent.click(within(list).getByRole("option", { name: /designer/ }));
  // A name that isn't a strict env name is counted, never echoed: the grant is never under-reported.
  expect(
    await screen.findByText("Spawned agents get designer's secrets: FIGMA_TOKEN and 1 more."),
  ).toBeInTheDocument();
  await userEvent.click(within(list).getByRole("option", { name: /bot/ }));
  expect(
    await screen.findByText("Spawned agents get bot's secrets: 2 entries."),
  ).toBeInTheDocument();
  expect(screen.queryByText(/bad-name|gh_token|x-y/)).toBeNull();
});

test("the consent note names a profile's kit secrets: designer's kit design maps FIGMA_TOKEN", async () => {
  // The server folds the kits' maps into secretEnvNames (a profile's kits: never lists default); the note shows them as given.
  mockApi({
    "GET /api/profiles": () =>
      json({
        dir: "/p",
        profiles: [profile("designer", "Designs.", 0, ["FIGMA_TOKEN"])],
      }),
  });
  show();
  await userEvent.click(screen.getByRole("button", { name: "Allow profiles…" }));
  const list = await screen.findByRole("listbox");
  await userEvent.click(within(list).getByRole("option", { name: /designer/ }));
  expect(
    await screen.findByText("Spawned agents get designer's secrets: FIGMA_TOKEN."),
  ).toBeInTheDocument();
});

// --- Harness-pluggable spawning (spec §17.1a, §17.3, §17.6) ---

const HP = (name: string, over: Record<string, unknown> = {}) => ({
  ...profile(name, `${name} role.`),
  harness: "claude",
  runner: dockerRunner,
  ...over,
});
const world = (profiles: unknown[], credentials: unknown[] = []) =>
  mockApi({
    "GET /api/profiles": () => json({ dir: "/p", profiles }),
    "GET /api/harnesses": () => json(harnessesBothBody),
    "GET /api/credentials": () => json({ credentials }),
    "GET /api/settings/team": () => json({}),
  });
const cred = (name: string, harness: "claude" | "codex") => credential(name, "api_key", harness);
function showRouted(
  yaml: Record<string, unknown> = { runner: "this-machine-docker" },
  props: HarnessProps = {},
) {
  return renderInRouter(
    <ScopeHarness yaml={yaml} {...props}>
      <SpawningSection />
    </ScopeHarness>,
  );
}
const openPicker = async () => {
  await userEvent.click(await screen.findByRole("button", { name: /^(Allow|Add) profile/ }));
  return screen.findByRole("listbox");
};

test("each option's second line names the harness", async () => {
  world(
    [HP("designer", { description: "Reviews UI", harness: "codex", credential: "team-key" })],
    [cred("team-key", "codex")],
  );
  showRouted();
  const list = await openPicker();
  expect(within(list).getByText(/Reviews UI/).parentElement).toHaveTextContent(
    "Reviews UI · Codex",
  );
});

test("a profile the spawn check would refuse carries the human refusal on its option, which stays selectable", async () => {
  world([HP("designer-codex", { harness: "codex" })]);
  const onYaml = vi.fn();
  showRouted({ runner: "this-machine-docker", harness: "claude" }, { onYaml });
  const list = await openPicker();
  const option = within(list).getByRole("option", { name: /designer-codex/ });
  const note = within(option).getByText(
    "Profile designer-codex has no credential yet. Set one on the profile before this agent can spawn it.",
  );
  expect(option).toHaveAttribute("aria-describedby", note.closest("[id]")?.id);
  expect(within(option).getByRole("img", { name: "Warning" })).toBeInTheDocument();
  // A link inside a cmdk option is invalid ARIA: the option carries the words alone.
  expect(within(option).queryByRole("link")).toBeNull();
  await userEvent.click(option);
  expect(onYaml).toHaveBeenLastCalledWith(
    expect.objectContaining({ may_spawn: ["designer-codex"] }),
  );
  expect(notify).not.toHaveBeenCalled();
});

test("a same-harness spawner needs no profile credential: no refusal", async () => {
  world([HP("designer-codex", { harness: "codex" })]);
  showRouted({ runner: "this-machine-docker", harness: "codex" });
  const list = await openPicker();
  expect(within(list).queryByText(/has no credential yet/)).toBeNull();
});

test("a non-refusing option has no aria-describedby", async () => {
  world([HP("plain")]);
  showRouted({ runner: "this-machine-docker", harness: "claude" });
  const list = await openPicker();
  expect(within(list).getByRole("option", { name: /plain/ })).not.toHaveAttribute(
    "aria-describedby",
  );
});

test("a spawner whose agent.yaml has no or an invalid harness renders no refusal and does not crash", async () => {
  world([HP("designer-codex", { harness: "codex" })]);
  showRouted({ runner: "this-machine-docker" });
  let list = await openPicker();
  expect(within(list).getByRole("option", { name: /designer-codex/ })).toBeInTheDocument();
  expect(within(list).queryByText(/has no credential yet/)).toBeNull();
  await userEvent.keyboard("{Escape}");
  cleanup();
  world([HP("designer-codex", { harness: "codex" })]);
  showRouted({ runner: "this-machine-docker", harness: "bogus" });
  list = await openPicker();
  expect(within(list).getByRole("option", { name: /designer-codex/ })).toBeInTheDocument();
  expect(within(list).queryByText(/has no credential yet/)).toBeNull();
});

test("the refusal is repeated on the saved list row", async () => {
  world([HP("designer-codex", { harness: "codex" })]);
  showRouted({ runner: "this-machine-docker", harness: "claude", may_spawn: ["designer-codex"] });
  const row = await screen.findByText(/has no credential yet/);
  expect(row.closest("li")).toHaveTextContent("designer-codex");
  // The keyboard-reachable "Set a credential" link lives on the saved row only.
  expect(
    within(row.closest("li") as HTMLElement).getByRole("link", { name: "Set a credential" }),
  ).toHaveAttribute("href", "/profiles/designer-codex");
});

test("the saved row says which credential a profile's agents use", async () => {
  world(
    [HP("designer", { harness: "codex", credential: "team-key" }), HP("plain")],
    [cred("team-key", "codex")],
  );
  showRouted({
    runner: "this-machine-docker",
    harness: "claude",
    may_spawn: ["designer", "plain"],
  });
  const row = await screen.findByText("They use credential team-key.");
  expect(row.closest("li")).toHaveTextContent("designer");
  expect(screen.getAllByText(/They use credential/)).toHaveLength(1);
});

test("the footer note follows the highlighted option, and falls back to the last pick after a pick", async () => {
  world([
    HP("alpha", { secretEnvNames: ["A_TOKEN"] }),
    HP("beta", { secretEnvNames: ["B_TOKEN"] }),
    HP("gamma"),
  ]);
  showRouted();
  const list = await openPicker();
  await userEvent.hover(within(list).getByRole("option", { name: /beta/ }));
  expect(await screen.findByText(/beta's secrets: B_TOKEN/)).toBeInTheDocument();
  expect(screen.queryByText(/alpha's secrets/)).toBeNull();
  await userEvent.hover(within(list).getByRole("option", { name: /alpha/ }));
  expect(await screen.findByText(/alpha's secrets: A_TOKEN/)).toBeInTheDocument();
  expect(screen.queryByText(/beta's secrets/)).toBeNull();
  // The arrow keys move the highlight too.
  await userEvent.keyboard("{ArrowDown}");
  expect(await screen.findByText(/beta's secrets: B_TOKEN/)).toBeInTheDocument();
  // A pick clears the highlight: the note reads the pick's until the highlight moves again.
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText(/beta's secrets: B_TOKEN/)).toBeInTheDocument();
  await userEvent.hover(within(list).getByRole("option", { name: /alpha/ }));
  expect(await screen.findByText(/alpha's secrets: A_TOKEN/)).toBeInTheDocument();
});

test("a picked profile stays in the list, disabled and marked Added, until the popover closes", async () => {
  world([HP("alpha"), HP("beta")]);
  showRouted();
  const list = await openPicker();
  await userEvent.click(within(list).getByRole("option", { name: /alpha/ }));
  const alpha = within(list).getByRole("option", { name: /alpha/ });
  expect(alpha).toHaveAttribute("aria-disabled", "true");
  expect(within(alpha).getByText("Added")).toBeInTheDocument();
  expect(within(list).getAllByRole("option")).toHaveLength(2);
  await userEvent.keyboard("{Escape}");
  // The next opening leaves it out.
  const again = await openPicker();
  expect(within(again).queryByRole("option", { name: /alpha/ })).toBeNull();
});

test("a description's trailing full stop is dropped before the harness", async () => {
  world([HP("helper", { description: "Helper on the host.", harness: "codex" })]);
  showRouted();
  const list = await openPicker();
  const option = within(list).getByRole("option", { name: /helper/ });
  expect(option).toHaveTextContent("Helper on the host · Codex");
  expect(option).not.toHaveTextContent("host. ·");
});

test("picking a Codex profile shows the composed consent note in the footer", async () => {
  world(
    [HP("designer", { harness: "codex", credential: "team-key", secretEnvNames: ["FIGMA_TOKEN"] })],
    [cred("team-key", "codex")],
  );
  showRouted();
  const list = await openPicker();
  await userEvent.click(within(list).getByRole("option", { name: /designer/ }));
  expect(
    await screen.findByText(
      "Spawned agents get designer's secrets: FIGMA_TOKEN. They use credential team-key. They run on Codex, with no approval prompts. Its limits are its container and the profile's forbidden commands.",
    ),
  ).toBeInTheDocument();
});

test("a Codex profile on a Host runner: the persistent badge on its option and the local consent note", async () => {
  world(
    [
      HP("local-dev", { harness: "codex", runner: hostRunner, credential: "team-key" }),
      HP("plain"),
    ],
    [cred("team-key", "codex")],
  );
  showRouted();
  const list = await openPicker();
  const option = within(list).getByRole("option", { name: /local-dev/ });
  expect(await within(option).findByText("Host · full access")).toBeInTheDocument();
  expect(within(option).getByRole("img", { name: "Warning" })).toBeInTheDocument();
  expect(
    within(within(list).getByRole("option", { name: /plain/ })).queryByText("Host · full access"),
  ).toBeNull();
  await userEvent.click(option);
  expect(
    await screen.findByText(
      /They run on Codex directly on this machine, with full access and no approval prompts\./,
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Its limits are its container/)).toBeNull();
});

test("when the option is refused too, the refusal comes before the consent note in the footer", async () => {
  world([HP("designer-codex", { harness: "codex", secretEnvNames: ["FIGMA_TOKEN"] })]);
  showRouted({ runner: "this-machine-docker", harness: "claude" });
  const list = await openPicker();
  await userEvent.click(within(list).getByRole("option", { name: /designer-codex/ }));
  const footer = (await screen.findByText(/Spawned agents get/)).parentElement as HTMLElement;
  const text = footer.textContent ?? "";
  expect(text.indexOf("has no credential yet")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("has no credential yet")).toBeLessThan(text.indexOf("Spawned agents get"));
});

test("a profile whose named credential no longer exists reads as missing, never spawnable", async () => {
  world([HP("designer", { harness: "codex", credential: "gone" })], [cred("other", "codex")]);
  showRouted({ runner: "this-machine-docker", harness: "claude", may_spawn: ["designer"] });
  expect(await screen.findByText("Profile designer is missing")).toBeInTheDocument();
});
