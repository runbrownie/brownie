import { describe, expect, it } from "vitest";
import {
  authorNames,
  CARD_HEIGHT,
  CARD_WIDTH,
  cardSlug,
  cardUrl,
  DEFAULT_META,
  DEFAULT_TITLE,
  formatDate,
  renderCard,
  sectionName,
} from "./card";
import { SITE_URL } from "./meta";

/** Width and height from a PNG's IHDR chunk. */
const size = (png: Uint8Array) => {
  const v = new DataView(png.buffer, png.byteOffset);
  return { width: v.getUint32(16), height: v.getUint32(20) };
};

describe("social cards", () => {
  it("renders a 1200x630 PNG for the default card, a long title and a post", async () => {
    const long = "A very long headline that keeps going across several lines ".repeat(4);
    for (const [title, meta] of [
      [DEFAULT_TITLE, DEFAULT_META],
      [long, "Or Levi, Brownie CMO · Dec 3, 2026"],
      ["Agents", "Concepts"],
    ] as const) {
      const png = await renderCard(title, meta);
      expect(Array.from(png.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(size(png)).toEqual({ width: CARD_WIDTH, height: CARD_HEIGHT });
    }
  });

  it("builds absolute card URLs from the site root", () => {
    expect(SITE_URL).toBe("https://runbrownie.com");
    expect(cardUrl(SITE_URL, "/", "concepts/agents")).toBe(
      "https://runbrownie.com/og/concepts/agents.png",
    );
    expect(cardUrl(new URL("https://runbrownie.com/"), "/", "default")).toBe(
      "https://runbrownie.com/og/default.png",
    );
  });

  it("keeps a non-root base path in card URLs", () => {
    expect(cardUrl("https://example.com", "/docs", "concepts/agents")).toBe(
      "https://example.com/docs/og/concepts/agents.png",
    );
    expect(cardUrl(new URL("https://example.com/"), "/docs/", "default")).toBe(
      "https://example.com/docs/og/default.png",
    );
  });

  it("uses the default card for the landing page and the blog index", () => {
    expect(cardSlug("index")).toBe("default");
    expect(cardSlug("blog")).toBe("default");
    expect(cardSlug("concepts/agents")).toBe("concepts/agents");
    expect(cardSlug("blog/my-post")).toBe("blog/my-post");
  });

  it("writes the meta line for docs pages and posts", () => {
    expect(sectionName("self-hosting/configuration")).toBe("Self-hosting");
    expect(sectionName("index")).toBeUndefined();
    expect(authorNames(["orlevi", "cmo"])).toBe("Or Levi, Brownie CMO");
    expect(formatDate(new Date("2026-12-03T23:59:00Z"))).toBe("Dec 3, 2026");
  });
});

describe("page descriptions", () => {
  it("uses the excerpt for posts, as plain text, and the blog description for the index", async () => {
    const { pageDescription, pageType, BLOG_DESCRIPTION } = await import("./meta");
    expect(
      pageDescription("blog/my-post", "A **bold** [link](https://example.com) and `code`."),
    ).toBe("A bold link and code.");
    expect(pageDescription("blog/my-post")).toBeUndefined();
    expect(pageDescription("blog")).toBe(BLOG_DESCRIPTION);
    expect(pageDescription("concepts/agents", "ignored")).toBeUndefined();
    expect(pageType("")).toBe("website");
    expect(pageType("index")).toBe("website");
    expect(pageType("blog")).toBe("website");
    expect(pageType("blog/my-post")).toBe("article");
  });
});

describe("blog table of contents", () => {
  const item = (depth: number, slug: string, children: never[] = []) => ({
    depth,
    slug,
    text: slug,
    children,
  });
  const toc = (...items: ReturnType<typeof item>[]) => ({
    minHeadingLevel: 2,
    maxHeadingLevel: 3,
    items,
  });

  it("shows a ToC only with three or more h2s, and drops the Overview item", async () => {
    const { postToc, isPostId } = await import("./toc");
    const three = toc(item(2, "_top"), item(2, "a"), item(2, "b"), item(2, "c"));
    expect(postToc(three)?.items.map((i) => i.slug)).toEqual(["a", "b", "c"]);
    expect(postToc(toc(item(2, "_top"), item(2, "a"), item(2, "b")))).toBeUndefined();
    expect(isPostId("blog/my-post")).toBe(true);
    expect(isPostId("blog")).toBe(false);
    expect(isPostId("blog/tags/agents")).toBe(false);
    expect(isPostId("blog/2")).toBe(false);
  });

  it("does not count h3s toward the threshold", async () => {
    const { postToc } = await import("./toc");
    const nested = toc(
      item(2, "_top"),
      item(2, "a", [item(3, "a1"), item(3, "a2"), item(3, "a3")] as never[]),
      item(2, "b"),
    );
    expect(postToc(nested)).toBeUndefined();
    expect(postToc(undefined)).toBeUndefined();
  });
});
