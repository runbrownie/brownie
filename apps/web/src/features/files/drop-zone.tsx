import { type ReactNode, useState } from "react";
import { useChanges } from "@/features/files/changes";

/** The listing pane takes dropped files: its edge shows in ink while a drag is over it, with no animation. A root that
 *  takes no uploads renders its children as they are, and an archived project's refuses the drop. */
export function DropZone({ children }: { children: ReactNode }) {
  const changes = useChanges();
  const [over, setOver] = useState(false);
  if (!changes) return children;
  const { canChange } = changes.state;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target has no role; Upload is the keyboard path
    <div
      className={`flex min-h-0 min-w-0 flex-1 flex-col ${over ? "outline-2 -outline-offset-2 outline-foreground" : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (canChange) setOver(true);
        else e.dataTransfer.dropEffect = "none";
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setOver(false);
        // Prevented all the same: the browser would open the file in the page's place.
        if (canChange) changes.actions.add(e.dataTransfer.files);
      }}
    >
      {children}
    </div>
  );
}
