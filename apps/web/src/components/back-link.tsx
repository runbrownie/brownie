import { Link } from "@tanstack/react-router";

/** A Library detail page's way back to its tab, first in the page body: "← Kits". */
export function BackLink({ to, label }: { to: "/profiles" | "/kits" | "/skills"; label: string }) {
  return (
    <Link
      to={to}
      className="inline-flex w-fit items-center text-[0.8125rem] leading-[1.125rem] text-muted-foreground hover:text-foreground hover:underline pointer-coarse:min-h-10"
    >
      ← {label}
    </Link>
  );
}
