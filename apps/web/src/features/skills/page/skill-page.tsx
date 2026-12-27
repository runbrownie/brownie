import { ApiError, type SkillGroupsResponse } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { BackLink } from "@/components/back-link";
import { PageHeader } from "@/components/page-header";
import { visibleControls } from "@/components/untrusted-text";
import { FileBrowser } from "@/features/files/file-browser";
import { nameOf } from "@/features/files/paths";
import { RefreshButton } from "@/features/files/refresh-button";
import { FileRootProvider } from "@/features/files/root";
import { isReadableState } from "@/features/skills/readable";
import { skillRoot } from "@/features/skills/skill-root";
import { libraryQueryOptions, skillQueryOptions, sourceIdOf } from "@/lib/library";
import { SkillFacts } from "./skill-facts";
import { SkillOverview } from "./skill-overview";
import { SkillGone, SkillUnavailable } from "./skill-states";

/** A GitHub source's skill is pinned to a commit; folder, host, profile and kit skills are live. */
const selectPinned = (group: string) => (data: SkillGroupsResponse) =>
  data.groups.some((g) => g.group === group && g.kind === "source" && g.source.kind === "github");

const isGoneError = (e: unknown) => e instanceof ApiError && e.code === "skill_not_found";

export function SkillPage({ group, name, path }: { group: string; name: string; path: string }) {
  // Until the Library list says what the skill is, treat it as pinned: no Refresh to show and then take away.
  const select = useMemo(() => selectPinned(group), [group]);
  const pinned = useQuery({ ...libraryQueryOptions, select }).data ?? true;
  // The loader already asked: a mount refetch would clear a gone error to pending and mount the tree for a moment.
  const detailQuery = useQuery({ ...skillQueryOptions(group, name), retryOnMount: false });
  const detail = detailQuery.data;
  const files = detail?.files;
  const treeFooter =
    files && files.total > files.shown
      ? `Showing ${files.shown.toLocaleString("en-US")} of ${files.total.toLocaleString("en-US")} files`
      : undefined;
  const frontmatterError = detail?.frontmatterError ?? null;
  const forceSource = useMemo(
    () =>
      frontmatterError === null
        ? undefined
        : {
            path: "SKILL.md",
            diagnostics: [
              { line: 1, message: visibleControls(frontmatterError), severity: "error" as const },
            ],
          },
    [frontmatterError],
  );
  const title = visibleControls(name);
  const documentTitle =
    path === ""
      ? `${title} · Skills · Library`
      : `${visibleControls(nameOf(path))} · ${title} · Skills · Library`;
  const header = (refresh: ReactNode | null) => (
    <PageHeader
      title={title}
      documentTitle={documentTitle}
      titleClassName="font-mono"
      actions={refresh ?? undefined}
    />
  );
  // On a file view, below 40rem only the first facts line stays: the Overview has the rest.
  const lead = (
    <>
      <BackLink to="/skills" label="Skills" />
      <SkillFacts group={group} name={name} compact={path !== ""} />
    </>
  );
  const root = skillRoot(group, name, pinned);
  const body = (children: ReactNode, refresh: ReactNode | null = null) => (
    <div className="flex h-svh min-h-0 flex-col">
      {header(refresh)}
      <div className="@container flex min-h-0 flex-1 flex-col gap-3 px-4 pt-6 pb-[calc(1rem+var(--safe-bottom))] md:px-6">
        {children}
      </div>
    </div>
  );
  if (isGoneError(detailQuery.error)) return body(<SkillGone />);
  // Its file routes answer 409: no tree and no pane, so no list or file request is made.
  if (detail && !isReadableState(detail.state)) {
    // A live skill can be mended on disk: Refresh re-reads the detail, as it does beside the file browser.
    return (
      <FileRootProvider root={root}>
        {body(
          <>
            {lead}
            <SkillUnavailable
              state={detail.state}
              detail={detail.stateDetail}
              notFetched={detail.fetchAgain === true}
              sourceId={detail.fetchAgain === true ? sourceIdOf(group) : undefined}
            />
          </>,
          pinned ? null : <RefreshButton />,
        )}
      </FileRootProvider>
    );
  }
  return (
    <FileRootProvider root={root}>
      <FileBrowser
        path={path}
        header={header}
        lead={lead}
        treeFooter={treeFooter}
        overview={<SkillOverview group={group} name={name} />}
        gone={{ when: isGoneError, render: <SkillGone />, hideLead: true }}
        forceSource={forceSource}
      />
    </FileRootProvider>
  );
}
