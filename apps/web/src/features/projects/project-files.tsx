import { type ReactNode, type Ref, type RefObject, useRef } from "react";
import { PageHeader } from "@/components/page-header";
import { visibleControls } from "@/components/untrusted-text";
import { FileActions } from "@/features/files/file-actions";
import { FileBrowser } from "@/features/files/file-browser";
import { DELETED_FROM_MENU, useOpenDeleted } from "@/features/files/history-view";
import { nameOf } from "@/features/files/paths";
import { HeaderRefresh, useRefresh } from "@/features/files/refresh-button";
import { FileRootProvider } from "@/features/files/root";
import { useNarrow } from "@/features/files/use-drill";
import {
  type ArchiveItem,
  type DeleteItem,
  ProjectDetailsToggle,
  ProjectMenu,
} from "@/features/projects/project-menu";
import { isProjectGone, ProjectDeleted } from "@/features/projects/project-not-found";
import { projectRoot } from "@/features/projects/project-root";
import type { ProjectPanel } from "@/features/projects/use-project-panel";

/** Below this much header, Upload and New folder move into ⋯. */
const ACTIONS_FROM_REM = 36;
/** Below this much, so does the Project details toggle: the name needs the room. */
const DETAILS_FROM_REM = 16;
/** Below this much, Refresh moves into ⋯ too. */
const REFRESH_FROM_REM = 12;

const GONE = {
  when: isProjectGone,
  // The block brings its own padding: the body's is taken back.
  render: (
    <div className="-mx-4 -mt-6 md:-mx-6">
      <ProjectDeleted />
    </div>
  ),
};

/** A project's files, or Everyone's, under a header with its name. */
export function ProjectFiles({
  id,
  name,
  folder,
  path,
  leadRow,
  emptyRoot,
  details,
  onEditDetails,
  area,
  aside,
  archived = false,
  gone = false,
  closed,
  archive,
  remove,
}: {
  id: string;
  name: string;
  /** The folder's path, as people and agents know it. Not given while the folder is being deleted. */
  folder: string | undefined;
  path: string;
  /** Under the header, across the page. */
  leadRow?: ReactNode;
  emptyRoot?: ReactNode;
  /** The panel that the header toggles. */
  details?: Pick<ProjectPanel, "open" | "toggle">;
  onEditDetails?: ((from: HTMLElement | null) => void) | undefined;
  /** The box that holds the files and `aside`. */
  area?: Ref<HTMLDivElement>;
  /** Beside the files: the details panel. */
  aside?: ReactNode;
  /** The files can be opened, and not changed. */
  archived?: boolean;
  /** The project was deleted while the page showed it. */
  gone?: boolean;
  /** Its files are being deleted: what stands in their place. */
  closed?: ReactNode;
  archive?: ArchiveItem | undefined;
  remove?: DeleteItem | undefined;
}) {
  const title = visibleControls(name);
  const header = useRef<HTMLElement>(null);
  const narrow = useNarrow(header, ACTIONS_FROM_REM);
  const small = useNarrow(header, DETAILS_FROM_REM);
  const tiny = useNarrow(header, REFRESH_FROM_REM);
  return (
    <FileRootProvider root={projectRoot({ id, label: name, archived })}>
      <FileBrowser
        path={path}
        emptyRoot={emptyRoot}
        gone={{ ...GONE, now: gone }}
        closed={closed}
        area={area}
        aside={gone ? undefined : aside}
        header={(refresh) => {
          // FileBrowser hands no Refresh once the folder is gone: then neither the actions nor the
          // lead row are offered.
          const offered = refresh !== null;
          return (
            <>
              <ProjectHeader
                headerRef={header}
                title={title}
                path={path}
                folder={folder}
                offered={offered && !gone}
                filesShown={closed === undefined}
                narrow={narrow}
                small={small}
                tiny={tiny}
                details={details}
                onEditDetails={onEditDetails}
                archive={archive}
                remove={remove}
              />
              {offered && leadRow}
            </>
          );
        }}
      />
    </FileRootProvider>
  );
}

/** The header: the name, and the actions it has room for. The rest are in ⋯. */
function ProjectHeader({
  headerRef,
  title,
  path,
  folder,
  offered,
  narrow,
  small,
  tiny,
  details,
  onEditDetails,
  filesShown,
  archive,
  remove,
}: {
  headerRef: RefObject<HTMLElement | null>;
  title: string;
  path: string;
  folder: string | undefined;
  offered: boolean;
  /** Without files there is nothing to refresh. */
  filesShown: boolean;
  /** No room for Upload and New folder. */
  narrow: boolean;
  /** No room for the Project details toggle. */
  small: boolean;
  /** No room for Refresh either. */
  tiny: boolean;
  details: Pick<ProjectPanel, "open" | "toggle"> | undefined;
  onEditDetails: ((from: HTMLElement | null) => void) | undefined;
  archive: ArchiveItem | undefined;
  remove: DeleteItem | undefined;
}) {
  // Held here, so a refresh on its way shows wherever Refresh is.
  const refresh = useRefresh();
  const openDeleted = useOpenDeleted();
  return (
    <PageHeader
      headerRef={headerRef}
      title={title}
      titleFromData
      documentTitle={
        path === "" ? `${title} · Projects` : `${visibleControls(nameOf(path))} · ${title}`
      }
      actions={
        offered && (
          <>
            {!narrow && <FileActions />}
            {!tiny && filesShown && <HeaderRefresh {...refresh} />}
            {details && !small && (
              <ProjectDetailsToggle open={details.open} onToggle={details.toggle} />
            )}
            <ProjectMenu
              name={title}
              folder={folder}
              narrow={narrow}
              refresh={tiny && filesShown ? refresh : undefined}
              onToggleDetails={small ? details?.toggle : undefined}
              onEditDetails={onEditDetails}
              onDeletedFiles={filesShown ? () => openDeleted(path, DELETED_FROM_MENU) : undefined}
              archive={archive}
              remove={remove}
            />
          </>
        )
      }
    />
  );
}
