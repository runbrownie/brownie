import type { CapabilityView, SecretSummary } from "@brownie/shared";
import { QueryClient } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resetSheets } from "@/features/sheets/sheet-store";
import { installInputModality } from "@/lib/input-modality";
import { libraryQueryOptions } from "@/lib/library";
import { type HarnessProps, ScopeHarness } from "@/test/config-harness";
import { json, mockApi } from "@/test/mock-api";
import { alice } from "@/test/render-app";
import { renderInRouter } from "@/test/render-in-router";
import { EnvironmentSection } from "./environment-section";
import { KitsSection } from "./kits-section";
import { McpSection } from "./mcp-section";
import { CAPABILITY_COPY } from "./messages";
import { SkillsSection } from "./skills-section";

type Src = CapabilityView["env"][number]["source"];
const DEFAULT = { name: "default", source: { kind: "default" as const } };
const kitRef = (name: string) => ({ name, source: { kind: "kit" as const, name } });
const kit = (name: string): Src => ({ kind: "kit", name });
const own: Src = { kind: "own" };
const dflt: Src = { kind: "default" };
const secret = (key: string, displayName: string | null) => ({
  kind: "secret" as const,
  key,
  displayName,
});
const literal = (value: string) => ({ kind: "literal" as const, value });

const view = (v: Partial<CapabilityView>): CapabilityView => ({
  kits: [DEFAULT, kitRef("github"), kitRef("acme")],
  env: [],
  mcpServers: [],
  skills: [],
  ...v,
});

/** done-when 2: github then acme both map GH_TOKEN; acme (later) wins. */
const GH_VIEW = view({
  env: [
    {
      key: "LOG_LEVEL",
      value: literal("info"),
      source: dflt,
      overridden: [],
    },
    {
      key: "GH_TOKEN",
      value: secret("acme-bot-token", "Acme bot"),
      source: kit("acme"),
      overridden: [{ source: kit("github"), value: secret("personal-token", "Personal") }],
    },
  ],
});

const summary = (key: string, displayName: string): SecretSummary => ({
  key,
  displayName,
  updatedAt: "2026-11-01T00:00:00Z",
  usedBy: { kits: [], profiles: [], agents: [] },
});

let off = () => {};
beforeEach(() => {
  off = installInputModality();
  resetSheets();
  mockApi({
    "GET /api/secrets": () =>
      json({ secrets: [summary("acme-bot-token", "Acme bot"), summary("npm-token", "NPM")] }),
    "GET /api/me": () => json(alice.user),
  });
});
afterEach(() => off());

/**
 * A saved draft lists the view's kits in agent.yaml's `kits:`, so a test's yaml gets them unless it sets its own; the
 * `onYaml` it hears leaves them out while they are unchanged, so assertions read the keys under test.
 */
function show(section: React.ReactNode, props: HarnessProps & { readOnly?: boolean } = {}) {
  const { readOnly, ...given } = props;
  const draft = { ...given };
  const saved = given.capabilities?.kits.flatMap((k) => (k.source.kind === "kit" ? [k.name] : []));
  if (saved && !(given.yaml && "kits" in given.yaml)) {
    draft.yaml = { kits: saved, ...given.yaml };
    const hear = given.onYaml;
    if (hear)
      draft.onYaml = (v) => {
        if (v && JSON.stringify(v.kits) === JSON.stringify(saved)) {
          const { kits: _kits, ...rest } = v;
          hear(rest);
        } else hear(v);
      };
  }
  return renderInRouter(
    <ScopeHarness readOnly={readOnly} {...draft}>
      {section}
    </ScopeHarness>,
  );
}

const group = (name: RegExp) => screen.findByRole("list", { name });
const fromKits = () => group(/^From kits · \d+$/);
const kitRow = async (key: string) =>
  (await fromKits()).querySelector<HTMLElement>(`[data-kit-row="${key}"]`) as HTMLElement;

describe("Environment and secrets: two groups", () => {
  test("done-when 2: GH_TOKEN from kit acme over kit github reads `kit acme · overrides kit github`; the disclosure lists kit github's secret", async () => {
    const user = userEvent.setup();
    show(<EnvironmentSection />, { capabilities: GH_VIEW });
    expect(await screen.findByRole("list", { name: "From kits · 2" })).toBeInTheDocument();
    const row = await kitRow("GH_TOKEN");
    // Line 1: the key in mono, then the secret's display name and its key in mono, muted.
    expect(within(row).getByText("Acme bot")).toBeInTheDocument();
    expect(within(row).getByText("acme-bot-token")).toBeInTheDocument();
    // Line 2: the source, its kit name a mono link to the kit editor's row.
    const line2 = row.querySelector("[data-source-line]") as HTMLElement;
    expect(line2).toHaveTextContent(/^kit acme · overrides kit github$/);
    const link = within(line2).getByRole("link", { name: "acme" });
    expect(link).toHaveAttribute("href", "/kits/acme?env=GH_TOKEN");
    // The disclosure: one button, its accessible name the whole sentence, closed at first.
    const disclosure = within(row).getByRole("button", {
      name: "GH_TOKEN, from kit acme, overrides kit github",
    });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(within(row).queryByText(/personal-token/)).toBeNull();
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    const lines = within(row).getAllByRole("listitem");
    expect(lines.map((l) => l.textContent)).toEqual(["kit github · secret personal-token"]);
    // Collisions are information, not a warning: no alert, no crimson anywhere on the row.
    expect(within(row).queryByRole("alert")).toBeNull();
    expect(row.querySelector('[class*="text-destructive"], [class*="text-warning"]')).toBeNull();
    // The default kit's literal: `default kit`, no link, no disclosure.
    const log = await kitRow("LOG_LEVEL");
    expect(log.querySelector("[data-source-line]")).toHaveTextContent(/^default kit$/);
    expect(within(log).queryByRole("button", { name: /overrides/ })).toBeNull();
    expect(within(log).getByText("info")).toBeInTheDocument();
  });

  test("Review Focus 2: an own literal over a kit's secret mapping says `was a secret`", async () => {
    const user = userEvent.setup();
    show(<EnvironmentSection />, {
      yaml: { env: { GH_TOKEN: "x" } },
      capabilities: view({
        env: [
          {
            key: "GH_TOKEN",
            value: literal("x"),
            source: own,
            overridden: [{ source: kit("github"), value: secret("personal-token", "Personal") }],
          },
        ],
      }),
    });
    const ownRow = (await screen.findByRole("list", { name: "This agent · 1" })).querySelector(
      '[data-env-row="GH_TOKEN"]',
    ) as HTMLElement;
    expect(ownRow.querySelector("[data-source-line]")).toHaveTextContent(
      /^this agent · overrides kit github$/,
    );
    await user.click(
      within(ownRow).getByRole("button", {
        name: "GH_TOKEN, from this agent, overrides kit github",
      }),
    );
    expect(within(ownRow).getByRole("listitem")).toHaveTextContent(
      "kit github · secret personal-token · was a secret",
    );
    // The kit's mapping isn't listed again as its own row.
    expect(screen.queryByRole("list", { name: /^From kits/ })).toBeNull();
  });

  test("an own row added in the draft over a kit value: the kit row leaves From kits and the own row carries the disclosure", async () => {
    show(<EnvironmentSection />, {
      yaml: { secrets: { GH_TOKEN: "npm-token" } },
      capabilities: GH_VIEW,
    });
    expect(await screen.findByRole("list", { name: "From kits · 1" })).toBeInTheDocument();
    const ownRow = (await screen.findByRole("list", { name: "This agent · 1" })).querySelector(
      '[data-env-row="GH_TOKEN"]',
    ) as HTMLElement;
    expect(
      within(ownRow).getByRole("button", {
        name: "GH_TOKEN, from this agent, overrides 2 kits",
      }),
    ).toHaveTextContent("overrides 2 kits");
  });

  test("the section label carries the totals once", async () => {
    show(<EnvironmentSection />, {
      yaml: { env: { A: "1" } },
      capabilities: GH_VIEW,
    });
    const region = await screen.findByRole("region", { name: "Environment and secrets" });
    expect(within(region).getByText("· 3 · 1 overridden")).toBeInTheDocument();
  });

  test("From kits is collapsed past 8 with Show all, in layer order then by name", async () => {
    const user = userEvent.setup();
    const env = [
      ...["K9", "K8"].map((key) => ({
        key,
        value: literal("a"),
        source: kit("acme"),
        overridden: [],
      })),
      ...["K1", "K2", "K3", "K4", "K5", "K6", "K7", "K0"].map((key) => ({
        key,
        value: literal("d"),
        source: dflt,
        overridden: [],
      })),
    ];
    show(<EnvironmentSection />, { capabilities: view({ env }) });
    const list = await screen.findByRole("list", { name: "From kits · 10" });
    const keys = () =>
      [...list.querySelectorAll("[data-kit-row]")].map((r) => r.getAttribute("data-kit-row"));
    expect(keys()).toEqual(["K0", "K1", "K2", "K3", "K4", "K5", "K6", "K7"]);
    await user.click(screen.getByRole("button", { name: "Show all" }));
    expect(keys()).toEqual(["K0", "K1", "K2", "K3", "K4", "K5", "K6", "K7", "K8", "K9"]);
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  test("Override in this agent adds a prefilled own row; Edit kit links to the kit editor's row", async () => {
    const user = userEvent.setup();
    const yamls: unknown[] = [];
    show(<EnvironmentSection />, { capabilities: GH_VIEW, onYaml: (v) => yamls.push(v) });
    await user.click(await screen.findByRole("button", { name: "Actions for GH_TOKEN" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual(["Override in this agent", "Edit kit"]);
    expect(within(menu).getByRole("menuitem", { name: "Edit kit" })).toHaveAttribute(
      "href",
      "/kits/acme?env=GH_TOKEN",
    );
    await user.click(within(menu).getByRole("menuitem", { name: "Override in this agent" }));
    expect(yamls.at(-1)).toEqual({ secrets: { GH_TOKEN: "acme-bot-token" } });
    const ownList = await screen.findByRole("list", { name: "This agent · 1" });
    const ownRow = ownList.querySelector('[data-env-row="GH_TOKEN"]') as HTMLElement;
    expect(ownRow).toHaveFocus();
    expect(ownRow.querySelector("[data-source-line]")).toHaveTextContent(
      /^this agent · overrides 2 kits$/,
    );
    expect(screen.getByRole("list", { name: "From kits · 1" })).toBeInTheDocument();
    // A literal is prefilled with its value.
    await user.click(screen.getByRole("button", { name: "Actions for LOG_LEVEL" }));
    await user.click(await screen.findByRole("menuitem", { name: "Override in this agent" }));
    expect(yamls.at(-1)).toEqual({
      secrets: { GH_TOKEN: "acme-bot-token" },
      env: { LOG_LEVEL: "info" },
    });
    expect(screen.getByRole("textbox", { name: "Value of LOG_LEVEL" })).toHaveValue("info");
    expect(screen.queryByRole("list", { name: /^From kits/ })).toBeNull();
  });

  test("a read-only form keeps Edit kit and drops Override in this agent", async () => {
    const user = userEvent.setup();
    show(<EnvironmentSection />, { capabilities: GH_VIEW, readOnly: true });
    await user.click(await screen.findByRole("button", { name: "Actions for GH_TOKEN" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent),
    ).toEqual(["Edit kit"]);
  });

  test("the add rows note `Overrides kit github.` (muted, not an error) when the name is set upstream", async () => {
    const user = userEvent.setup();
    show(<EnvironmentSection />, { capabilities: GH_VIEW });
    await user.type(await screen.findByRole("textbox", { name: "Env name" }), "GH_TOKEN");
    // Both kits set it: an own value overrides the two.
    expect(await screen.findByText("Overrides 2 kits.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Env name" })).not.toHaveAttribute("aria-invalid");
    await user.type(screen.getByRole("textbox", { name: "Add variable name" }), "LOG_LEVEL");
    expect(await screen.findByText("Overrides default kit.")).toBeInTheDocument();
  });

  test("a kit's secret the vault lacks is the crimson missing row", async () => {
    show(<EnvironmentSection />, {
      capabilities: view({
        env: [
          {
            key: "SENTRY_DSN",
            value: secret("sentry-dsn", null),
            source: dflt,
            overridden: [],
            missing: "secret",
          },
        ],
      }),
    });
    const row = await kitRow("SENTRY_DSN");
    expect(
      within(row)
        .getByText(/^Secret for SENTRY_DSN isn't set/)
        .closest("span"),
    ).toBeInTheDocument();
  });

  test("without a view (the kit editor) there's one group and no source lines", async () => {
    show(<EnvironmentSection />, { yaml: { env: { A: "1" } } });
    expect(await screen.findByRole("list", { name: "This agent · 1" })).toBeInTheDocument();
    expect(screen.queryByText(/From kits/)).toBeNull();
    expect(document.querySelector("[data-source-line]")).toBeNull();
  });
});

describe("From kits follows the draft's kit order", () => {
  const ghLine = async () =>
    (await kitRow("GH_TOKEN")).querySelector("[data-source-line]") as HTMLElement;

  test("after moving acme above github in the draft, GH_TOKEN reads `kit github · overrides kit acme`", async () => {
    const user = userEvent.setup();
    show(<EnvironmentSection />, { yaml: { kits: ["acme", "github"] }, capabilities: GH_VIEW });
    const line = await ghLine();
    expect(line).toHaveTextContent(/^kit github · overrides kit acme$/);
    expect(within(line).getByRole("link", { name: "github" })).toHaveAttribute(
      "href",
      "/kits/github?env=GH_TOKEN",
    );
    const row = await kitRow("GH_TOKEN");
    expect(within(row).getByText("Personal")).toBeInTheDocument();
    await user.click(
      within(row).getByRole("button", { name: "GH_TOKEN, from kit github, overrides kit acme" }),
    );
    expect(
      within(row)
        .getAllByRole("listitem")
        .map((l) => l.textContent),
    ).toEqual(["kit acme · secret acme-bot-token"]);
    expect(screen.queryByText(CAPABILITY_COPY.addedKitsPending)).toBeNull();
  });

  test("after removing acme in the draft, kit github wins GH_TOKEN with no overrides; the totals follow", async () => {
    show(<EnvironmentSection />, { yaml: { kits: ["github"] }, capabilities: GH_VIEW });
    expect(await ghLine()).toHaveTextContent(/^kit github$/);
    expect(
      within(await kitRow("GH_TOKEN")).queryByRole("button", { name: /overrides/ }),
    ).toBeNull();
    const region = screen.getByRole("region", { name: "Environment and secrets" });
    expect(within(region).getByText("· 2")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "From kits · 2" })).toBeInTheDocument();
  });

  test("with every kit removed only the default kit's keys stay", async () => {
    show(<EnvironmentSection />, { yaml: { kits: [] }, capabilities: GH_VIEW });
    const list = await screen.findByRole("list", { name: "From kits · 1" });
    expect(list.querySelector('[data-kit-row="LOG_LEVEL"]')).not.toBeNull();
    expect(list.querySelector('[data-kit-row="GH_TOKEN"]')).toBeNull();
  });

  test("an own value's disclosure lists the kits in the draft's order", async () => {
    show(<EnvironmentSection />, {
      yaml: { kits: ["acme", "github"], env: { GH_TOKEN: "x" } },
      capabilities: GH_VIEW,
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "GH_TOKEN, from this agent, overrides 2 kits" }),
    );
    expect(
      screen
        .getAllByRole("listitem")
        .map((l) => l.textContent)
        .filter((t) => t?.startsWith("kit ")),
    ).toEqual([
      "kit acme · secret acme-bot-token · was a secret",
      "kit github · secret personal-token · was a secret",
    ]);
  });

  test("a kit added since the last save: a muted note says its values show after a save", async () => {
    show(<EnvironmentSection />, {
      yaml: { kits: ["github", "acme", "sentry"] },
      capabilities: GH_VIEW,
    });
    expect(await screen.findByText(CAPABILITY_COPY.addedKitsPending)).toBeInTheDocument();
    // The saved kits keep their values.
    expect(await ghLine()).toHaveTextContent(/^kit acme · overrides kit github$/);
  });

  test("moving a kit in the Kits list re-ranks From kits at once, before a save", async () => {
    const user = userEvent.setup();
    mockApi({
      "GET /api/secrets": () => json({ secrets: [] }),
      "GET /api/me": () => json(alice.user),
      "GET /api/kits": () =>
        json({
          kits: ["default", "github", "acme"].map((name) => ({
            name,
            displayName: name,
            description: "",
            valid: true,
            issues: 0,
            carriedBy: { agents: 0, profiles: 0 },
          })),
        }),
    });
    show(
      <>
        <KitsSection />
        <EnvironmentSection />
      </>,
      { capabilities: GH_VIEW },
    );
    expect(await ghLine()).toHaveTextContent(/^kit acme · overrides kit github$/);
    await user.click(await screen.findByRole("button", { name: "Move acme up" }));
    await waitFor(async () =>
      expect(await ghLine()).toHaveTextContent(/^kit github · overrides kit acme$/),
    );
  });
});

describe("MCP servers and skills: the same two groups", () => {
  test("a kit's server keeps Runs code and its command; the disclosure lists what it overrides", async () => {
    const user = userEvent.setup();
    show(<McpSection />, {
      capabilities: view({
        mcpServers: [
          {
            key: "github",
            value: { command: "npx", args: ["-y", "gh-mcp"], envNames: ["GH_TOKEN"] },
            source: kit("acme"),
            overridden: [
              {
                source: dflt,
                value: { type: "http", url: "https://gh.example/mcp", envNames: [] },
              },
            ],
          },
        ],
      }),
    });
    const row = await kitRow("github");
    expect(within(row).getByText("Runs code")).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "acme" })).toHaveAttribute(
      "href",
      "/kits/acme?mcp=github",
    );
    await user.click(
      within(row).getByRole("button", { name: "github, from kit acme, overrides default kit" }),
    );
    expect(within(row).getByRole("listitem")).toHaveTextContent("default kit · gh.example");
  });

  test("Override in this agent on a kit's server opens the server dialog prefilled", async () => {
    const user = userEvent.setup();
    show(<McpSection />, {
      capabilities: view({
        mcpServers: [
          {
            key: "github",
            value: { command: "npx", args: ["-y", "gh-mcp"], envNames: ["GH_TOKEN"] },
            source: kit("acme"),
            overridden: [],
          },
        ],
      }),
    });
    await user.click(await screen.findByRole("button", { name: "Actions for github" }));
    await user.click(await screen.findByRole("menuitem", { name: "Override in this agent" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue("github");
    // The kit's env names come empty to fill (their values never reach the web).
    expect(within(dialog).getByDisplayValue("GH_TOKEN")).toBeInTheDocument();
    expect(within(dialog).getByRole("textbox", { name: /^Command/ })).toHaveValue("npx");
  });

  test("skills from kits: library and bundled, with their badges; an own skill over a kit carries the disclosure", async () => {
    show(<SkillsSection />, {
      yaml: { skills: ["review"] },
      capabilities: view({
        skills: [
          { key: "lint", value: { kind: "bundled" }, source: kit("acme"), overridden: [] },
          { key: "docs", value: { kind: "library" }, source: dflt, overridden: [] },
          {
            key: "review",
            value: { kind: "library" },
            source: own,
            overridden: [{ source: kit("github"), value: { kind: "bundled" } }],
          },
        ],
      }),
    });
    const list = await screen.findByRole("list", { name: "From kits · 2" });
    expect(
      [...list.querySelectorAll("[data-kit-row]")].map((r) => r.getAttribute("data-kit-row")),
    ).toEqual(["docs", "lint"]);
    expect(within(await kitRow("lint")).getByText("bundled")).toBeInTheDocument();
    expect(within(await kitRow("docs")).getByText("Library")).toBeInTheDocument();
    expect(within(await kitRow("lint")).getByRole("link", { name: "acme" })).toHaveAttribute(
      "href",
      "/kits/acme?skill=lint",
    );
    expect(
      screen.getByRole("button", { name: "review, from this agent, overrides kit github" }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Skills" })).getByText("· 3 · 1 overridden"),
    ).toBeInTheDocument();
  });

  test("a skill a kit bundles links to that kit's skill page", async () => {
    show(<SkillsSection />, {
      capabilities: view({
        skills: [{ key: "lint", value: { kind: "bundled" }, source: kit("acme"), overridden: [] }],
      }),
    });
    expect(await within(await kitRow("lint")).findByRole("link", { name: "lint" })).toHaveAttribute(
      "href",
      "/skills/kit%3Aacme/lint",
    );
  });

  test("a kit's bundled skill offers Override in this agent only when the Library has a skill of that name", async () => {
    const user = userEvent.setup();
    const yamls: unknown[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const usedBy = { kits: 0, profiles: 0, agents: 0 };
    client.setQueryData(libraryQueryOptions.queryKey, {
      hostDir: "/skills",
      groups: [
        {
          group: "host",
          kind: "host",
          skills: [{ name: "lint", description: "", state: "ok", usedBy }],
        },
      ],
    });
    show(<SkillsSection />, {
      client,
      onYaml: (v) => yamls.push(v),
      capabilities: view({
        skills: [
          { key: "lint", value: { kind: "bundled" }, source: kit("acme"), overridden: [] },
          { key: "fmt", value: { kind: "bundled" }, source: kit("acme"), overridden: [] },
        ],
      }),
    });
    const items = async (key: string) => {
      await user.click(await screen.findByRole("button", { name: `Actions for ${key}` }));
      const menu = await screen.findByRole("menu");
      return within(menu)
        .getAllByRole("menuitem")
        .map((i) => i.textContent);
    };
    expect(await items("fmt")).toEqual(["Edit kit"]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(await items("lint")).toEqual(["Override in this agent", "Edit kit"]);
    await user.click(screen.getByRole("menuitem", { name: "Override in this agent" }));
    expect(yamls.at(-1)).toEqual({ skills: ["lint"] });
  });
});
