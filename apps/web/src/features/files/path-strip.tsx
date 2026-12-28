import { Link } from "@tanstack/react-router";
import { ArrowLeft, Ellipsis } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import {
  AdaptiveMenu,
  AdaptiveMenuContent,
  AdaptiveMenuItem,
  AdaptiveMenuTrigger,
} from "@/components/ui/adaptive-menu";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { joinPath, nameOf, parentOf, segmentsOf, shownTarget } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";

const MAX_SEGMENTS = 3;
const linkClass = "underline-offset-4 hover:underline";

type CrumbData = { name: string; path: string };

function FolderLink({ path, children }: { path: string; children: string }) {
  const root = useFileRoot();
  return (
    <Link {...root.href(path)} className={linkClass}>
      {children}
    </Link>
  );
}

/** The breadcrumb under the page header: each ancestor a link, the current segment plain. In the drill layout it is
 *  an Up button and a "…" menu of every folder above (the current name is the heading below it); nothing shows at
 *  the root unless the folder is a link. */
export function PathStrip({
  path,
  linkTarget,
  drill,
}: {
  path: string;
  linkTarget?: string | undefined;
  drill: boolean;
}) {
  const root = useFileRoot();
  const segments = segmentsOf(path);
  const crumbs: CrumbData[] = segments.map((name, i) => ({
    name,
    path: joinPath(segments.slice(0, i + 1)),
  }));
  const current = crumbs.at(-1);
  const ancestors: CrumbData[] = [{ name: root.label, path: "" }, ...crumbs.slice(0, -1)];
  if (!current && linkTarget === undefined) return null;
  const collapsed = !drill && segments.length > MAX_SEGMENTS;
  const link = (c: CrumbData) => (
    <FolderLink key={c.path} path={c.path}>
      {visibleControls(c.name)}
    </FolderLink>
  );
  const menu = (items: CrumbData[]) => (
    <AdaptiveMenu key="more" title="More folders">
      <AdaptiveMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label="More folders">
          <Ellipsis aria-hidden="true" />
        </Button>
      </AdaptiveMenuTrigger>
      <AdaptiveMenuContent align="start">
        {items.map((c) => (
          <AdaptiveMenuItem key={c.path} asChild>
            <Link {...root.href(c.path)}>{visibleControls(c.name)}</Link>
          </AdaptiveMenuItem>
        ))}
      </AdaptiveMenuContent>
    </AdaptiveMenu>
  );
  const currentNode = current && (
    <span
      key="current"
      aria-current="page"
      className={drill ? "sr-only" : "break-words font-medium"}
    >
      {visibleControls(current.name)}
    </span>
  );
  // Left to right: the links, a menu in place of the middle ones, the current name.
  const parts: ReactNode[] = drill
    ? [ancestors.length > 1 ? menu(ancestors) : null, currentNode]
    : collapsed
      ? [
          ...ancestors.slice(0, 2).map(link),
          menu(ancestors.slice(2, -1)),
          ...ancestors.slice(-1).map(link),
          currentNode,
        ]
      : [...ancestors.map(link), currentNode];
  const shown = parts.filter(Boolean);
  const parent = parentOf(path);
  const parentLabel = parent === "" ? root.label : visibleControls(nameOf(parent));
  return (
    <div className="grid shrink-0 gap-1 border-b py-2 text-[0.8125rem] leading-[1.125rem]">
      <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        {drill && current && (
          <Button asChild variant="ghost" size="sm" className="max-w-full min-w-0 shrink">
            <Link {...root.href(parent)}>
              <ArrowLeft aria-hidden="true" />
              <span className="truncate" title={parentLabel}>
                {parentLabel}
              </span>
            </Link>
          </Button>
        )}
        <nav aria-label="Path" className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          {shown.map((node, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list of parts
            <Fragment key={i}>
              {i > 0 && !drill && <Separator />}
              {node}
            </Fragment>
          ))}
        </nav>
      </div>
      {linkTarget !== undefined && (
        <p className="break-all font-mono text-xs text-muted-foreground">
          → <code>{shownTarget(linkTarget)}</code>
        </p>
      )}
    </div>
  );
}

function Separator() {
  return (
    <span aria-hidden="true" className="text-muted-foreground">
      /
    </span>
  );
}
