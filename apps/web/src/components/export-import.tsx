import { ApiError } from "@brownie/shared";
import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { NETWORK_ERROR } from "@/components/composer/composer";
import { Button } from "@/components/ui/button";
import { notify } from "@/components/ui/toaster";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { saveBlob } from "@/lib/api-fetch";

/** What moves between servers as an export (CPO clarification 15). */
export type ExportKind = "profile" | "kit";

const failureText = (e: unknown) => (e instanceof ApiError ? e.message : NETWORK_ERROR);

/**
 * "Export" in a profile's or kit's page actions: downloads `<name>.brownie-<kind>.zip`. A refusal (an export too large
 * to import again) is the server's message in a toast.
 */
export function ExportButton({
  kind,
  name,
  download,
}: {
  kind: ExportKind;
  name: string;
  download(name: string): Promise<Blob>;
}) {
  const [pending, setPending] = useState(false);
  const run = async () => {
    if (pending) return;
    setPending(true);
    try {
      saveBlob(await download(name), `${name}.brownie-${kind}.zip`);
    } catch (e) {
      notify({ text: failureText(e) });
    } finally {
      setPending(false);
    }
  };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" aria-disabled={pending || undefined} onClick={() => void run()}>
          <Download aria-hidden="true" data-icon="inline-start" />
          <span className="max-md:sr-only">Export</span>
        </Button>
      </TooltipTrigger>
      {/* Only needed while the label is hidden. */}
      <TooltipContent className="md:hidden">Export</TooltipContent>
    </Tooltip>
  );
}

/**
 * "Import" in the Profiles or Kits header: a file picker for an export's `.zip`. The result is a toast: "Imported
 * <kind> <name>", or the server's refusal as it words it (a taken name, the wrong kind of export, the one message
 * naming everything this server lacks). Nothing is merged or overwritten.
 */
export function ImportButton({
  kind,
  importZip,
}: {
  kind: ExportKind;
  /** Posts the zip; resolves to the imported item. */
  importZip(file: File): Promise<{ name: string }>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const choose = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    // Cleared so choosing the same file again (after a fix on this server) fires again.
    input.value = "";
    if (!file) return;
    setPending(true);
    try {
      notify({ text: `Imported ${kind} ${(await importZip(file)).name}` });
    } catch (e) {
      notify({ text: failureText(e) });
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <input
        ref={picker}
        hidden
        type="file"
        accept=".zip,application/zip"
        aria-label="Import"
        onChange={(e) => void choose(e.currentTarget)}
      />
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            aria-label="Import"
            aria-disabled={pending || undefined}
            onClick={() => {
              if (!pending) picker.current?.click();
            }}
          >
            <Upload aria-hidden="true" data-icon="inline-start" />
            <span className="max-sm:sr-only">Import</span>
          </Button>
        </TooltipTrigger>
        {/* Only needed while the label is hidden. */}
        <TooltipContent className="sm:hidden">Import</TooltipContent>
      </Tooltip>
    </>
  );
}
