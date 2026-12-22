import { Link } from "@tanstack/react-router";
import { useFileRoot } from "@/features/files/root";

/** Under a generated file's strip: the server rewrites it, so an edit would be lost. Changes go through Configure. */
export function GeneratedNote() {
  const { configure } = useFileRoot();
  return (
    <p className="py-1 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
      Brownie writes this file. Change it in{" "}
      {configure ? (
        <Link {...configure} className="underline underline-offset-4">
          Configure
        </Link>
      ) : (
        "Configure"
      )}
      .
    </p>
  );
}
