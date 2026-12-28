import { shownTarget } from "@/features/files/paths";

export function BrokenLink({ target }: { target: string }) {
  return (
    <p className="py-2 text-sm text-muted-foreground break-words">
      Link target missing: {shownTarget(target)}
    </p>
  );
}
