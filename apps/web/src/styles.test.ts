import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { SRC } from "./test/ui-contract-files";

// styles.css plus the shared files it imports (the tokens, the base layer).
const css = ["styles.css", "tokens.css", "base.css"]
  .map((f) => readFileSync(join(SRC, f), "utf8"))
  .join("\n");

// The text between the "{" at `open` and its matching "}".
function blockAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced braces");
}

test("the eyes breathe only under no-preference", () => {
  // Keyframes animate opacity and nothing else.
  const keyframesStart = css.indexOf("@keyframes bwn-eyes-breathe");
  expect(keyframesStart).toBeGreaterThanOrEqual(0);
  const keyframes = blockAt(css, css.indexOf("{", keyframesStart));
  const props = [...keyframes.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  expect(props).toEqual(["opacity"]);
  // 1 → 0.7 → 1: the trough is the 50% stop, 0.7, and it is the only stop (the ends are the base opacity).
  expect([...keyframes.matchAll(/(\d+%)\s*\{/g)].map((m) => m[1])).toEqual(["50%"]);
  expect(keyframes).toMatch(/50%\s*\{\s*opacity:\s*0\.7;?\s*\}/);

  // The animation declaration exists once, and only inside the no-preference query.
  const query = "@media (prefers-reduced-motion: no-preference)";
  const queryStart = css.indexOf(query);
  expect(queryStart).toBeGreaterThanOrEqual(0);
  const queryBody = blockAt(css, css.indexOf("{", queryStart));
  const queryEnd = css.indexOf("{", queryStart) + queryBody.length + 1;

  const decls = [...css.matchAll(/animation:\s*bwn-eyes-breathe\b/g)].map((m) => m.index ?? -1);
  expect(decls.length).toBe(1);
  expect(decls[0]).toBeGreaterThan(queryStart);
  expect(decls[0]).toBeLessThan(queryEnd);
  expect(queryBody).toMatch(
    /\.bwn-eyes\s*\{\s*animation:\s*bwn-eyes-breathe\s+2s\s+var\(--ease-in-out\)\s+infinite;?\s*\}/,
  );
});

test("the loading eyes animate only under no-preference", () => {
  // Keyframes animate opacity and nothing else.
  const keyframesStart = css.indexOf("@keyframes bwn-eye-light");
  expect(keyframesStart).toBeGreaterThanOrEqual(0);
  const keyframes = blockAt(css, css.indexOf("{", keyframesStart));
  const props = [...keyframes.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  expect(new Set(props)).toEqual(new Set(["opacity"]));

  // The animation declaration exists once, and only inside a no-preference query.
  const decls = [...css.matchAll(/animation:\s*bwn-eye-light\b/g)].map((m) => m.index ?? -1);
  expect(decls.length).toBe(1);
  const decl = decls[0] ?? -1;
  const query = "@media (prefers-reduced-motion: no-preference)";
  const queryStart = css.lastIndexOf(query, decl);
  expect(queryStart).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", queryStart);
  const queryEnd = open + blockAt(css, open).length + 1;
  expect(decl).toBeLessThan(queryEnd);
});

test("data-instant doesn't stop the eyes", () => {
  // The rule that kills animations under data-instant: its selector must exempt the eyes.
  const killRules = [...css.matchAll(/([^{}]+)\{[^{}]*?animation:\s*none !important;/g)].map((m) =>
    (m[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "").trim(),
  );
  const killRule = killRules.find((s) => s.includes("[data-instant]"));
  expect(killRule).toBeDefined();
  expect(killRule).toContain(":root[data-instant] *:not(.bwn-eyes)");
});

test("the selected sidebar row: scoped fill, a muted text token that holds 4.5:1, ink focus ring, derived press", () => {
  // Light, dark, and both prefers-contrast blocks define the muted-on-selected token.
  expect(css).toContain("--sidebar-selected: oklch(0.875 0.018 70);");
  expect(css).toContain("--sidebar-selected: oklch(0.33 0.009 255);");
  expect(
    [...css.matchAll(/--sidebar-muted-selected:\s*oklch\(([^)]*)\)/g)].map((m) => m[1]),
  ).toEqual(["0.41 0.04 50", "0.72 0.008 250", "0.37 0.035 48", "0.86 0.005 250"]);
  expect(css).toContain("--color-sidebar-muted-selected: var(--sidebar-muted-selected);");
  // The ring on a selected row is the sidebar ink; the press derives from the selected fill.
  expect(css).toMatch(
    /\[data-sidebar="sidebar"\] \[data-active\]:focus-visible\s*\{\s*outline-color:\s*var\(--sidebar-foreground\);/,
  );
  expect(css).toMatch(
    /\[data-agent-row\]\[data-active\]\[data-pressed\]\s*\{\s*background:\s*color-mix\(in oklch, var\(--sidebar-selected\), var\(--foreground\) 6%\);/,
  );
});

test("the destructive button is a fixed crimson fill in every theme, deeper under increased contrast", () => {
  // Light, dark, then both prefers-contrast blocks, in that order.
  const values = (token: string) =>
    [...css.matchAll(new RegExp(`${token}:\\s*([^;]+);`, "g"))].map((m) => m[1]);
  expect(values("--destructive-solid")).toEqual([
    "#c11435",
    "#c11435",
    "oklch(0.47 0.19 20)",
    "oklch(0.47 0.19 20)",
  ]);
  expect(values("--destructive-solid-hover")).toEqual([
    "oklch(0.47 0.19 20)",
    "oklch(0.47 0.19 20)",
    "oklch(0.43 0.19 20)",
    "oklch(0.43 0.19 20)",
  ]);
  expect(css).toContain("--color-destructive-solid: var(--destructive-solid);");
  expect(css).toContain("--color-destructive-solid-hover: var(--destructive-solid-hover);");
});

test("the save bar's scroll margin gives way to an element's own", () => {
  // Utilities are in a later layer than base; a rule outside the layers would win over them.
  const layers = [...css.matchAll(/@layer base\s*\{/g)].map((m) =>
    blockAt(css, (m.index ?? 0) + m[0].length - 1),
  );
  const rules = (text: string) => text.match(/scroll-margin[a-z-]*:/g)?.length ?? 0;
  expect(layers.join("\n")).toContain("scroll-margin-bottom: var(--page-footer-clearance, 0px);");
  expect(rules(layers.join("\n"))).toBe(rules(css));
});
