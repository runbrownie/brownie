import type { OpenFile as Opened } from "@brownie/shared";
import { DownloadCard } from "@/features/files/download-card";
import { FileStrip } from "@/features/files/file-strip";
import { ArchivedNote, EveryoneNote } from "@/features/files/generated-note";
import { ImageFile } from "@/features/files/image-file";
import { nameOf } from "@/features/files/paths";
import { useFileRoot } from "@/features/files/root";

/** An image or a file that isn't shown: its strip, then the body for its kind. Text is `EditableTextFile` or `ReadOnlyTextFile`. */
export function OpenFile({
  path,
  file,
  view,
}: {
  path: string;
  file: Opened;
  view: Exclude<Opened["view"], { kind: "folder" | "text" }>;
}) {
  const root = useFileRoot();
  const name = nameOf(path);
  const facts = {
    name,
    path,
    size: file.size,
    modifiedAt: file.modifiedAt,
    runsCode: file.executable === true,
    noHistory: file.readOnly !== undefined,
  };
  const download = root.rawPath(path, true);
  const note =
    file.readOnly === "link" ? (
      <EveryoneNote what="file" path={file.everyonePath ?? ""} />
    ) : (
      <ArchivedNote />
    );
  switch (view.kind) {
    case "image":
      return (
        <>
          <FileStrip {...facts} download={download} dims={`${view.width} × ${view.height}`} />
          {note}
          <ImageFile path={path} name={name} />
        </>
      );
    case "svg":
      // An SVG is an image from its raw route, never markup: no dimensions are read from it.
      return (
        <>
          <FileStrip {...facts} download={download} />
          {note}
          <ImageFile path={path} name={name} plate />
        </>
      );
    case "file":
      return (
        <>
          <FileStrip {...facts} />
          {note}
          <DownloadCard name={name} tooLarge={view.tooLarge} path={download} />
        </>
      );
  }
}
