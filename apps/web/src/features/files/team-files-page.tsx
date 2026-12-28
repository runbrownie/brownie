import { PageHeader } from "@/components/page-header";
import { visibleControls } from "@/components/untrusted-text";
import { EmptyRoot } from "@/features/files/empty-root";
import { FileBrowser } from "@/features/files/file-browser";
import { nameOf } from "@/features/files/paths";
import { FileRootProvider } from "@/features/files/root";
import { TeamFilesActions } from "@/features/files/team-files-actions";
import { teamRoot } from "@/features/files/team-root";

/** Team files: Everyone's folder on the drive as a file browser of its own, which a person also changes (G1). */
export function TeamFilesPage({ path }: { path: string }) {
  const title = path === "" ? "Team files" : `${visibleControls(nameOf(path))} · Team files`;
  return (
    <FileRootProvider root={teamRoot}>
      <FileBrowser
        path={path}
        emptyRoot={<EmptyRoot />}
        header={(refresh) => (
          <PageHeader
            title="Team files"
            documentTitle={title}
            actions={
              <>
                <TeamFilesActions />
                {refresh}
              </>
            }
          />
        )}
      />
    </FileRootProvider>
  );
}
