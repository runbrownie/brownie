import { Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChanges } from "@/features/files/changes";

/** The header's outline Upload: opens the picker for the folder the page shows. Nothing where the root takes no uploads. */
export function UploadButton() {
  const changes = useChanges();
  if (!changes) return null;
  return (
    <Button variant="outline" size="sm" onClick={changes.actions.pick}>
      <Upload aria-hidden="true" data-icon="inline-start" />
      Upload
    </Button>
  );
}
