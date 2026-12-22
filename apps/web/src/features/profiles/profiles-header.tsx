import { Plus } from "lucide-react";
import { ImportButton } from "@/components/export-import";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { preloadSheet } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { useImportProfile } from "./api";

/** The Profiles header: Import and New profile go icon-only below sm. */
export function ProfilesHeader({ documentTitle }: { documentTitle?: string }) {
  const imported = useImportProfile();
  return (
    <PageHeader
      title="Profiles"
      documentTitle={documentTitle}
      actions={
        <>
          <ImportButton
            kind="profile"
            importZip={(file, acknowledgedRisk) =>
              imported.mutateAsync({ file, ...(acknowledgedRisk ? { acknowledgedRisk } : {}) })
            }
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                aria-label="New profile"
                onClick={() => openSheet({ kind: "new-profile" })}
                onPointerEnter={() => preloadSheet("new-profile")}
                onFocus={() => preloadSheet("new-profile")}
              >
                <Plus aria-hidden="true" data-icon="inline-start" />
                <span className="max-sm:sr-only">New profile</span>
              </Button>
            </TooltipTrigger>
            {/* Only needed while the label is hidden. */}
            <TooltipContent className="sm:hidden">New profile</TooltipContent>
          </Tooltip>
        </>
      }
    />
  );
}
