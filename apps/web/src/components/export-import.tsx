import {
  ApiError,
  HARNESSES,
  localRiskUnacknowledged,
  runnerLabel,
  THIS_MACHINE_HOST,
} from "@brownie/shared";
import { Download, Upload } from "lucide-react";
import { useId, useRef, useState } from "react";
import { NETWORK_ERROR } from "@/components/composer/composer";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { notify } from "@/components/ui/toaster";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sandboxRiskCopy, useSandboxRiskParagraph } from "@/features/agents/sandbox-risk";
import { saveBlob } from "@/lib/api-fetch";

/** What moves between servers as an export (CPO clarification 15). */
export type ExportKind = "profile" | "kit";

const failureText = (e: unknown) => (e instanceof ApiError ? e.message : NETWORK_ERROR);

/** Downloads `<name>.brownie-<kind>.zip`; a refusal (an export too large to import again) is the server's message in a toast. */
export function useExport(
  kind: ExportKind,
  name: string,
  download: (name: string) => Promise<Blob>,
) {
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
  return { pending, run };
}

/** "Export" in a profile's or kit's page actions. */
export function ExportButton({
  kind,
  name,
  download,
}: {
  kind: ExportKind;
  name: string;
  download(name: string): Promise<Blob>;
}) {
  const { pending, run } = useExport(kind, name, download);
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

/** The harness whose Host risk a refused import asks to acknowledge: the server's 400 `invalid_config` carries its sentence and the archive's own name. */
function riskOf(e: unknown, kind: ExportKind): { label: string; id: string; name: string } | null {
  if (!(e instanceof ApiError) || e.status !== 400 || e.code !== "invalid_config") return null;
  const issues = Array.isArray(e.body.issues) ? (e.body.issues as { message?: unknown }[]) : [];
  for (const h of Object.values(HARNESSES)) {
    if (h.localRisk && issues.some((i) => i.message === localRiskUnacknowledged(h.label)))
      return {
        label: h.label,
        id: h.localRisk,
        name: typeof e.body.name === "string" ? e.body.name : kind,
      };
  }
  return null;
}

/**
 * The Risk acknowledgement of an import that names a Host runner (DESIGN "Risk acknowledgements"), in a dialog: the
 * Host risk paragraph and the box. Import stays refused until it is ticked.
 */
function HostRiskImportDialog({
  kind,
  name,
  label,
  onCancel,
  onImport,
}: {
  kind: ExportKind;
  /** The imported item's name. */
  name: string;
  label: string;
  onCancel(): void;
  onImport(): Promise<void>;
}) {
  const [checked, setChecked] = useState(false);
  const id = `import-ack-${useId()}`;
  const copy = sandboxRiskCopy();
  const paragraph = useSandboxRiskParagraph(label);
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => {
        if (!o) onCancel();
      }}
      title={`Import ${name}?`}
      body={
        <>
          <span className="block">{`It runs ${label} on ${runnerLabel(THIS_MACHINE_HOST)}.`}</span>
          <span className="mt-2 block">{paragraph}</span>
        </>
      }
      detail={
        <span className="flex items-start gap-2 pointer-coarse:items-center">
          <Checkbox
            id={id}
            checked={checked}
            onCheckedChange={(c) => setChecked(c === true)}
            className="mt-0.5 pointer-coarse:mt-0"
          />
          <label htmlFor={id} className="text-[0.8125rem] leading-[1.125rem]">
            {copy.profileCheckbox}
          </label>
        </span>
      }
      confirmLabel={`Import ${kind}`}
      pendingLabel="Importing…"
      tone="default"
      onConfirm={async () => {
        if (!checked) throw new ApiError(400, "risk_unacknowledged", copy.error);
        await onImport();
      }}
    />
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
  importZip(file: File, acknowledgedRisk?: string): Promise<{ name: string }>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  // An import the server refused until its Host risk is acknowledged.
  const [asking, setAsking] = useState<{
    file: File;
    label: string;
    id: string;
    name: string;
  } | null>(null);
  const choose = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    // Cleared so choosing the same file again (after a fix on this server) fires again.
    input.value = "";
    if (!file) return;
    setPending(true);
    try {
      notify({ text: `Imported ${kind} ${(await importZip(file)).name}` });
    } catch (e) {
      const risk = riskOf(e, kind);
      if (risk) setAsking({ file, ...risk });
      else notify({ text: failureText(e) });
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      {asking ? (
        <HostRiskImportDialog
          kind={kind}
          name={asking.name}
          label={asking.label}
          onCancel={() => setAsking(null)}
          onImport={async () => {
            const name = (await importZip(asking.file, asking.id)).name;
            setAsking(null);
            notify({ text: `Imported ${kind} ${name}` });
          }}
        />
      ) : null}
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
