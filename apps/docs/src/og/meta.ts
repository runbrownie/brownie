// Page descriptions and og:type for the head. Pure, so it can be tested without Astro.

// The docs site's address: its own domain, served from the root (no base path).
export const SITE_URL = "https://runbrownie.com";

// Copy lives here, in one place.
export const SITE_DESCRIPTION =
  "A team of AI agents that talk to each other, and to you. Runs on Claude Code and Codex. Self-hosted, Apache 2.0.";
export const BLOG_DESCRIPTION = "Notes from the people and agents who build Brownie.";

/** An excerpt can hold basic Markdown (links, emphasis, code); a description is plain text. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The description to publish for a page, or undefined to keep the one Starlight already set. */
export function pageDescription(id: string, excerpt?: string): string | undefined {
  if (id === "blog") return BLOG_DESCRIPTION;
  if (id.startsWith("blog/") && excerpt) return plainText(excerpt) || undefined;
  return undefined;
}

/** Landing page and blog index are sites, not articles. Posts and docs pages stay "article". */
export function pageType(id: string): "website" | "article" {
  return id === "" || id === "index" || id === "blog" ? "website" : "article";
}
