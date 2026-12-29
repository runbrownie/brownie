import { type ReactNode, useMemo } from "react";
import type { Diag } from "@/components/code-editor/code-editor-setup";
import { FrontmatterError } from "@/components/frontmatter-error";
import { splitFrontmatter } from "@/components/markdown/frontmatter";
import { countHidden, type HiddenCount, total } from "@/components/markdown/hidden";
import { Markdown, type MarkdownLinks } from "@/components/markdown/markdown";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { visibleControls } from "@/components/untrusted-text";
import { resolveRelative } from "@/features/files/paths";
import { type FileRoot, useFileRoot } from "@/features/files/root";
import { type MarkdownView, useMarkdownView } from "@/features/files/use-markdown-view";

const MARKDOWN_PATH = /\.(?:md|markdown|mdx)$/i;

export const isMarkdownPath = (path: string): boolean => MARKDOWN_PATH.test(path);

/** Links and images of a document at `from`, resolved inside the root: a link opens in the browser, an image loads from
 *  the root's raw path (signed where it renders). Anything that escapes the root or isn't a path is null (inert), and
 *  so is every image of a root that is `shut`. */
function rootLinks(root: FileRoot, from: string, shut: boolean): MarkdownLinks {
  return {
    link(href) {
      const r = resolveRelative(from, href);
      return r ? root.href(r.path) : null;
    },
    image(src) {
      if (shut) return null;
      const r = resolveRelative(from, src);
      return r ? root.rawPath(r.path) : null;
    },
  };
}

const VIEW_OPTIONS = [
  { value: "rendered", label: "Rendered" },
  { value: "source", label: "Source" },
] as const;

/** The Rendered/Source segmented control, for a FileStrip's actions. */
function ViewToggle({ view, onChange }: { view: MarkdownView; onChange(v: MarkdownView): void }) {
  return (
    <SegmentedControl
      legend="View"
      name="markdown-view"
      size="sm"
      value={view}
      options={VIEW_OPTIONS}
      onChange={onChange}
    />
  );
}

/** A markdown file: the toggle goes into the strip's actions (`strip`), the body follows the view. `text` is the
 *  text to render (a draft's, when editable); `source` is the Source body. */
export function MarkdownFile({
  path,
  text,
  source,
  strip,
  forceSource,
  readOnly = false,
  shut = false,
}: {
  path: string;
  text: string;
  /** Shown read-only: it opens as read-only files do, whatever the root can save. */
  readOnly?: boolean;
  /** The root's files are gone or going: no image is asked for. */
  shut?: boolean;
  /** The Source body (ReadOnlyTextFile's CodeSurface or the editable one). */
  source: ReactNode;
  /** The file's FileStrip, given the toggle for its actions slot. */
  strip: (actions: ReactNode) => ReactNode;
  /** Forces Source for this visit (an unusable SKILL.md) and shows these diagnostics. */
  forceSource?: { diagnostics: readonly Diag[] };
}) {
  const [view, setView] = useMarkdownView(readOnly);
  const hidden = useMemo(() => countHidden(splitFrontmatter(text).body), [text]);
  if (forceSource) {
    return (
      <>
        {strip(null)}
        {forceSource.diagnostics.length > 0 && (
          <div className="grid shrink-0 gap-1 pb-2">
            {forceSource.diagnostics.map((d) => (
              <FrontmatterError key={`${d.line}:${d.column ?? 0}:${d.message}`} error={d.message} />
            ))}
          </div>
        )}
        {source}
      </>
    );
  }
  return (
    <>
      {strip(<ViewToggle view={view} onChange={setView} />)}
      {view === "rendered" && total(hidden) > 0 && (
        <p className="shrink-0 pb-2 text-[0.8125rem] text-muted-foreground">
          Rendering hides {total(hidden)} {total(hidden) === 1 ? "item" : "items"} ·{" "}
          <button
            type="button"
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => setView("source")}
          >
            View source
          </button>
        </p>
      )}
      {view === "rendered" ? (
        // `relative`: a mention's sr-only text is held here, never stretching the page (#210).
        <div className="relative min-h-0 flex-1 overflow-y-auto pt-3 pb-2">
          <RenderedMarkdown path={path} text={text} shut={shut} />
        </div>
      ) : (
        source
      )}
    </>
  );
}

/** Front matter as a table, then the body. The text is untrusted: keys and values show their invisible
 *  characters, the body is markdown without html, and links stay inside the root. */
export function RenderedMarkdown({
  path,
  text,
  hookCount = 0,
  shut = false,
}: {
  path: string;
  text: string;
  /** A skill's hooks, which its page shows in full above: the `hooks` key says how many instead of its JSON. */
  hookCount?: number;
  shut?: boolean;
}) {
  const root = useFileRoot();
  const links = useMemo(() => rootLinks(root, path, shut), [root, path, shut]);
  const { rows, body } = useMemo(() => splitFrontmatter(text), [text]);
  // Markdown strips hidden content only when given a sink, which its plugin writes while parsing; it is never
  // read here (the counts shown come from `countHidden`). A new one per body keeps it this body's own, so no
  // object outlives or is shared across what it was written for.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a fresh sink for each body, by design
  const sink = useMemo<HiddenCount>(() => ({ comments: 0, html: 0, invisible: 0 }), [body]);
  return (
    <div className="max-w-3xl">
      {rows !== null && rows.length > 0 && (
        <table className="mb-4 w-full table-fixed border-collapse text-[0.8125rem]">
          <tbody>
            {rows.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static rows; the index keeps duplicate keys apart
              <tr key={`${i}:${r.key}`} className="border-b align-top">
                <th
                  scope="row"
                  className="w-36 break-words py-1.5 pr-4 text-left font-mono font-normal"
                >
                  {visibleControls(r.key)}
                </th>
                <td className="whitespace-pre-wrap break-words py-1.5">
                  {/* As UntrustedProse, but breaking at word ends first: a value isn't split mid-word at 375. */}
                  <span dir="auto" className="[unicode-bidi:isolate]">
                    {r.key === "hooks" && hookCount > 0
                      ? `${hookCount} ${hookCount === 1 ? "hook" : "hooks"} · shown above`
                      : visibleControls(r.value)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Markdown source={body} variant="detail" untrusted links={links} hidden={sink} />
    </div>
  );
}
