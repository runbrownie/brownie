import { Plus } from "lucide-react";
import { ImportButton } from "@/components/export-import";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { preloadSheet } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { useImportKit } from "./api";

/** The Kits header: Import and New kit go icon-only below sm. */
export function KitsHeader({ documentTitle }: { documentTitle?: string }) {
  const imported = useImportKit();
  return (
    <PageHeader
      title="Kits"
      documentTitle={documentTitle}
      actions={
        <>
          <ImportButton kind="kit" importZip={(file) => imported.mutateAsync(file)} />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                aria-label="New kit"
                onClick={() => openSheet({ kind: "new-kit" })}
                onPointerEnter={() => preloadSheet("new-kit")}
                onFocus={() => preloadSheet("new-kit")}
              >
                <Plus aria-hidden="true" data-icon="inline-start" />
                <span className="max-sm:sr-only">New kit</span>
              </Button>
            </TooltipTrigger>
            {/* Only needed while the label is hidden. */}
            <TooltipContent className="sm:hidden">New kit</TooltipContent>
          </Tooltip>
        </>
      }
    />
  );
}
