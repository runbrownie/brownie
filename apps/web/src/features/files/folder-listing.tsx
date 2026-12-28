import type { FileEntry, FolderListing as Listing } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { File, Folder, Link2, TriangleAlert, Unlink } from "lucide-react";
import { visibleControls } from "@/components/untrusted-text";
import { EntryMenu } from "@/features/files/delete-entry";
import { formatCount, formatModified, formatSize } from "@/features/files/format";
import { joinPath, nameOf, segmentsOf, shownTarget } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";
import { sortEntries } from "@/features/files/sort-entries";

const kindLabel = (e: FileEntry): string => {
  if (e.kind === "broken") return "link, target missing";
  if (e.isLink) return e.linkTarget === undefined ? "link" : `link to ${shownTarget(e.linkTarget)}`;
  return e.kind;
};

const runsCode = (e: FileEntry): boolean => e.kind === "file" && e.executable === true;

const size = (e: FileEntry): string =>
  e.kind === "file" && e.size !== undefined ? formatSize(e.size) : "";

/** Below 40rem the second line: "4.2 KB · 30 Nov, 12:13" for a file, "Folder · 30 Nov, 12:13" for a folder. */
const details = (e: FileEntry, now: Date): string =>
  e.kind === "broken"
    ? "Link · target missing"
    : [
        e.kind === "folder" ? "Folder" : size(e),
        e.modifiedAt ? formatModified(e.modifiedAt, now) : undefined,
      ]
        .filter(Boolean)
        .join(" · ");

/** The row's leading 16px glyph: what the entry is, never by colour alone. */
function KindIcon({ entry }: { entry: FileEntry }) {
  const Icon =
    entry.kind === "broken"
      ? Unlink
      : entry.isLink
        ? Link2
        : entry.kind === "folder"
          ? Folder
          : File;
  return <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
}

export function FolderListing({ listing, now }: { listing: Listing; now: Date }) {
  const root = useFileRoot();
  const label = `${visibleControls(nameOf(listing.path) || root.label)} contents`;
  if (listing.entries.length === 0 && listing.total === 0)
    return (
      <p className="px-2 py-2 text-[0.8125rem] text-muted-foreground">This folder is empty.</p>
    );
  return (
    <div className="@container min-w-0 max-w-3xl">
      {/* Names the columns the rows line up under (from 40rem); the list below carries the content. */}
      <div
        aria-hidden="true"
        className="hidden items-center gap-x-4 border-b px-2 py-1.5 text-xs text-muted-foreground @min-[40rem]:grid @min-[40rem]:grid-cols-[minmax(0,1fr)_6rem_10rem]"
      >
        <span className="pl-6">Name</span>
        <span className="text-right">Size</span>
        <span>Modified</span>
      </div>
      <ul aria-label={label} className="grid">
        {sortEntries(listing.entries).map((e) => (
          <li key={e.name} className="relative border-b last:border-b-0">
            <Link
              {...root.href(joinPath([...segmentsOf(listing.path), e.name]))}
              data-path={joinPath([...segmentsOf(listing.path), e.name])}
              aria-label={`${visibleControls(e.name)}, ${kindLabel(e)}${runsCode(e) ? ", runs code" : ""}`}
              className={`bwn-row grid min-h-8 items-center gap-x-4 py-1 pl-2 ${root.changes && !root.readOnly ? "pr-11" : "pr-2"} text-[0.8125rem] leading-[1.125rem] pointer-coarse:min-h-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] @min-[40rem]:grid-cols-[minmax(0,1fr)_6rem_10rem]`}
            >
              <span className="flex min-w-0 items-start gap-2">
                <span className="flex h-[1.125rem] items-center">
                  <KindIcon entry={e} />
                </span>
                <span className="min-w-0">
                  <span className="break-words">
                    {visibleControls(e.name)}
                    {runsCode(e) && (
                      <TriangleAlert
                        aria-hidden="true"
                        className="ml-1 inline-block size-3 align-[-1px] text-warning"
                      />
                    )}
                  </span>
                  <span className="block text-muted-foreground tabular-nums @min-[40rem]:hidden">
                    {details(e, now)}
                  </span>
                </span>
              </span>
              <span className="hidden text-right text-muted-foreground tabular-nums @min-[40rem]:block">
                {size(e)}
              </span>
              <span className="hidden text-muted-foreground tabular-nums @min-[40rem]:block">
                {e.modifiedAt ? formatModified(e.modifiedAt, now) : ""}
              </span>
            </Link>
            <EntryMenu path={joinPath([...segmentsOf(listing.path), e.name])} name={e.name} />
          </li>
        ))}
      </ul>
      {listing.total > listing.entries.length && (
        <p className="px-2 py-2 text-[0.8125rem] text-muted-foreground">
          Showing {formatCount(listing.entries.length)} of {formatCount(listing.total)} items. The
          rest aren't listed; open one by its address.
        </p>
      )}
    </div>
  );
}
