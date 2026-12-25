import type { HarnessId } from "@brownie/shared";
import antigravityMark from "./harness-logos/antigravity.svg?url";
import claudeMark from "./harness-logos/claudecode.svg?url";
import codexMark from "./harness-logos/codex.svg?url";

/**
 * Monochrome harness marks from Lobe Icons (see `harness-logos/README.md` for the source, pinned commit and license).
 * Each is drawn as a CSS mask over `currentColor`, so it takes the text colour of its context. Every mark is used
 * through this component only, so a later swap touches only `harness-logos/` and this file.
 */
const MARKS: Record<HarnessId, string> = {
  antigravity: antigravityMark,
  claude: claudeMark,
  codex: codexMark,
};

/** A harness's 16px monochrome mark, decorative (its name is always printed beside it). */
export function HarnessLogo({ id, className }: { id: HarnessId; className?: string }) {
  const url = `url("${MARKS[id]}")`;
  return (
    <span
      aria-hidden="true"
      className={`inline-block size-4 shrink-0 bg-current ${className ?? ""}`}
      style={{
        maskImage: url,
        WebkitMaskImage: url,
        maskRepeat: "no-repeat",
        WebkitMaskRepeat: "no-repeat",
        maskPosition: "center",
        WebkitMaskPosition: "center",
        maskSize: "contain",
        WebkitMaskSize: "contain",
      }}
    />
  );
}
