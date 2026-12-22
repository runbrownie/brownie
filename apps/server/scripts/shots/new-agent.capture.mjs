// Capture file for `pnpm shots` (docs/shots.md): every state of the New agent sheet, plus the reused harness picker.
// Every value is fake. Run: pnpm shots apps/server/scripts/shots/new-agent.capture.mjs --out /tmp/newagent-shots
const OPEN = [
  { click: "text=New agent" },
  { waitFor: "[role=dialog]" },
  { waitFor: "#field-displayName" },
];
const dialog = (page) => page.getByRole("dialog");
const name = (page, text) => page.locator("#field-displayName").fill(text);
const radio = (page, label) => page.getByRole("radio", { name: label });
const create = (page) => page.getByRole("button", { name: /^Create/ });
// Two Claude credentials exist, so none is preselected and Create asks for one.
const credential = (page) => pick(page, "Credential", /claude-main/);
const pick = async (page, combo, option) => {
  await dialog(page).getByRole("combobox", { name: combo }).click();
  await page
    .getByRole("option", { name: option, exact: typeof option === "string" })
    .first()
    .click();
};

/** Replaces a profile's profile.yaml: the create body has no model, effort, image, credential or kits. */
async function writeYaml(s, profileName, yaml) {
  const { json } = await s.api("GET", `/api/profiles/${profileName}`);
  const file = json.profile.files.find((f) => f.file === "profile.yaml");
  await s.api("PUT", `/api/profiles/${profileName}/files/profile.yaml`, {
    content: yaml,
    baseHash: file.hash,
  });
}

export default {
  epoch: "2026-12-02T10:00:00Z",
  timeScale: 60,
  fakes: { claude: "reply", codex: "codex-login-ok" },

  async seed(s) {
    await s.credential({ name: "claude-main", harness: "claude", kind: "oauth_token" });
    await s.credential({ name: "claude-ci", harness: "claude", kind: "api_key" });
    await s.api("POST", "/api/kits", { name: "github" });
    await s.agent({
      handle: "dev",
      harness: "claude",
      credential: "claude-main",
      displayName: "Dev",
    });

    await s.api("POST", "/api/profiles", {
      name: "backend-dev",
      harness: "claude",
      displayName: "Backend dev",
      description: "Writes and reviews the backend.",
    });
    await writeYaml(
      s,
      "backend-dev",
      [
        "display_name: Backend dev",
        "description: Writes and reviews the backend.",
        "harness: claude",
        "model: opus",
        "effort: high",
        "image: ghcr.io/factory/agent:latest",
        "credential: claude-main",
        "kits:",
        "  - github",
        "",
      ].join("\n"),
    );
    await s.api("POST", "/api/profiles", {
      name: "codex-helper",
      harness: "codex",
      displayName: "Codex helper",
      description: "Small tasks on Codex.",
    });
    await s.api("POST", "/api/profiles", {
      name: "stale",
      harness: "claude",
      displayName: "Stale",
      description: "Names a credential and a kit that are gone.",
    });
    await writeYaml(
      s,
      "stale",
      [
        "display_name: Stale",
        "description: Names a credential and a kit that are gone.",
        "harness: claude",
        "credential: gone",
        "kits:",
        "  - missing",
        "",
      ].join("\n"),
    );
  },

  shots: [
    { name: "blank", route: "/agents", waitFor: "main", setup: OPEN },
    {
      name: "filled",
      route: "/agents",
      waitFor: "main",
      setup: [...OPEN, async (page) => name(page, "Backend dev")],
    },
    {
      name: "taken-derived",
      route: "/agents",
      waitFor: "main",
      setup: [...OPEN, async (page) => name(page, "Dev"), { wait: 600 }],
    },
    {
      name: "handle-taken-manual",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await name(page, "Dev One");
          await dialog(page).getByRole("button", { name: "Change" }).click();
          const h = dialog(page).getByRole("textbox", { name: "Handle" });
          await h.fill("dev");
          await h.blur();
          await page.waitForTimeout(600);
        },
      ],
    },
    {
      name: "profile-picked",
      route: "/agents",
      waitFor: "main",
      // The profile's description is the help line under Start from (there is no summary box when it has nothing else to say).
      setup: [
        ...OPEN,
        async (page) => pick(page, "Start from", /Backend dev/),
        { waitFor: "text=Writes and reviews the backend." },
        { wait: 400 },
      ],
    },
    {
      name: "profile-missing",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => pick(page, "Start from", /Stale/),
        { waitFor: "text=Credential “gone” no longer exists." },
        { wait: 400 },
        // The kit row is under More options, which a missing kit opens: bring it into view.
        async (page) =>
          dialog(page).getByText("Missing", { exact: true }).first().scrollIntoViewIfNeeded(),
      ],
    },
    {
      name: "codex-not-signed-in",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await radio(page, "Codex").click();
          await dialog(page).getByRole("group", { name: "Add credential" }).waitFor();
        },
      ],
    },
    {
      name: "harness-switched",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await name(page, "Ada");
          await radio(page, "Codex").click();
          await radio(page, "Claude Code").click();
          await dialog(page)
            .getByText("Model, effort and credential now use Claude Code.")
            .waitFor();
        },
      ],
    },
    {
      name: "effort-reset",
      route: "/agents",
      waitFor: "main",
      setup: [
        // The fake Claude lists no per-model efforts, so the model list is answered here: Opus has three, Haiku one.
        async (page) =>
          page.route("**/api/harnesses/claude/models", (r) =>
            r.fulfill({
              json: {
                models: [
                  {
                    id: "opus",
                    label: "Opus",
                    default: true,
                    efforts: ["low", "medium", "high"],
                    defaultEffort: "high",
                  },
                  { id: "haiku", label: "Haiku", efforts: ["low"] },
                ],
              },
            }),
          ),
        ...OPEN,
        async (page) => {
          await pick(page, "Effort", "High");
          await pick(page, "Model", "Haiku");
          await dialog(page).getByText("Effort reset: Haiku has no High effort.").waitFor();
        },
      ],
    },
    {
      name: "sandbox-risk",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await radio(page, "Codex").click();
          await pick(page, "Runner", "This machine (Host)");
          await dialog(page).locator("[data-sandbox-risk]").waitFor();
        },
      ],
    },
    {
      name: "image-error",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          const image = dialog(page).getByRole("textbox", { name: "Image" });
          await image.fill("Not An Image");
          await image.blur();
          await dialog(page).getByText("Not a valid image reference.").waitFor();
        },
      ],
    },
    {
      name: "errors-on-submit",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await create(page).click();
          await dialog(page).getByText("Enter a display name.").waitFor();
        },
      ],
    },
    {
      // Closing keeps the draft (DESIGN.md Overlays): reopened, the footer says "Draft kept" with Discard beside it.
      name: "draft-kept",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await name(page, "Half typed");
          await page.keyboard.press("Escape");
          await dialog(page).waitFor({ state: "detached" });
          await page.click("text=New agent");
          await dialog(page).getByText("Draft kept").waitFor();
          await dialog(page).getByRole("button", { name: "Discard" }).waitFor();
        },
      ],
    },
    {
      name: "more-open",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await dialog(page).getByRole("button", { name: "More options" }).click();
          await dialog(page).getByRole("textbox", { name: "Description" }).waitFor();
          await dialog(page).getByText("May spawn", { exact: true }).scrollIntoViewIfNeeded();
        },
      ],
    },
    {
      name: "pending",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await page.route("**/api/agents", (r) =>
            r.request().method() === "POST" ? new Promise(() => {}) : r.fallback(),
          );
          await credential(page);
          await name(page, "Pending one");
          await create(page).click();
          await dialog(page).getByText("Creating…").first().waitFor();
        },
      ],
    },
    {
      name: "success-chat",
      route: "/agents",
      waitFor: "main",
      setup: [
        ...OPEN,
        async (page) => {
          await credential(page);
          await name(page, "Fresh agent");
          await create(page).click();
          await page.waitForSelector("#composer textarea:focus");
        },
      ],
    },
    {
      name: "new-profile-cards",
      route: "/profiles",
      waitFor: "main",
      setup: [
        async (page) => {
          await page.getByRole("button", { name: "New profile" }).first().click();
          await page.getByRole("dialog").waitFor();
        },
      ],
    },
    {
      name: "credentials-add-cards",
      route: "/settings/credentials",
      waitFor: "main",
      setup: [{ click: "#credentials-add" }, { wait: 400 }],
    },
  ],
};
