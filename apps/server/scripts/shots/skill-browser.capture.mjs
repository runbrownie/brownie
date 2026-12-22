// Capture file for the skill browser (`pnpm shots apps/server/scripts/shots/skill-browser.capture.mjs --out /tmp/skill-shots`).
// Every value is fake. Host skills are written straight into the host skills folder (the same folder the Library reads).
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

/** A real 48x48 RGB PNG (a soft gradient), so the image shot shows a picture, not a broken box. */
function makePng() {
  const w = 48;
  const h = 48;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = 60 + x * 3;
      raw[row + 2 + x * 3] = 90 + y * 2;
      raw[row + 3 + x * 3] = 170;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const TDD = `---
name: tdd
description: Write the failing test first, then the code that makes it pass.
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: ./scripts/run.sh
  Stop:
    - hooks:
        - type: command
          command: ./scripts/run.sh
---

# Test-driven development

Write a failing test, make it pass, then refactor. See [the patterns](references/patterns.md).
`;

const PATTERNS = `# Patterns

A short note with a [relative link](../SKILL.md) and a [missing one](./nowhere.md).

![A diagram of red, green, refactor](./diagram.png)

<!-- a comment that should not show -->

<div>raw html is shown as text</div>

A line with a hidden mark: abc‮def

## Red, green, refactor

1. Write one failing test.
2. Make it pass with the smallest change.
3. Clean up while the tests stay green.

| Step | Goal |
| --- | --- |
| Red | See it fail |
| Green | See it pass |

\`\`\`sh
pnpm test --watch
\`\`\`
`;

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><rect width="160" height="160" rx="24" fill="#3b6fb6"/><circle cx="80" cy="80" r="40" fill="#f4f4f4"/><path d="M60 82l14 14 28-32" fill="none" stroke="#3b6fb6" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></svg>\n`;

const MARK_DARK = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160"><circle cx="80" cy="80" r="56" fill="none" stroke="#111111" stroke-width="12"/><path d="M56 82l16 16 32-38" fill="none" stroke="#111111" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/></svg>\n`;

const writeFile = (file, content, mode) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
};

// The Rendered/Source choice is remembered by the page (one localStorage key per kind of root: skills open Rendered, a workspace opens Source).
const view = (label) => async (page) => {
  await page
    .locator("fieldset", { hasText: "View" })
    .locator("label", { hasText: label })
    .first()
    .click({ timeout: 10000 });
};

// Grows the viewport to the whole page (the runner shoots the viewport only, so a taller viewport is its full page).
const fullPage = async (page) => {
  await page.waitForTimeout(300);
  // The app scrolls inside a container, so the page grows by what that container hides.
  const h = await page.evaluate(() => {
    const vh = window.innerHeight;
    let hidden = 0;
    for (const el of document.querySelectorAll("*"))
      if (
        el.scrollHeight > el.clientHeight + 1 &&
        ["auto", "scroll"].includes(getComputedStyle(el).overflowY)
      )
        hidden = Math.max(hidden, el.scrollHeight - el.clientHeight);
    return vh + hidden;
  });
  const w = page.viewportSize().width;
  await page.setViewportSize({ width: w, height: Math.max(h, 400) });
  await page.waitForTimeout(300);
};

// Opens the huge skill's files/ folder: a tree row at 1280; at 375 there is no tree, the Overview lists the root
// and a tap on the folder drills into its listing.
const openFilesFolder = async (page) => {
  if (page.viewportSize().width < 500) {
    await page
      .locator("main")
      .getByText("files", { exact: true })
      .first()
      .click({ timeout: 10000 });
  } else {
    await page.getByRole("tree").first().waitFor({ timeout: 15000 });
    await page
      .getByRole("treeitem", { name: /^files/ })
      .first()
      .click({ timeout: 10000 });
  }
  await page.getByText("file-0000.txt").first().waitFor({ timeout: 15000 });
};

// Fetch again, with the fetch endpoint held open (never answered) so the button stays "Fetching…".
const fetchHanging = async (page) => {
  await page.route("**/api/library/sources/*/fetch", () => {});
  await page.getByRole("button", { name: "Fetch again" }).click({ timeout: 10000 });
  await page.getByRole("button", { name: /Fetching/ }).waitFor({ timeout: 10000 });
};

// Fetch again answered 502 with the server's own error shape. The runner counts every >=400 response as a problem;
// this one is the point of the shot, so its listener is dropped (the shot's only other request is the click's).
const fetchFailing = async (page) => {
  await page.route("**/api/library/sources/*/fetch", (route) =>
    route.fulfill({
      status: 502,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "fetch_failed", message: "GitHub is unreachable" } }),
    }),
  );
  page.removeAllListeners("response");
  await page.getByRole("button", { name: "Fetch again" }).click({ timeout: 10000 });
  await page.getByRole("button", { name: "Retry" }).waitFor({ timeout: 10000 });
};

export default {
  epoch: "2026-12-02T10:00:00Z",
  timeScale: 1,

  async seed(s) {
    const lib = (await s.api("GET", "/api/library/skills")).json;
    const hostSkills = path.join(lib.hostDir, "skills");

    // Host skills.
    const tdd = path.join(hostSkills, "tdd");
    writeFile(path.join(tdd, "SKILL.md"), TDD);
    writeFile(path.join(tdd, "references/patterns.md"), PATTERNS);
    writeFile(path.join(tdd, "references/diagram.png"), makePng());
    writeFile(path.join(tdd, "assets/logo.svg"), LOGO);
    writeFile(path.join(tdd, "assets/mark-dark.svg"), MARK_DARK);
    writeFile(
      path.join(tdd, "scripts/run.sh"),
      '#!/bin/sh\nset -e\necho "running the tests"\npnpm test\n',
      0o755,
    );
    writeFile(
      path.join(tdd, "bin/tool.bin"),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 1, 2, 3, 0, 0, 9]),
    );
    writeFile(path.join(tdd, "data/big.txt"), `${"a line of sample text\n".repeat(14000)}`);
    const huge = path.join(hostSkills, "huge");
    writeFile(
      path.join(huge, "SKILL.md"),
      "---\nname: huge\ndescription: A skill with a very large folder.\n---\n\n# Huge\n",
    );
    for (let i = 0; i < 2050; i++)
      writeFile(path.join(huge, "files", `file-${String(i).padStart(4, "0")}.txt`), `${i}\n`);
    writeFile(
      path.join(hostSkills, "broken/SKILL.md"),
      "---\nname: broken\ndescription: [unclosed\n---\n\n# Broken\n",
    );

    // A folder source with `writer` and `linked`; `linked` is then swapped for a symlink (unusable).
    const src = path.join(tmpdir(), "skills-shots-src");
    rmSync(src, { recursive: true, force: true });
    mkdirSync(src, { recursive: true });
    for (const n of ["writer", "linked"])
      writeFile(
        path.join(src, n, "SKILL.md"),
        `---\nname: ${n}\ndescription: A ${n} skill.\n---\n\n# ${n}\n`,
      );
    const added = await s.api("POST", "/api/library/sources", {
      kind: "folder",
      path: src,
      skills: ["writer", "linked"],
    });
    s.sourceFolderId = added.json.id ?? added.json.source?.id;
    rmSync(path.join(src, "linked"), { recursive: true });
    const elsewhere = path.join(tmpdir(), "skills-shots-elsewhere");
    rmSync(elsewhere, { recursive: true, force: true });
    writeFile(
      path.join(elsewhere, "SKILL.md"),
      "---\nname: linked\ndescription: Elsewhere.\n---\n",
    );
    symlinkSync(elsewhere, path.join(src, "linked"));

    // A GitHub source in the fetch-again state: ready, pinned, and no cache folder on disk.
    const [who] = await s.sql("select id from principals order by created_at limit 1");
    const [gh] = await s.sql(
      `insert into skill_sources (kind, repo, subpath, branch, commit, committed_at, subject, trees, skills, state, started_at, added_by_id, added_at)
       values ('github', 'acme/agent-skills', 'skills', 'main', '0123456789abcdef0123456789abcdef01234567', '2026-11-20T09:00:00Z', 'Add the gh-skill', '{"gh-skill":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'::jsonb, '["gh-skill"]'::jsonb, 'ready', now(), '${who.id}', now())
       returning id`,
    );
    s.sourceGhId = gh.id;

    // An agent, a profile with a bundled skill, a kit; each lists tdd.
    await s.credential({ name: "claude-main", harness: "claude", kind: "api_key" });
    await s.agent({
      handle: "ada",
      harness: "claude",
      credential: "claude-main",
      displayName: "Ada",
    });
    const cfg = (await s.api("GET", `/api/agents/${s.refs.ada}/config`)).json;
    const y = cfg.files["agent.yaml"];
    await s.api("PUT", `/api/agents/${s.refs.ada}/configure`, {
      files: {
        "agent.yaml": {
          content: `${y.content ?? ""}${y.content ? "\n" : ""}skills:\n  - tdd\n`,
          baseHash: y.hash,
        },
      },
    });
    // A workspace file, saved through the files API (the drive makes the folder) as text/plain.
    const put = await fetch(
      `${s.base}/api/agents/${s.refs.ada}/files/file?path=${encodeURIComponent("notes/plan.md")}&baseHash=none`,
      {
        method: "PUT",
        headers: { "content-type": "text/plain", origin: s.base, cookie: s.cookie },
        body: "# Plan\n\nShip the **skill browser**:\n\n- list the skills\n- open a file\n- see it [rendered](./other.md)\n\n```sh\npnpm test\n```\n",
      },
    );
    if (!put.ok)
      throw new Error(`PUT plan.md -> ${put.status} ${(await put.text()).slice(0, 200)}`);
    await s.api("POST", "/api/profiles", {
      name: "dev",
      harness: "claude",
      description: "Everyday development.",
    });
    const pc = (await s.api("GET", "/api/profiles/dev/config")).json;
    pc.doc.yaml.skills = ["tdd"];
    await s.api("PUT", "/api/profiles/dev/config", { doc: pc.doc, baseHashes: pc.hashes });
    await s.api("POST", "/api/kits", { name: "k1", description: "A starter kit." });
    const kit = (await s.api("GET", "/api/kits/k1")).json.kit;
    await s.api("PUT", "/api/kits/k1/files", {
      files: {
        "kit.yaml": {
          content: "skills:\n  - tdd\n",
          baseHash: kit.files.find((f) => f.file === "kit.yaml")?.hash ?? null,
        },
      },
    });
  },

  shots: [
    { name: "skills-list", route: "/skills", waitFor: "main" },
    { name: "skill-overview", route: "/skills/host/tdd", waitFor: "main" },
    {
      name: "skill-md-rendered",
      route: "/skills/host/tdd/references/patterns.md",
      waitFor: "main",
      setup: [view("Rendered")],
    },
    {
      name: "skill-md-source",
      route: "/skills/host/tdd/references/patterns.md",
      waitFor: "main",
      setup: [view("Source")],
    },
    { name: "skill-code", route: "/skills/host/tdd/scripts/run.sh", waitFor: "main" },
    { name: "skill-image", route: "/skills/host/tdd/references/diagram.png", waitFor: "main" },
    { name: "skill-svg", route: "/skills/host/tdd/assets/logo.svg", waitFor: "main" },
    { name: "skill-download", route: "/skills/host/tdd/bin/tool.bin", waitFor: "main" },
    { name: "skill-too-large", route: "/skills/host/tdd/data/big.txt", waitFor: "main" },
    { name: "skill-large", route: "/skills/host/huge", waitFor: "main" },
    { name: "skill-overview-broken", route: "/skills/host/broken", waitFor: "main" },
    {
      name: "skill-large-expanded",
      route: "/skills/host/huge",
      waitFor: "main",
      setup: [openFilesFolder],
    },
    { name: "skill-overview-full", route: "/skills/host/tdd", waitFor: "main", setup: [fullPage] },
    { name: "skill-large-full", route: "/skills/host/huge", waitFor: "main", setup: [fullPage] },
    { name: "skill-file-exec-tree", route: "/skills/host/tdd/scripts/run.sh", waitFor: "main" },
    { name: "skill-svg-dark-ink", route: "/skills/host/tdd/assets/mark-dark.svg", waitFor: "main" },
    {
      name: "skill-unusable",
      route: (s) => `/skills/source:${s.sourceFolderId}/linked`,
      waitFor: "main",
    },
    {
      name: "skill-fetch-again",
      route: (s) => `/skills/source:${s.sourceGhId}/gh-skill`,
      waitFor: "main",
    },
    {
      name: "skill-fetching",
      route: (s) => `/skills/source:${s.sourceGhId}/gh-skill`,
      waitFor: "main",
      setup: [fetchHanging],
    },
    {
      name: "skill-fetch-error",
      route: (s) => `/skills/source:${s.sourceGhId}/gh-skill`,
      waitFor: "main",
      setup: [fetchFailing],
    },
    { name: "skill-frontmatter-error", route: "/skills/host/broken/SKILL.md", waitFor: "main" },
    // Expected 404: the page asks the API for a skill / file that isn't there; the runner counts the 404.
    { name: "skill-gone", route: "/skills/host/nope", waitFor: "main" },
    { name: "skill-missing-path", route: "/skills/host/tdd/nope.md", waitFor: "main" },
    {
      name: "palette-skills",
      route: "/agents",
      waitFor: "main",
      setup: [
        { press: "Control+k" },
        { waitFor: "[role=dialog]" },
        async (page) => void (await page.keyboard.type("td")),
        { wait: 400 },
      ],
    },
    {
      name: "config-skills",
      route: (s) => `/agents/${s.refs.ada}/config`,
      waitFor: "main",
      setup: [
        async (page) => {
          const h = page.getByRole("heading", { name: "Skills", exact: true }).first();
          await h.waitFor({ timeout: 15000 });
          await h.evaluate((el) => el.scrollIntoView({ block: "start" }));
        },
      ],
    },
    {
      name: "files-md-source",
      route: (s) => `/agents/${s.refs.ada}/files/notes/plan.md`,
      waitFor: "main", // a workspace opens Source by default: no setup (first, before any shot picks Rendered, which the page remembers)
    },
    {
      name: "files-md-preview",
      route: (s) => `/agents/${s.refs.ada}/files/notes/plan.md`,
      waitFor: "main",
      setup: [view("Rendered")],
    },
  ],
};
