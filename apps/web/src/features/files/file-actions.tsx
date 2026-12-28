import { FolderPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChanges } from "@/features/files/changes";
import { UploadButton } from "@/features/files/upload-button";

/** New folder and Upload, for the page header beside Refresh. */
export function FileActions() {
  const changes = useChanges();
  if (!changes?.state.canAdd) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={changes.state.naming !== null || undefined}
        onClick={changes.actions.startNaming}
      >
        <FolderPlus aria-hidden="true" data-icon="inline-start" />
        New folder
      </Button>
      <UploadButton />
    </>
  );
}
